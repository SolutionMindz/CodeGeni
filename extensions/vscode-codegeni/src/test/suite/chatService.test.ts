import * as assert from "assert";
import * as vscode from "vscode";
import { ChatService } from "../../chat/chatService";

function streamResponse(chunks: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`${JSON.stringify(chunk)}\n\n`));
      }
      controller.close();
    }
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
}

function createMockContext(): vscode.ExtensionContext {
  const store = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  return {
    globalState: {
      get: (key: string, fallback?: unknown) => (store.has(key) ? store.get(key) : fallback),
      update: async (key: string, value: unknown) => void store.set(key, value),
      keys: () => Array.from(store.keys()),
      setKeysForSync: () => undefined
    },
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
      onDidChange: new vscode.EventEmitter().event
    }
  } as unknown as vscode.ExtensionContext;
}

describe("ChatService streaming", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("finishes a streamed reply and sends it as history next time", async () => {
    const bodies: any[] = [];
    let call = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      call += 1;
      return streamResponse([
        { summary: "Eshi is working…", events: [{ stage: "tool", message: "edit_file a.py" }], artifacts: { toolResults: [{ id: "1", tool: "edit_file", ok: true, args: { path: "a.py" }, result: { stdout: "ok", exitCode: 0 } }] } },
        { summary: "Eshi is working…", events: [], artifacts: { toolResults: [] } },
        { summary: `Fixed it (${call}).`, events: [{ stage: "summary", message: "Done" }], artifacts: { toolResults: [] }, done: true }
      ]);
    }) as typeof fetch;

    const service = new ChatService(createMockContext());
    const root = vscode.Uri.file(process.cwd());
    await service.sendMessage("fix a.py", { workspaceRoot: root });

    let state = service.getState();
    assert.strictEqual(state.isStreaming, false);
    const reply = state.messages[1];
    assert.strictEqual(reply.status, "complete");
    assert.strictEqual(reply.content, "Fixed it (1).");
    assert.deepStrictEqual(reply.diffTargets, ["a.py"]);
    assert.strictEqual(reply.toolLogs?.length, 1);
    assert.ok(reply.agents?.includes("coder") && reply.agents?.includes("reviewer"));

    await service.sendMessage("and now?", { workspaceRoot: root });
    assert.deepStrictEqual(bodies[1].history, [
      { role: "user", content: "fix a.py" },
      { role: "assistant", content: "Fixed it (1)." }
    ]);
    assert.strictEqual(bodies[1].stream, true);
    state = service.getState();
    assert.strictEqual(state.messages.length, 4);
  });

  it("explains an unreachable brain instead of 'fetch failed'", async () => {
    globalThis.fetch = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as typeof fetch;
    const service = new ChatService(createMockContext());
    await service.sendMessage("hello", { workspaceRoot: vscode.Uri.file(process.cwd()) });
    const reply = service.getState().messages[1];
    assert.strictEqual(reply.status, "error");
    assert.match(reply.content, /Cannot reach the CodeGeni brain .*ECONNREFUSED/);
  });

  it("marks a reply interrupted by a reload as an error on startup", () => {
    const context = createMockContext();
    void context.globalState.update("codegeni.chat.session", {
      messages: [{ id: "1", role: "assistant", content: "Eshi is working…", createdAt: 0, status: "streaming" }],
      mode: "auto",
      pinnedFiles: [],
      isStreaming: true
    });
    const service = new ChatService(context);
    assert.strictEqual(service.getState().isStreaming, false);
    assert.strictEqual(service.getState().messages[0].status, "error");
  });
});
