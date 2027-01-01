import * as vscode from "vscode";

export const API_KEY_SECRET = "codegeni.apiKey";

export interface BrainHealth {
  status: string;
  agent?: string;
  auth?: boolean;
  llm?: { configured: boolean; reachable?: boolean; model?: string; baseUrl?: string; error?: string };
}

/** Thin HTTP client for the CodeGeni brain (local or https://codegeni.example.com). */
export class BrainClient {
  constructor(private readonly context: vscode.ExtensionContext) {}

  get baseUrl(): string {
    const url = vscode.workspace.getConfiguration("codegeni").get<string>("brainUrl", "http://localhost:4100");
    return url.trim().replace(/\/+$/, "");
  }

  get remoteWorkspace(): string {
    return vscode.workspace.getConfiguration("codegeni").get<string>("remoteWorkspace", "").trim();
  }

  get isRemote(): boolean {
    return this.remoteWorkspace.length > 0;
  }

  async token(): Promise<string | undefined> {
    return (await this.context.secrets.get(API_KEY_SECRET)) || undefined;
  }

  async request(path: string, init: RequestInit = {}, override?: { baseUrl?: string; token?: string }): Promise<Response> {
    const base = (override?.baseUrl ?? this.baseUrl).replace(/\/+$/, "");
    const token = override?.token ?? (await this.token());
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        ...init,
        headers: {
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers as Record<string, string> | undefined),
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      });
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        throw error;
      }
      const cause = (error as { cause?: { code?: string; message?: string } }).cause;
      const detail = cause?.code ?? cause?.message ?? (error as Error).message;
      throw new Error(
        `Cannot reach the CodeGeni brain at ${base} (${detail}). ` +
          (base.includes("localhost") || base.includes("127.0.0.1")
            ? "Start it with `bun run brain`, or run \"CodeGeni: Connect to Server\" to use a cloud server."
            : "Check the URL and your network, then run \"CodeGeni: Connect to Server\".")
      );
    }
    if (response.status === 401) {
      throw new Error(
        token
          ? "The CodeGeni server rejected your access token. Run \"CodeGeni: Connect to Server\" and paste the current token."
          : "This CodeGeni server needs an access token. Run \"CodeGeni: Connect to Server\" and paste it."
      );
    }
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const body = (await response.json()) as { error?: string };
        if (body?.error) {
          message = body.error;
        }
      } catch {
        // not JSON
      }
      throw new Error(`CodeGeni brain: ${message}`);
    }
    return response;
  }

  async health(override?: { baseUrl?: string; token?: string }): Promise<BrainHealth> {
    return (await (await this.request("/health", {}, override)).json()) as BrainHealth;
  }

  async listWorkspaces(override?: { baseUrl?: string; token?: string }): Promise<{ root: string | null; workspaces: string[] }> {
    return (await (await this.request("/workspaces", {}, override)).json()) as { root: string | null; workspaces: string[] };
  }

  async addWorkspace(name: string, gitUrl: string, branch?: string): Promise<string[]> {
    const response = await this.request("/workspaces", {
      method: "POST",
      body: JSON.stringify({ name, gitUrl, ...(branch ? { branch } : {}) })
    });
    return ((await response.json()) as { workspaces: string[] }).workspaces;
  }

  async fileDiff(workspace: string, path: string): Promise<{ original: string; modified: string | null; diff: string }> {
    const query = new URLSearchParams({ workspace, path });
    return (await (await this.request(`/diff?${query}`)).json()) as { original: string; modified: string | null; diff: string };
  }

  async readFile(workspace: string, path: string): Promise<string> {
    const query = new URLSearchParams({ workspace, path });
    return ((await (await this.request(`/file?${query}`)).json()) as { content: string }).content;
  }
}
