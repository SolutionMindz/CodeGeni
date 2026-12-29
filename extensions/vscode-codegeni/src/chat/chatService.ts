import * as vscode from "vscode";
import { v4 as uuid } from "uuid";
import { ChatMessage, ChatSessionState, GraphEvent, ToolLogEntry, MemoryHit, ChatServiceOptions, AgentRole } from "./types";
import { API_KEY_SECRET, BrainClient } from "./brainClient";

const SESSION_STATE_KEY = "codegeni.chat.session";
export const REMOTE_SCHEME = "codegeni-remote";

interface BrainRequestBody {
  goal: string;
  workspaceRoot: string;
  mode: "auto" | "manual";
  stream: boolean;
  history: Array<{ role: "user" | "assistant"; content: string }>;
}

interface BrainResult {
  summary: string;
  events: GraphEvent[];
  toolLogs: ToolLogEntry[];
  memoryHits: MemoryHit[];
  diffTargets: string[];
  agents: AgentRole[];
}

export class ChatService {
  private session: ChatSessionState;
  private abortController?: AbortController;
  private readonly emitter = new vscode.EventEmitter<ChatSessionState>();

  public readonly onDidChangeSession = this.emitter.event;
  readonly brain: BrainClient;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.brain = new BrainClient(context);
    const saved = this.context.globalState.get<ChatSessionState>(SESSION_STATE_KEY);
    this.session = saved ?? {
      messages: [],
      mode: vscode.workspace.getConfiguration("codegeni").get("chat.mode", "auto"),
      pinnedFiles: [],
      isStreaming: false,
      agentFilter: "all"
    };
    // A run interrupted by a window reload can never finish: mark it as such.
    this.session = {
      ...this.session,
      isStreaming: false,
      messages: this.session.messages.map((msg) =>
        msg.status === "streaming" || msg.status === "pending"
          ? { ...msg, status: "error", content: `${msg.content || ""}\n\n(Interrupted: VS Code was reloaded during this run.)`.trim() }
          : msg
      )
    };
  }

  getState(): ChatSessionState {
    return this.session;
  }

  async setMode(mode: "auto" | "manual"): Promise<void> {
    this.session = { ...this.session, mode };
    await this.persist();
    this.emitter.fire(this.session);
  }

  async setAgentFilter(agent: AgentRole | "all"): Promise<void> {
    this.session = { ...this.session, agentFilter: agent };
    await this.persist();
    this.emitter.fire(this.session);
  }

  async clearHistory(): Promise<void> {
    this.session = { ...this.session, messages: [], isStreaming: false };
    await this.persist();
    this.emitter.fire(this.session);
  }

  /** Re-broadcasts state, e.g. after settings change so the panel header refreshes. */
  refresh(): void {
    this.emitter.fire(this.session);
  }

  async sendMessage(text: string, options: ChatServiceOptions): Promise<void> {
    if (!text.trim() || this.session.isStreaming) {
      return;
    }

    // With a cloud brain the code lives on the server: send the server-side
    // project name instead of this machine's folder.
    const workspaceRoot = this.brain.remoteWorkspace || options.workspaceRoot?.fsPath;
    if (!workspaceRoot) {
      const choice = await vscode.window.showWarningMessage(
        "CodeGeni: open a folder, or connect to a CodeGeni server and pick a project.",
        "Connect to Server"
      );
      if (choice) {
        await vscode.commands.executeCommand("codegeni.connect");
      }
      return;
    }

    const history = this.session.messages
      .filter((msg) => (msg.role === "user" || msg.role === "assistant") && msg.status === "complete" && msg.content)
      .slice(-12)
      .map((msg) => ({ role: msg.role as "user" | "assistant", content: msg.content }));

    const userMessage: ChatMessage = { id: uuid(), role: "user", content: text, createdAt: Date.now(), status: "complete" };
    const assistantId = uuid();
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "Eshi is thinking…",
      createdAt: Date.now(),
      status: "streaming",
      events: [],
      toolLogs: [],
      memory: []
    };

    this.session = { ...this.session, messages: [...this.session.messages, userMessage, assistantMessage], isStreaming: true };
    this.emitter.fire(this.session);
    await this.persist();

    const body: BrainRequestBody = { goal: text, workspaceRoot, mode: this.session.mode, stream: true, history };
    const controller = new AbortController();
    this.abortController = controller;

    try {
      const result = await this.invokeBrain(body, controller.signal, assistantId);
      this.updateMessage(assistantId, {
        status: "complete",
        content: result.summary,
        events: result.events,
        toolLogs: result.toolLogs,
        memory: result.memoryHits,
        diffTargets: result.diffTargets,
        agents: result.agents
      });
    } catch (error) {
      const aborted = controller.signal.aborted;
      this.updateMessage(assistantId, {
        status: aborted ? "complete" : "error",
        content: aborted ? "Cancelled." : error instanceof Error ? error.message : String(error)
      });
    } finally {
      if (this.abortController === controller) {
        this.abortController = undefined;
      }
      this.session = { ...this.session, isStreaming: false };
      await this.persist();
      this.emitter.fire(this.session);
    }
  }

  cancel(): void {
    this.abortController?.abort();
  }

  async storeApiKey(value: string): Promise<void> {
    await this.context.secrets.store(API_KEY_SECRET, value.trim());
  }

  async clearApiKey(): Promise<void> {
    await this.context.secrets.delete(API_KEY_SECRET);
  }

  /** Opens a side-by-side diff of a file Eshi changed (server project or local folder). */
  async showDiff(relativePath: string, localRoot?: vscode.Uri): Promise<void> {
    if (!relativePath) {
      return;
    }
    try {
      if (this.brain.isRemote) {
        const workspace = this.brain.remoteWorkspace;
        const query = `workspace=${encodeURIComponent(workspace)}`;
        const left = vscode.Uri.from({ scheme: REMOTE_SCHEME, path: `/${relativePath}`, query: `${query}&rev=HEAD` });
        const right = vscode.Uri.from({ scheme: REMOTE_SCHEME, path: `/${relativePath}`, query });
        await vscode.commands.executeCommand("vscode.diff", left, right, `${relativePath} (${workspace} on server: HEAD ↔ now)`);
        return;
      }
      const folder = localRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri;
      if (!folder) {
        return;
      }
      const target = vscode.Uri.joinPath(folder, relativePath);
      // Built-in git diff against HEAD when the git extension is available.
      const gitUri = target.with({ scheme: "git", query: JSON.stringify({ path: target.fsPath, ref: "HEAD" }) });
      await vscode.commands.executeCommand("vscode.diff", gitUri, target, `${relativePath} (HEAD ↔ working tree)`);
    } catch (error) {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  /** Opens a file: from the server project (read-only) or the local folder. */
  async openFile(relativePath: string): Promise<void> {
    if (this.brain.isRemote) {
      const uri = vscode.Uri.from({
        scheme: REMOTE_SCHEME,
        path: `/${relativePath}`,
        query: `workspace=${encodeURIComponent(this.brain.remoteWorkspace)}`
      });
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder) {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, relativePath));
      await vscode.window.showTextDocument(doc, { preview: false });
    }
  }

  private updateMessage(id: string, patch: Partial<ChatMessage>): void {
    this.session = {
      ...this.session,
      messages: this.session.messages.map((msg) => (msg.id === id ? { ...msg, ...patch } : msg))
    };
  }

  private async invokeBrain(body: BrainRequestBody, signal: AbortSignal, messageId: string): Promise<BrainResult> {
    const response = await this.brain.request("/tasks", { method: "POST", body: JSON.stringify(body), signal });
    if (!response.body) {
      return this.buildResultFromPayload(await response.json());
    }
    return this.consumeStream(response.body, messageId);
  }

  /** Reads blank-line-separated JSON chunks; each carries new events/tool results and the current summary. */
  private async consumeStream(body: ReadableStream<Uint8Array>, messageId: string): Promise<BrainResult> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const acc: BrainResult = { summary: "", events: [], toolLogs: [], memoryHits: [], diffTargets: [], agents: [] };
    const agents = new Set<AgentRole>();

    const absorb = (segment: string) => {
      if (!segment.trim()) {
        return;
      }
      let payload: any;
      try {
        payload = JSON.parse(segment);
      } catch {
        return;
      }
      if (typeof payload?.error === "string" && !payload.summary) {
        throw new Error(payload.error);
      }
      const result = this.buildResultFromPayload(payload);
      acc.summary = result.summary;
      acc.events.push(...result.events);
      acc.toolLogs.push(...result.toolLogs);
      acc.memoryHits.push(...result.memoryHits);
      for (const target of result.diffTargets) {
        if (!acc.diffTargets.includes(target)) {
          acc.diffTargets.push(target);
        }
      }
      result.agents.forEach((agent) => agents.add(agent));
      acc.agents = Array.from(agents);
      this.updateMessage(messageId, {
        content: acc.summary,
        events: acc.events.slice(),
        toolLogs: acc.toolLogs.slice(),
        memory: acc.memoryHits.slice(),
        diffTargets: acc.diffTargets.slice(),
        agents: acc.agents.slice()
      });
      this.emitter.fire(this.session);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const segments = buffer.split("\n\n");
      buffer = segments.pop() ?? "";
      segments.forEach(absorb);
    }
    absorb(buffer + decoder.decode());
    return acc;
  }

  private buildResultFromPayload(payload: any): BrainResult {
    const events: GraphEvent[] = Array.isArray(payload?.events) ? payload.events : [];
    return {
      summary: payload?.summary ?? this.formatSummary(payload),
      events,
      toolLogs: this.extractToolLogs(payload?.artifacts),
      memoryHits: this.extractMemoryHits(payload?.artifacts),
      diffTargets: this.extractDiffTargets(payload?.artifacts),
      agents: this.deriveAgents(events)
    };
  }

  private extractToolLogs(artifacts: any): ToolLogEntry[] {
    const raw = artifacts?.toolResults;
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.map((entry, index) => ({
      id: entry?.id ?? `tool-${index}`,
      tool: entry?.tool ?? entry?.name ?? "unknown",
      args: entry?.args ?? {},
      stdout: entry?.result?.stdout,
      stderr: entry?.result?.stderr,
      exitCode: entry?.result?.exitCode
    }));
  }

  private extractMemoryHits(artifacts: any): MemoryHit[] {
    const raw = artifacts?.memory ?? artifacts?.memoryHits;
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.map((hit) => ({
      filePath: hit?.filePath ?? hit?.chunk?.filePath ?? "",
      score: typeof hit?.score === "number" ? hit.score : 0,
      chunk: hit?.chunk?.text ?? hit?.chunk?.document ?? hit?.chunk
    }));
  }

  private extractDiffTargets(artifacts: any): string[] {
    const results = artifacts?.toolResults;
    if (!Array.isArray(results)) {
      return [];
    }
    const paths = new Set<string>();
    for (const entry of results) {
      const ok = entry?.ok !== false;
      if (ok && (entry?.tool === "write_file" || entry?.tool === "edit_file") && typeof entry?.args?.path === "string") {
        paths.add(entry.args.path);
      }
    }
    return Array.from(paths);
  }

  private formatSummary(payload: any): string {
    if (typeof payload === "string") {
      return payload;
    }
    if (payload?.artifacts?.summary) {
      return String(payload.artifacts.summary);
    }
    if (payload?.artifacts?.toolResults) {
      return JSON.stringify(payload.artifacts.toolResults, undefined, 2);
    }
    return "Task completed.";
  }

  private deriveAgents(events: GraphEvent[]): AgentRole[] {
    const roles = new Set<AgentRole>(["assistant"]);
    events.forEach((event) => {
      switch (event.stage) {
        case "plan":
          roles.add("planner");
          break;
        case "code_intel":
        case "tool":
        case "sandbox":
          roles.add("coder");
          break;
        case "summary":
          roles.add("reviewer");
          break;
        default:
          break;
      }
    });
    return Array.from(roles);
  }

  private async persist(): Promise<void> {
    await this.context.globalState.update(SESSION_STATE_KEY, this.session);
  }
}
