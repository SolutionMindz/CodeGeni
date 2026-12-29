import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCodegeniToolRegistry } from "@codegeni/tools";
import { EshiAgent } from "./eshi-agent";
import type { ChatMessage, ChatResult, LlmClient } from "../llm/client";

/** Fake LLM that replays scripted replies and records what it was sent. */
function scriptedLlm(replies: Array<Partial<ChatResult>>) {
  const calls: ChatMessage[][] = [];
  const llm = {
    config: { baseUrl: "http://fake", model: "fake-model" },
    async chat(messages: ChatMessage[]) {
      calls.push(structuredClone(messages));
      const next = replies.shift() ?? { content: "done" };
      return { content: "", toolCalls: [], ...next } as ChatResult;
    }
  } as unknown as LlmClient;
  return { llm, calls };
}

const call = (name: string, args: Record<string, unknown>, id = name) => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) }
});

async function tempWorkspace(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eshi-"));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}

describe("EshiAgent", () => {
  test("reads, edits, and summarizes", async () => {
    const dir = await tempWorkspace({ "a.py": "x = 1\ny = 2\n" });
    const { llm, calls } = scriptedLlm([
      { toolCalls: [call("read_file", { path: "a.py" })] },
      { toolCalls: [call("edit_file", { path: "a.py", oldText: "y = 2", newText: "y = 3" })] },
      { content: "Changed y to 3." }
    ]);
    const result = await new EshiAgent(llm, createCodegeniToolRegistry()).run({ goal: "set y to 3", workspaceRoot: dir });

    expect(result.summary).toBe("Changed y to 3.");
    expect(await fs.readFile(path.join(dir, "a.py"), "utf-8")).toBe("x = 1\ny = 3\n");
    expect(result.artifacts.toolResults.map((t) => t.tool)).toEqual(["read_file", "edit_file"]);
    // The file content was fed back to the model as a tool message.
    const toolMsg = calls[1].find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("y = 2");
  });

  test("accepts a tool call written as JSON text", async () => {
    const dir = await tempWorkspace({ "b.txt": "hello" });
    const { llm } = scriptedLlm([
      { content: '```json\n{"name": "read_file", "arguments": {"path": "b.txt"}}\n```' },
      { content: "It says hello." }
    ]);
    const result = await new EshiAgent(llm, createCodegeniToolRegistry()).run({ goal: "read b.txt", workspaceRoot: dir });
    expect(result.artifacts.toolResults[0]?.tool).toBe("read_file");
    expect(result.artifacts.toolResults[0]?.ok).toBe(true);
  });

  test("manual mode refuses mutating tools", async () => {
    const dir = await tempWorkspace({ "c.txt": "keep" });
    const { llm } = scriptedLlm([
      { toolCalls: [call("write_file", { path: "c.txt", content: "changed" })] },
      { content: "Could not write." }
    ]);
    const result = await new EshiAgent(llm, createCodegeniToolRegistry()).run({
      goal: "overwrite",
      workspaceRoot: dir,
      mode: "manual"
    });
    expect(result.artifacts.toolResults[0]?.ok).toBe(false);
    expect(await fs.readFile(path.join(dir, "c.txt"), "utf-8")).toBe("keep");
  });

  test("blocks dangerous shell commands", async () => {
    const dir = await tempWorkspace({});
    const { llm } = scriptedLlm([{ toolCalls: [call("run_shell", { command: "git push origin main" })] }, { content: "ok" }]);
    const result = await new EshiAgent(llm, createCodegeniToolRegistry()).run({ goal: "push", workspaceRoot: dir });
    expect(result.artifacts.toolResults[0]?.ok).toBe(false);
    expect(result.artifacts.toolResults[0]?.result.stdout).toContain("blocked");
  });

  test("edit_file reports a missing or ambiguous snippet", async () => {
    const dir = await tempWorkspace({ "d.txt": "a a" });
    const { llm } = scriptedLlm([
      { toolCalls: [call("edit_file", { path: "d.txt", oldText: "zzz", newText: "b" }, "1")] },
      { toolCalls: [call("edit_file", { path: "d.txt", oldText: "a", newText: "b" }, "2")] },
      { content: "gave up" }
    ]);
    const result = await new EshiAgent(llm, createCodegeniToolRegistry()).run({ goal: "edit", workspaceRoot: dir });
    expect(result.artifacts.toolResults.map((t) => t.ok)).toEqual([false, false]);
    expect(result.artifacts.toolResults[1]?.result.stdout).toContain("occurs 2 times");
  });
});
