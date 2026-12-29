import * as vscode from "vscode";
import { ChatService, REMOTE_SCHEME } from "./chat/chatService";
import { ChatPanelProvider } from "./chat/webviewProvider";
import { addProject, connectToServer, pickProject, RemoteFileProvider } from "./chat/connect";

export async function activate(context: vscode.ExtensionContext) {
  const chatService = new ChatService(context);
  const provider = new ChatPanelProvider(context.extensionUri, chatService);
  const localRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri;

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatPanelProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.workspace.registerTextDocumentContentProvider(REMOTE_SCHEME, new RemoteFileProvider(chatService.brain))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("codegeni.chat.open", () => provider.reveal()),
    vscode.commands.registerCommand("codegeni.chat.send", async (preset?: string) => {
      const text =
        typeof preset === "string" ? preset : await vscode.window.showInputBox({ prompt: "Ask Eshi (CodeGeni)" });
      if (typeof text === "string" && text.trim()) {
        await chatService.sendMessage(text, { workspaceRoot: localRoot() });
      }
    }),
    vscode.commands.registerCommand("codegeni.chat.cancel", () => chatService.cancel()),
    vscode.commands.registerCommand("codegeni.chat.clear", () => chatService.clearHistory()),
    vscode.commands.registerCommand("codegeni.chat.logout", async () => {
      await chatService.clearApiKey();
      provider.refreshStatus();
      vscode.window.showInformationMessage("CodeGeni: access token cleared.");
    }),
    vscode.commands.registerCommand("codegeni.chat.showDiff", async (relativePath: string) => {
      await chatService.showDiff(String(relativePath ?? ""), localRoot());
    }),
    vscode.commands.registerCommand("codegeni.connect", async () => {
      await connectToServer(context, chatService.brain);
      provider.refreshStatus();
    }),
    vscode.commands.registerCommand("codegeni.selectProject", async () => {
      await pickProject(chatService.brain);
      provider.refreshStatus();
    }),
    vscode.commands.registerCommand("codegeni.addProject", async () => {
      const name = await addProject(chatService.brain);
      if (name) {
        await vscode.workspace.getConfiguration("codegeni").update("remoteWorkspace", name, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage(`CodeGeni: project "${name}" added on the server and selected.`);
      }
      provider.refreshStatus();
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("codegeni.chat.mode")) {
        const mode = vscode.workspace.getConfiguration("codegeni").get<string>("chat.mode", "auto");
        void chatService.setMode(mode === "manual" ? "manual" : "auto");
      }
      if (event.affectsConfiguration("codegeni.brainUrl") || event.affectsConfiguration("codegeni.remoteWorkspace")) {
        provider.refreshStatus();
      }
    })
  );

  return { chatService, provider };
}

export function deactivate(): void {
  // noop
}
