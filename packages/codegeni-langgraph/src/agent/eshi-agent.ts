import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolRegistry, ToolContext } from "@codegeni/tools";
import type { GraphEvent } from "../types";
import { LlmClient, type ChatMessage, type ChatToolCall } from "../llm/client";
import { eshiToolsFor } from "./eshi-tools";

export interface EshiTurn {
  role: "user" | "assistant";
  content: string;
}

export interface EshiRequest {
  goal: string;
  workspaceRoot: string;
  mode?: "auto" | "manual";
  history?: EshiTurn[];
  maxSteps?: number;
}

export interface EshiToolResult {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: { stdout?: string; stderr?: string; exitCode?: number };
}

export interface EshiResult {
  summary: string;
  plan: never[];
  events: GraphEvent[];
  artifacts: {
    toolResults: EshiToolResult[];
    model: string;
    steps: number;
    usage: { promptTokens: number; completionTokens: number };
  };
}

export interface EshiCallbacks {
  /** Fired for every new event; `toolResult` is set when the event came from a tool call. */
  onEvent?: (event: GraphEvent, toolResult?: EshiToolResult) => void;
  signal?: AbortSignal;
}

const MAX_TOOL_OUTPUT = 16_000;
const MAX_CONTEXT_CHARS = 90_000;
const BLOCKED_COMMANDS = [
  /\bsudo\b/,
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(\/|~|\$HOME)(\s|$)/i,
  /\bgit\s+push\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bmkfs\b|\bdd\s+if=/,
  /\b(shutdown|reboot|halt)\b/,
  /:\(\)\s*\{.*\};\s*:/
];

export class EshiAgent {
  constructor(
    private readonly llm: LlmClient,
    private readonly registry: ToolRegistry
  ) {}

  get model(): string {
    return this.llm.config.model;
  }

  async run(request: EshiRequest, callbacks: EshiCallbacks = {}): Promise<EshiResult> {
    const mode = request.mode ?? "auto";
    const maxSteps = request.maxSteps ?? 30;
    const tools = eshiToolsFor(mode);
    const toolNames = new Set(tools.map((t) => t.function.name));
    const toolContext: ToolContext = { workspaceRoot: request.workspaceRoot };
    const events: GraphEvent[] = [];
    const toolResults: EshiToolResult[] = [];
    const usage = { promptTokens: 0, completionTokens: 0 };

    const emit = (event: Omit<GraphEvent, "timestamp">, toolResult?: EshiToolResult) => {
      const full: GraphEvent = { ...event, timestamp: new Date().toISOString() };
      events.push(full);
      callbacks.onEvent?.(full, toolResult);
    };

    const messages: ChatMessage[] = [
      { role: "system", content: await buildSystemPrompt(request.workspaceRoot, mode) },
      ...(request.history ?? []).slice(-12).map((turn) => ({ role: turn.role, content: turn.content }) as ChatMessage),
      { role: "user", content: request.goal }
    ];

    emit({ stage: "plan", message: `Eshi is working on it (model ${this.llm.config.model}, ${mode} mode)` });

    let summary = "";
    let step = 0;
    for (; step < maxSteps; step++) {
      if (callbacks.signal?.aborted) {
        summary = "Cancelled.";
        break;
      }
      compactContext(messages);
      let reply;
      try {
        reply = await this.llm.chat(messages, tools, callbacks.signal);
      } catch (error) {
        emit({ stage: "error", message: (error as Error).message });
        summary = `Eshi could not reach the LLM: ${(error as Error).message}`;
        break;
      }
      usage.promptTokens += reply.usage?.prompt_tokens ?? 0;
      usage.completionTokens += reply.usage?.completion_tokens ?? 0;

      let toolCalls = reply.toolCalls;
      if (toolCalls.length === 0) {
        // Some models write the call as JSON text instead of using tool_calls.
        const parsed = parseTextToolCall(reply.content, toolNames);
        if (parsed) {
          toolCalls = [parsed];
        }
      }

      if (toolCalls.length === 0) {
        summary = reply.content.trim();
        if (!summary && reply.finishReason === "length") {
          summary = "The model hit its output limit before answering. Try raising CODEGENI_LLM_MAX_TOKENS.";
        }
        break;
      }

      messages.push({ role: "assistant", content: reply.content || null, tool_calls: toolCalls });
      if (reply.content.trim()) {
        emit({ stage: "plan", message: truncate(reply.content.trim(), 500) });
      }

      for (const call of toolCalls) {
        const outcome = await this.executeCall(call, toolNames, toolContext);
        const entry: EshiToolResult = {
          id: call.id,
          tool: call.function.name,
          args: outcome.args,
          ok: outcome.ok,
          result: { stdout: outcome.text, exitCode: outcome.exitCode ?? (outcome.ok ? 0 : 1) }
        };
        toolResults.push(entry);
        emit(
          {
            stage: outcome.ok ? "tool" : "error",
            message: `${call.function.name}${describeArgs(outcome.args)}${outcome.ok ? "" : " failed"}`,
            details: { tool: call.function.name, args: outcome.args }
          },
          entry
        );
        messages.push({ role: "tool", tool_call_id: call.id, content: outcome.text });
      }
    }

    if (!summary && step >= maxSteps) {
      // Out of steps: ask for a wrap-up without tools.
      messages.push({
        role: "user",
        content: "You have used all available steps. Without calling tools, summarize what you did, what remains, and any problems."
      });
      try {
        summary = (await this.llm.chat(messages, undefined, callbacks.signal)).content.trim();
      } catch {
        summary = "Eshi reached the step limit before finishing.";
      }
    }

    emit({
      stage: "summary",
      message: "Done",
      details: { steps: step, toolCalls: toolResults.length, ...usage }
    });

    return {
      summary: summary || "Done.",
      plan: [],
      events,
      artifacts: { toolResults, model: this.llm.config.model, steps: step, usage }
    };
  }

  private async executeCall(
    call: ChatToolCall,
    allowed: Set<string>,
    context: ToolContext
  ): Promise<{ ok: boolean; text: string; args: Record<string, unknown>; exitCode?: number }> {
    const name = call.function.name;
    let args: Record<string, unknown> = {};
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      return { ok: false, args, text: `Error: arguments for ${name} were not valid JSON: ${call.function.arguments}` };
    }
    if (!allowed.has(name)) {
      return { ok: false, args, text: `Error: tool "${name}" is not available. Available tools: ${[...allowed].join(", ")}` };
    }

    try {
      switch (name) {
        case "read_file":
          return { ok: true, args, text: await this.readFile(args, context) };
        case "run_shell": {
          const command = String(args.command ?? "");
          const blocked = BLOCKED_COMMANDS.find((re) => re.test(command));
          if (blocked) {
            return { ok: false, args, text: `Error: this command is blocked for safety (${blocked}). Ask the user to run it themselves.` };
          }
          const timeoutMs = Math.min(Number(args.timeoutMs) || 60_000, 120_000);
          const result = (await this.registry.execute("run_shell", { command, timeoutMs }, context)) as {
            stdout: string;
            stderr: string;
            exitCode: number;
          };
          const text = [
            `exit code: ${result.exitCode}`,
            result.stdout ? `stdout:\n${truncate(result.stdout, MAX_TOOL_OUTPUT)}` : "",
            result.stderr ? `stderr:\n${truncate(result.stderr, MAX_TOOL_OUTPUT / 2)}` : ""
          ]
            .filter(Boolean)
            .join("\n");
          return { ok: true, args, text, exitCode: result.exitCode };
        }
        case "codegeni_scan": {
          const result = (await this.registry.execute("codegeni_scan", { path: args.path ?? "." }, context)) as {
            diagnostics: unknown[];
          };
          return { ok: true, args, text: truncate(JSON.stringify(result.diagnostics, null, 1), MAX_TOOL_OUTPUT) };
        }
        case "find_symbol": {
          const result = await this.registry.execute("find_symbol", { file: args.file, query: args.query }, context);
          return { ok: true, args, text: truncate(JSON.stringify(result, null, 1), MAX_TOOL_OUTPUT) };
        }
        default: {
          const result = await this.registry.execute(name, args, context);
          return { ok: true, args, text: formatResult(name, result) };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, args, text: `Error: ${truncate(message, 2000)}` };
    }
  }

  private async readFile(args: Record<string, unknown>, context: ToolContext): Promise<string> {
    const result = (await this.registry.execute("read_file", { path: args.path }, context)) as { content: string };
    const lines = result.content.split("\n");
    const start = Math.max(1, Number(args.startLine) || 1);
    const end = Math.min(lines.length, Number(args.endLine) || lines.length);
    let body = lines.slice(start - 1, end).join("\n");
    let note = "";
    if (body.length > MAX_TOOL_OUTPUT) {
      body = body.slice(0, MAX_TOOL_OUTPUT);
      const shownLines = body.split("\n").length;
      note = `\n[truncated: showing lines ${start}-${start + shownLines - 1} of ${lines.length}; use startLine/endLine to read more]`;
    }
    return `${args.path} (lines ${start}-${end} of ${lines.length}):\n${body}${note}`;
  }
}

async function buildSystemPrompt(workspaceRoot: string, mode: "auto" | "manual"): Promise<string> {
  let listing = "";
  try {
    const entries = await fs.readdir(workspaceRoot, { withFileTypes: true });
    listing = entries
      .filter((e) => !e.name.startsWith(".") || [".github", ".env.example"].includes(e.name))
      .slice(0, 60)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .join("  ");
  } catch {
    // ignore
  }

  let projectNotes = "";
  for (const name of ["ESHI.md", "AGENTS.md", "CLAUDE.md"]) {
    try {
      const text = await fs.readFile(path.join(workspaceRoot, name), "utf-8");
      projectNotes = `\n\nProject instructions from ${name}:\n${truncate(text, 6000)}`;
      break;
    } catch {
      // not present
    }
  }

  const modeRules =
    mode === "manual"
      ? "You are in MANUAL (read-only) mode: you can inspect the code but cannot edit files or run commands. Propose changes as unified diffs or code blocks for the user to apply."
      : "You are in AUTO mode: you may edit files and run commands to complete the task.";

  return `You are Eshi, the coding agent inside CodeGeni. You help the user understand, write, fix, refactor and review code in their workspace by calling tools.

Workspace root: ${workspaceRoot}
OS: ${os.platform()} ${os.release()}
Date: ${new Date().toISOString().slice(0, 10)}
Top-level entries: ${listing || "(unknown)"}

${modeRules}

How to work:
- Explore before you change: use search_files, list_directory and read_file to find the relevant code. Never guess file contents.
- All paths are relative to the workspace root.
- To change an existing file, read it first, then use edit_file with an exact, unique oldText snippet. Use write_file only for new files or full rewrites.
- Keep changes minimal and consistent with the existing style. Do not reformat unrelated code, and do not add comments, docstrings or features the user did not ask for.
- After changing code, verify it when you can: run the relevant tests, type-checker, or linter with run_shell, and fix what you broke.
- If a tool returns an error, read the message and adjust; do not repeat the same failing call.
- Never run destructive commands (deleting outside the task, git push, force resets) and never print secrets from .env files.
- Ask the user a question instead of guessing when the request is ambiguous.

When you are finished, reply without calling a tool. Give a short summary: what you changed (files), how you verified it, and anything left to do. Use Markdown.${projectNotes}`;
}

function parseTextToolCall(content: string, toolNames: Set<string>): ChatToolCall | undefined {
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(match[0]);
    const name = parsed?.name ?? parsed?.function?.name ?? parsed?.tool;
    const args = parsed?.arguments ?? parsed?.parameters ?? parsed?.function?.arguments ?? parsed?.args ?? {};
    if (typeof name === "string" && toolNames.has(name)) {
      return {
        id: `text-${Date.now()}`,
        type: "function",
        function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) }
      };
    }
  } catch {
    // not a tool call
  }
  return undefined;
}

/** Shrinks old tool outputs when the conversation grows too large for the context window. */
function compactContext(messages: ChatMessage[]): void {
  const size = () => messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
  for (let i = 1; i < messages.length - 6 && size() > MAX_CONTEXT_CHARS; i++) {
    const msg = messages[i];
    if (msg.role === "tool" && msg.content.length > 400) {
      msg.content = `${msg.content.slice(0, 300)}\n[older output trimmed to save context]`;
    }
  }
}

function formatResult(name: string, result: unknown): string {
  if (name === "git_diff" && result && typeof (result as any).diff === "string") {
    return truncate((result as any).diff || "(no changes)", MAX_TOOL_OUTPUT);
  }
  if (name === "list_directory" && Array.isArray((result as any)?.entries)) {
    return (result as any).entries.map((e: any) => (e.isDirectory ? `${e.path}/` : e.path)).join("\n") || "(empty)";
  }
  if (name === "search_files" && Array.isArray((result as any)?.matches)) {
    const matches = (result as any).matches as Array<{ path: string; preview?: string }>;
    return matches.length ? matches.map((m) => (m.preview ? `${m.path}: ${m.preview}` : m.path)).join("\n") : "(no matches)";
  }
  return truncate(JSON.stringify(result, null, 1), MAX_TOOL_OUTPUT);
}

function describeArgs(args: Record<string, unknown>): string {
  const key = args.path ?? args.file ?? args.command ?? args.pattern;
  if (!key) return "";
  const lines = String(key).split("\n");
  const first = lines[0].length > 120 ? `${lines[0].slice(0, 120)}…` : lines[0];
  return ` ${first}${lines.length > 1 ? " …" : ""}`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…[${text.length - max} more characters]` : text;
}
