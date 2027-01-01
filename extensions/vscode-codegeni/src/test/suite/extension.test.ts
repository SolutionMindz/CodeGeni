import * as assert from "assert";
import * as vscode from "vscode";
import type { ChatService } from "../../chat/chatService";
import type { ChatPanelProvider } from "../../chat/webviewProvider";

interface Api {
  chatService: ChatService;
  provider: ChatPanelProvider;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe("CodeGeni VS Code extension", function () {
  this.timeout(60_000);
  let api: Api;

  before(async () => {
    const extension = vscode.extensions.getExtension<Api>("SolutionMind.codegeni");
    assert.ok(extension, "extension should be installed");
    api = await extension!.activate();
  });

  it("registers its commands", async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      "codegeni.connect",
      "codegeni.selectProject",
      "codegeni.addProject",
      "codegeni.chat.open",
      "codegeni.chat.send",
      "codegeni.chat.cancel",
      "codegeni.chat.clear",
      "codegeni.chat.logout",
      "codegeni.chat.showDiff"
    ]) {
      assert.ok(commands.includes(id), `${id} should be registered`);
    }
  });

  it("declares the chat view as a webview", () => {
    const pkg = vscode.extensions.getExtension("SolutionMind.codegeni")!.packageJSON;
    const view = pkg.contributes.views.codegeni.find((v: { id: string }) => v.id === "codegeniChat");
    assert.strictEqual(view?.type, "webview", "without type: webview VS Code renders an empty tree view");
  });

  it("renders the chat panel when opened", async () => {
    await vscode.commands.executeCommand("workbench.view.extension.codegeni");
    await waitFor(() => api.provider.isResolved(), 20_000, "the chat webview to resolve");
    await waitFor(() => api.provider.getStatus()?.state !== "checking", 20_000, "the connection check");
    // No brain on localhost in the test run: the panel must report why, not hang.
    const status = api.provider.getStatus()!;
    assert.ok(status.state === "connected" || /Cannot reach|token/i.test(status.error ?? ""), JSON.stringify(status));
  });

  const e2eUrl = process.env.CODEGENI_E2E_BRAIN_URL;
  const e2eToken = process.env.CODEGENI_E2E_TOKEN;
  const e2eWorkspace = process.env.CODEGENI_E2E_WORKSPACE;
  (e2eUrl && e2eToken && e2eWorkspace ? it : it.skip)("chats with Eshi on the cloud brain end to end", async function () {
    this.timeout(600_000);
    const config = vscode.workspace.getConfiguration("codegeni");
    await config.update("brainUrl", e2eUrl, vscode.ConfigurationTarget.Global);
    await config.update("remoteWorkspace", e2eWorkspace, vscode.ConfigurationTarget.Global);
    await api.chatService.storeApiKey(e2eToken!);
    await api.chatService.clearHistory();
    await api.chatService.setMode("auto");

    const status = await api.provider.refreshStatus();
    assert.strictEqual(status.state, "connected", JSON.stringify(status));
    assert.ok(status.model, "server should report its model");

    await vscode.commands.executeCommand(
      "codegeni.chat.send",
      "The test in test_mathx.py fails. Fix the bug in mathx.py (do not change the test), run python3 -m pytest -q, and confirm it passes."
    );
    let state = api.chatService.getState();
    let reply = state.messages[state.messages.length - 1];
    assert.strictEqual(reply.role, "assistant");
    assert.strictEqual(reply.status, "complete", `reply should finish, got ${reply.status}: ${reply.content}`);
    assert.ok(reply.content.length > 0 && !reply.content.startsWith("Eshi is"), reply.content);
    assert.ok(reply.diffTargets?.includes("mathx.py"), `changed files: ${JSON.stringify(reply.diffTargets)}`);

    // The server-side change is visible to the editor through the remote provider.
    const diff = await api.chatService.brain.fileDiff(e2eWorkspace!, "mathx.py");
    assert.ok(diff.original.includes("a - b"), "HEAD should hold the bug");
    assert.ok(diff.modified?.includes("a + b"), `file should be fixed: ${diff.modified}`);
    const uri = vscode.Uri.from({ scheme: "codegeni-remote", path: "/mathx.py", query: `workspace=${e2eWorkspace}` });
    const doc = await vscode.workspace.openTextDocument(uri);
    assert.ok(doc.getText().includes("a + b"));
    await vscode.commands.executeCommand("codegeni.chat.showDiff", "mathx.py");

    // Follow-up uses the previous turn (it must be in history, i.e. marked complete).
    await vscode.commands.executeCommand("codegeni.chat.send", "In one sentence, what did you change in your previous answer? Do not use tools.");
    state = api.chatService.getState();
    reply = state.messages[state.messages.length - 1];
    assert.strictEqual(reply.status, "complete", reply.content);
    assert.ok(/add|\+|subtract|minus/i.test(reply.content), reply.content);
  });
});
