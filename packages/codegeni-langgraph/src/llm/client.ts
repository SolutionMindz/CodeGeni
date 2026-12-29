/**
 * OpenAI-compatible chat client for self-hosted LLM gateways
 * (llama-swap, llama.cpp server, Ollama, vLLM, LM Studio...).
 *
 * Auth, in order of preference:
 *   1. CODEGENI_LLM_API_KEY                -> "Authorization: Bearer <key>"
 *   2. CODEGENI_LLM_CLIENT_ID + _SECRET    -> OAuth2 client_credentials at
 *      <baseUrl>/oauth/token (token cached until shortly before expiry);
 *      falls back to HTTP Basic with the same pair if the token endpoint fails.
 *   3. no auth
 */

export interface LlmConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  temperature?: number;
  maxTokens?: number;
  /** For reasoning models such as gpt-oss: low | medium | high */
  reasoningEffort?: string;
  timeoutMs?: number;
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatResult {
  content: string;
  toolCalls: ChatToolCall[];
  finishReason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export function loadLlmConfigFromEnv(env: Record<string, string | undefined> = process.env): LlmConfig | undefined {
  const baseUrl = env.CODEGENI_LLM_BASE_URL;
  if (!baseUrl) {
    return undefined;
  }
  const num = (value: string | undefined) => (value && !Number.isNaN(Number(value)) ? Number(value) : undefined);
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model: env.CODEGENI_LLM_MODEL ?? "gpt-oss:20b",
    apiKey: env.CODEGENI_LLM_API_KEY || undefined,
    clientId: env.CODEGENI_LLM_CLIENT_ID || undefined,
    clientSecret: env.CODEGENI_LLM_CLIENT_SECRET || undefined,
    tokenUrl: env.CODEGENI_LLM_TOKEN_URL || undefined,
    temperature: num(env.CODEGENI_LLM_TEMPERATURE) ?? 0.2,
    maxTokens: num(env.CODEGENI_LLM_MAX_TOKENS) ?? 4096,
    reasoningEffort: env.CODEGENI_LLM_REASONING_EFFORT || undefined,
    timeoutMs: num(env.CODEGENI_LLM_TIMEOUT_MS) ?? 300_000
  };
}

export class LlmClient {
  private token?: { value: string; expiresAt: number };
  private useBasic = false;

  constructor(readonly config: LlmConfig) {}

  /** Lists model ids, useful as a connectivity/auth check. */
  async listModels(): Promise<string[]> {
    const res = await this.request("/v1/models", { method: "GET" });
    const body = (await res.json()) as { data?: Array<{ id: string }> };
    return (body.data ?? []).map((m) => m.id);
  }

  async chat(messages: ChatMessage[], tools?: ToolSpec[], signal?: AbortSignal): Promise<ChatResult> {
    const payload: Record<string, unknown> = {
      model: this.config.model,
      messages,
      temperature: this.config.temperature,
      max_tokens: this.config.maxTokens,
      stream: false
    };
    if (tools && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = "auto";
    }
    if (this.config.reasoningEffort) {
      payload.reasoning_effort = this.config.reasoningEffort;
    }

    const res = await this.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal
    });
    const body = (await res.json()) as any;
    const choice = body?.choices?.[0];
    const message = choice?.message ?? {};
    return {
      content: typeof message.content === "string" ? message.content : "",
      toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
      finishReason: choice?.finish_reason,
      usage: body?.usage
    };
  }

  private async request(path: string, init: RequestInit, attempt = 0): Promise<Response> {
    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? 300_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetch(`${this.config.baseUrl}${path}`, {
        ...init,
        signal,
        headers: { ...(init.headers as Record<string, string>), ...(await this.authHeaders()) }
      });
    } catch (error) {
      if (attempt < 2 && !init.signal?.aborted) {
        await sleep(1000 * (attempt + 1));
        return this.request(path, init, attempt + 1);
      }
      throw new Error(`LLM request to ${path} failed: ${(error as Error).message}`);
    }

    if (res.status === 401 && attempt === 0 && this.config.clientId) {
      // Token may have expired early, or the gateway wants Basic auth.
      this.token = undefined;
      return this.request(path, init, attempt + 1);
    }
    if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < 2) {
      // llama-swap returns 5xx while it is swapping a model into VRAM.
      await sleep(2000 * (attempt + 1));
      return this.request(path, init, attempt + 1);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`LLM ${path} returned ${res.status}: ${text.slice(0, 500)}`);
    }
    return res;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const { apiKey, clientId, clientSecret } = this.config;
    if (apiKey) {
      return { Authorization: `Bearer ${apiKey}` };
    }
    if (!clientId || !clientSecret) {
      return {};
    }
    if (!this.useBasic) {
      try {
        return { Authorization: `Bearer ${await this.accessToken()}` };
      } catch {
        this.useBasic = true;
      }
    }
    return { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}` };
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) {
      return this.token.value;
    }
    const url = this.config.tokenUrl ?? `${this.config.baseUrl}/oauth/token`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.config.clientId!,
        client_secret: this.config.clientSecret!
      }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) {
      throw new Error(`token endpoint returned ${res.status}`);
    }
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) {
      throw new Error("token endpoint returned no access_token");
    }
    const ttlMs = (body.expires_in ?? 300) * 1000;
    this.token = { value: body.access_token, expiresAt: Date.now() + Math.max(ttlMs - 30_000, 10_000) };
    return this.token.value;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
