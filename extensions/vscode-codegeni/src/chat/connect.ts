import * as vscode from "vscode";
import { API_KEY_SECRET, BrainClient } from "./brainClient";
import { REMOTE_SCHEME } from "./chatService";

const DEFAULT_SERVER = "https://codegeni.solutionmindz.com";
const LOCAL_BRAIN = "http://localhost:4100";

function settings() {
  return vscode.workspace.getConfiguration("codegeni");
}

/**
 * Guided setup: server URL -> access token -> check -> pick a project.
 * Settings go to user settings; the token goes to VS Code's SecretStorage.
 */
export async function connectToServer(context: vscode.ExtensionContext, brain: BrainClient): Promise<boolean> {
  const current = brain.baseUrl;
  const url = await vscode.window.showInputBox({
    title: "CodeGeni: Connect (1/3) — server URL",
    prompt: `Your CodeGeni server, or ${LOCAL_BRAIN} for a brain running on this machine`,
    value: current.includes("localhost") ? DEFAULT_SERVER : current,
    ignoreFocusOut: true,
    validateInput: (value) => (/^https?:\/\/[^\s]+$/.test(value.trim()) ? undefined : "Enter a URL starting with https:// or http://")
  });
  if (!url) {
    return false;
  }
  const baseUrl = url.trim().replace(/\/+$/, "");
  const isLocal = /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(baseUrl);

  const existing = await context.secrets.get(API_KEY_SECRET);
  let token = existing;
  if (!isLocal) {
    const entered = await vscode.window.showInputBox({
      title: "CodeGeni: Connect (2/3) — access token",
      prompt: existing
        ? "Paste a new CODEGENI_BRAIN_TOKEN, or press Enter to keep the saved one"
        : "Paste the server's CODEGENI_BRAIN_TOKEN (from the server's .env)",
      password: true,
      ignoreFocusOut: true
    });
    if (entered === undefined) {
      return false;
    }
    token = entered.trim() || existing;
    if (!token) {
      vscode.window.showErrorMessage("CodeGeni: a cloud server needs its access token.");
      return false;
    }
  }

  let workspaces: string[] = [];
  let model = "";
  try {
    const health = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `CodeGeni: checking ${baseUrl}…` },
      async () => {
        const result = await brain.health({ baseUrl, token: token ?? "" });
        // /health answers anonymously; /workspaces proves the token is accepted.
        workspaces = (await brain.listWorkspaces({ baseUrl, token: token ?? "" })).workspaces;
        return result;
      }
    );
    model = health.llm?.model ?? "";
    if (health.llm && health.llm.reachable === false) {
      vscode.window.showWarningMessage(`CodeGeni: connected, but the server cannot reach its LLM: ${health.llm.error ?? "unknown error"}`);
    }
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return false;
  }

  await settings().update("brainUrl", baseUrl, vscode.ConfigurationTarget.Global);
  if (token && token !== existing) {
    await context.secrets.store(API_KEY_SECRET, token);
  }

  if (isLocal) {
    await settings().update("remoteWorkspace", "", vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(`CodeGeni: connected to the local brain${model ? ` (${model})` : ""}. Eshi works on your open folder.`);
    return true;
  }

  const picked = await pickProject(brain, workspaces);
  if (!picked) {
    vscode.window.showInformationMessage("CodeGeni: connected. Run \"CodeGeni: Select Server Project\" to choose a project.");
    return true;
  }
  vscode.window.showInformationMessage(`CodeGeni: connected to ${baseUrl}${model ? ` (${model})` : ""}, project "${picked}".`);
  return true;
}

/** Quick pick of server projects, with an option to add one from git. Saves the choice. */
export async function pickProject(brain: BrainClient, known?: string[]): Promise<string | undefined> {
  let workspaces = known;
  if (!workspaces) {
    try {
      workspaces = (await brain.listWorkspaces()).workspaces;
    } catch (error) {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }
  const ADD = "$(repo-clone) Add a project from a git URL…";
  const items: vscode.QuickPickItem[] = [
    ...workspaces.map((name) => ({ label: name, description: name === brain.remoteWorkspace ? "current" : undefined })),
    { label: ADD, alwaysShow: true }
  ];
  const choice = await vscode.window.showQuickPick(items, {
    title: "CodeGeni: Connect (3/3) — project on the server",
    placeHolder: workspaces.length ? "Which project should Eshi work on?" : "No projects on the server yet — add one from git",
    ignoreFocusOut: true
  });
  if (!choice) {
    return undefined;
  }
  const name = choice.label === ADD ? await addProject(brain) : choice.label;
  if (name) {
    await settings().update("remoteWorkspace", name, vscode.ConfigurationTarget.Global);
  }
  return name;
}

/** Clones a git repository into the server's workspaces. Suggests this folder's own remote. */
export async function addProject(brain: BrainClient): Promise<string | undefined> {
  const suggested = await localGitRemote();
  const gitUrl = await vscode.window.showInputBox({
    title: "CodeGeni: Add project — git URL",
    prompt: "HTTPS URL of the repository to clone on the server (private repos need credentials on the server)",
    value: suggested ?? "",
    ignoreFocusOut: true,
    validateInput: (value) => (/^(https:\/\/|git@)\S+$/.test(value.trim()) ? undefined : "Use an https:// or git@ URL")
  });
  if (!gitUrl) {
    return undefined;
  }
  const defaultName = gitUrl.trim().replace(/\.git$/, "").split(/[/:]/).pop() ?? "project";
  const name = await vscode.window.showInputBox({
    title: "CodeGeni: Add project — name",
    value: defaultName.replace(/[^A-Za-z0-9._-]/g, "-"),
    ignoreFocusOut: true,
    validateInput: (value) => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) ? undefined : "Letters, digits, . _ - only")
  });
  if (!name) {
    return undefined;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `CodeGeni: cloning ${name} on the server…` },
      () => brain.addWorkspace(name, gitUrl.trim())
    );
    return name;
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

async function localGitRemote(): Promise<string | undefined> {
  try {
    const git = vscode.extensions.getExtension<any>("vscode.git")?.exports?.getAPI?.(1);
    const repo = git?.repositories?.[0];
    const remote = repo?.state?.remotes?.find((r: any) => r.name === "origin") ?? repo?.state?.remotes?.[0];
    return remote?.fetchUrl ?? remote?.pushUrl;
  } catch {
    return undefined;
  }
}

/** Read-only documents for files in a server project: codegeni-remote:/path?workspace=name[&rev=HEAD]. */
export class RemoteFileProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly brain: BrainClient) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    const workspace = params.get("workspace") ?? this.brain.remoteWorkspace;
    const path = uri.path.replace(/^\/+/, "");
    if (params.get("rev") === "HEAD") {
      return (await this.brain.fileDiff(workspace, path)).original;
    }
    return this.brain.readFile(workspace, path);
  }
}

export const REMOTE_FILE_SCHEME = REMOTE_SCHEME;
