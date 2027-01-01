import * as vscode from "vscode";
import { ChatService } from "./chatService";
import { ChatSessionState } from "./types";

export interface PanelStatus {
  brainUrl: string;
  remote: boolean;
  project: string;
  hasToken: boolean;
  state: "checking" | "connected" | "error";
  model?: string;
  error?: string;
}

export class ChatPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = "codegeniChat";
  private view?: vscode.WebviewView;
  private status?: PanelStatus;
  private statusRun = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly chatService: ChatService
  ) {
    this.chatService.onDidChangeSession((state) => this.postState(state));
  }

  /** Last computed connection status (also used by tests). */
  getStatus(): PanelStatus | undefined {
    return this.status;
  }

  isResolved(): boolean {
    return Boolean(this.view);
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")]
    };
    webviewView.webview.html = this.renderHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((message) => this.onMessage(message));
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.refreshStatus();
      }
    });
    this.postState(this.chatService.getState());
    void this.refreshStatus();
  }

  reveal(): void {
    if (this.view) {
      this.view.show?.(true);
    } else {
      void vscode.commands.executeCommand("workbench.view.extension.codegeni");
    }
  }

  /** Checks the brain and token, and shows the result in the panel header. */
  async refreshStatus(): Promise<PanelStatus> {
    const run = ++this.statusRun;
    const brain = this.chatService.brain;
    const base: PanelStatus = {
      brainUrl: brain.baseUrl,
      remote: brain.isRemote,
      project: brain.remoteWorkspace || vscode.workspace.workspaceFolders?.[0]?.name || "",
      hasToken: Boolean(await brain.token()),
      state: "checking"
    };
    this.status = base;
    this.post({ type: "status", payload: base });
    let next: PanelStatus;
    try {
      const health = await brain.health();
      if (health.auth) {
        // Anonymous /health always answers; /workspaces verifies the token.
        await brain.listWorkspaces();
      }
      next = { ...base, state: "connected", model: health.llm?.model };
      if (health.llm && health.llm.reachable === false) {
        next = { ...next, state: "error", error: `Server cannot reach its LLM: ${health.llm.error ?? "unknown"}` };
      } else if (!base.project) {
        next = { ...next, state: "error", error: base.remote ? "Pick a project" : "Open a folder, or connect to a server and pick a project" };
      }
    } catch (error) {
      next = { ...base, state: "error", error: error instanceof Error ? error.message : String(error) };
    }
    if (run === this.statusRun) {
      this.status = next;
      this.post({ type: "status", payload: next });
    }
    return next;
  }

  private post(message: unknown): void {
    if (this.view) {
      void Promise.resolve(this.view.webview.postMessage(message)).catch(() => undefined);
    }
  }

  private postState(state: ChatSessionState): void {
    this.post({ type: "session:update", payload: state });
  }

  private async onMessage(message: any) {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
    switch (message?.type) {
      case "chat:ready":
        this.postState(this.chatService.getState());
        if (this.status) {
          this.post({ type: "status", payload: this.status });
        }
        break;
      case "chat:send":
        await this.chatService.sendMessage(String(message.text ?? ""), { workspaceRoot });
        break;
      case "chat:cancel":
        this.chatService.cancel();
        break;
      case "chat:clear":
        await this.chatService.clearHistory();
        break;
      case "chat:connect":
        await vscode.commands.executeCommand("codegeni.connect");
        break;
      case "chat:selectProject":
        await vscode.commands.executeCommand("codegeni.selectProject");
        break;
      case "chat:refreshStatus":
        await this.refreshStatus();
        break;
      case "chat:mode":
        if (message.mode === "auto" || message.mode === "manual") {
          await this.chatService.setMode(message.mode);
          await vscode.workspace.getConfiguration("codegeni").update("chat.mode", message.mode, vscode.ConfigurationTarget.Global);
        }
        break;
      case "chat:openDiff":
        if (typeof message.path === "string") {
          await vscode.commands.executeCommand("codegeni.chat.showDiff", message.path);
        }
        break;
      case "chat:openFile":
        if (typeof message.path === "string") {
          await this.chatService.openFile(message.path);
        }
        break;
      case "chat:agentFilter":
        if (["planner", "coder", "reviewer", "all"].includes(message.agent)) {
          await this.chatService.setAgentFilter(message.agent);
        }
        break;
      default:
        break;
    }
  }

  private renderHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "chatPanel.js"));
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https:; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' ${webview.cspSource};" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CodeGeni Chat</title>
  <style>
    body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background); margin: 0; display: flex; flex-direction: column; height: 100vh; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none;
      padding: 4px 10px; border-radius: 2px; cursor: pointer; font: inherit; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    button:disabled { opacity: 0.5; cursor: default; }
    #status { padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border); font-size: 0.85em;
      display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    #status .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-descriptionForeground); flex: none; }
    #status.connected .dot { background: var(--vscode-testing-iconPassed, #3fb950); }
    #status.error .dot { background: var(--vscode-testing-iconFailed, #f85149); }
    #status .text { flex: 1; min-width: 120px; overflow-wrap: anywhere; cursor: pointer; }
    #status .err { color: var(--vscode-errorForeground); display: block; }
    #chat { flex: 1; overflow-y: auto; padding: 8px 10px; }
    #empty { opacity: 0.75; padding: 8px 2px; line-height: 1.5; }
    .message { margin-bottom: 10px; border-radius: 6px; padding: 6px 8px;
      background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-editorWidget-border, transparent); }
    .message.user { background: var(--vscode-input-background); }
    .message.error { border-color: var(--vscode-inputValidation-errorBorder, #f85149); }
    .message .meta { font-size: 0.75em; opacity: 0.7; margin-bottom: 4px; }
    .content { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
    .content pre { white-space: pre; overflow-x: auto; background: var(--vscode-textCodeBlock-background);
      padding: 6px; border-radius: 4px; margin: 4px 0; }
    .content code { font-family: var(--vscode-editor-font-family); font-size: 0.95em;
      background: var(--vscode-textCodeBlock-background); padding: 0 3px; border-radius: 3px; }
    .content pre code { background: none; padding: 0; }
    .steps { font-size: 0.8em; opacity: 0.8; margin-top: 4px; white-space: pre-wrap; font-family: var(--vscode-editor-font-family); }
    .files { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 4px; align-items: center; font-size: 0.85em; }
    .files button { padding: 1px 6px; }
    details { border-top: 1px solid var(--vscode-panel-border); padding: 4px 10px; }
    details summary { cursor: pointer; font-size: 0.85em; opacity: 0.85; }
    details .body { max-height: 180px; overflow-y: auto; font-size: 0.8em; }
    details pre { white-space: pre-wrap; margin: 2px 0 6px; }
    #controls { padding: 8px 10px; border-top: 1px solid var(--vscode-panel-border); display: flex; flex-direction: column; gap: 6px; }
    #prompt { width: 100%; box-sizing: border-box; min-height: 56px; resize: vertical; font: inherit;
      color: var(--vscode-input-foreground); background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent); padding: 4px 6px; }
    #prompt:focus { outline: 1px solid var(--vscode-focusBorder); }
    .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .row .spacer { flex: 1; }
    select { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border); font: inherit; }
    .hint { font-size: 0.75em; opacity: 0.6; }
  </style>
</head>
<body>
  <div id="status" class="checking">
    <span class="dot"></span>
    <span class="text" id="statusText" title="Click to re-check">Checking connection…</span>
    <button id="connect" class="secondary">Connect…</button>
    <button id="project" class="secondary" style="display:none">Project…</button>
  </div>
  <section id="chat"><div id="empty">
    <b>Eshi</b> is CodeGeni's coding agent. Ask it to explain, fix, refactor or test code.<br/>
    Using a CodeGeni server? Click <b>Connect…</b> first.
  </div></section>
  <details id="timelineBox"><summary>Steps</summary><div class="body"><ol id="timelineList"></ol></div></details>
  <details id="toolBox"><summary>Tool output</summary><div class="body" id="toolLogEntries"></div></details>
  <section id="controls">
    <textarea id="prompt" placeholder="Ask Eshi… (Enter to send, Shift+Enter for a new line)"></textarea>
    <div class="row">
      <button id="send">Send</button>
      <button id="cancel" class="secondary" disabled>Stop</button>
      <span class="spacer"></span>
      <label class="hint" for="modeSelect">Mode</label>
      <select id="modeSelect" title="Auto: Eshi may edit files and run commands. Manual: read-only.">
        <option value="auto">Auto</option>
        <option value="manual">Manual (read-only)</option>
      </select>
      <button id="clear" class="secondary" title="Clear conversation">Clear</button>
    </div>
  </section>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
