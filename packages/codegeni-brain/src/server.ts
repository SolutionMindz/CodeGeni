import crypto from "node:crypto";
import { z } from "zod";
import { loadEnvFile } from "./env";

const envFile = loadEnvFile();
const { CodegeniBrain } = await import("./brain");

const brain = new CodegeniBrain({ workspaceRoot: process.env.CODEGENI_WORKSPACE ?? process.cwd() });
const port = Number(process.env.CODEGENI_BRAIN_PORT ?? 4100);
const hostname = process.env.CODEGENI_BRAIN_HOST ?? "127.0.0.1";
const token = process.env.CODEGENI_BRAIN_TOKEN?.trim() || undefined;
const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(hostname);

if (!token && !isLoopback) {
  // Eshi can edit files and run commands: never expose it without auth.
  console.error(`Refusing to listen on ${hostname} without CODEGENI_BRAIN_TOKEN. Set a long random token.`);
  process.exit(1);
}
if (token && token.length < 24) {
  console.error("CODEGENI_BRAIN_TOKEN must be at least 24 characters.");
  process.exit(1);
}

function authorized(request: Request): boolean {
  if (!token) {
    return true;
  }
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const a = Buffer.from(presented);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const TaskSchema = z.object({
  goal: z.string().min(1),
  workspaceRoot: z.string().min(1).optional(),
  mode: z.enum(["auto", "manual"]).optional(),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() }))
    .optional(),
  planHints: z.array(z.string()).optional(),
  maxSteps: z.number().int().min(1).max(100).optional(),
  stream: z.boolean().optional()
});

Bun.serve({
  port,
  hostname,
  idleTimeout: 255,
  fetch: async (request) => {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      const base = { status: "ok", agent: brain.eshi ? "eshi" : "langgraph", auth: Boolean(token) };
      // LLM details only for authenticated callers.
      return json(authorized(request) ? { ...base, llm: await brain.llmStatus() } : base);
    }

    if (!authorized(request)) {
      return json({ error: "Unauthorized: send Authorization: Bearer <CODEGENI_BRAIN_TOKEN>" }, 401);
    }

    if (request.method === "GET" && url.pathname === "/workspaces") {
      return json({ root: brain.workspacesRoot ?? null, workspaces: brain.listWorkspaces() });
    }

    if (request.method === "POST" && url.pathname === "/tasks") {
      let task: z.infer<typeof TaskSchema>;
      try {
        task = TaskSchema.parse(await request.json());
        task.workspaceRoot = brain.resolveWorkspace(task.workspaceRoot);
      } catch (error) {
        return json({ error: (error as Error).message }, 400);
      }

      if (!task.stream || !brain.eshi) {
        try {
          return json(await brain.handleTask(task, { signal: request.signal }));
        } catch (error) {
          return json({ error: (error as Error).message }, 500);
        }
      }

      // Streaming: JSON chunks separated by a blank line. Each chunk carries only
      // the new events/toolResults plus the current summary, which is the shape
      // the VS Code extension's consumeStream() accumulates.
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
          const send = (payload: unknown) => {
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n\n`));
            } catch {
              // client went away
            }
          };
          let status = "Eshi is thinking…";
          // Proxies such as Cloudflare drop responses that are silent for ~100s;
          // a single LLM step can take longer, so send a heartbeat chunk.
          const heartbeat = setInterval(() => send({ summary: status, events: [], artifacts: { toolResults: [] } }), 15_000);
          try {
            const result = await brain.handleTask(task, {
              signal: request.signal,
              onEvent: (event, toolResult) => {
                if (event.stage === "tool" || event.stage === "error") {
                  status = `Eshi is working… (${event.message})`;
                }
                send({
                  summary: status,
                  events: [event],
                  artifacts: { toolResults: toolResult ? [toolResult] : [] }
                });
              }
            });
            const summary = "summary" in result ? result.summary : "Task completed.";
            send({ summary, events: [], artifacts: { toolResults: [] }, done: true });
          } catch (error) {
            send({ summary: `Error: ${(error as Error).message}`, events: [], done: true });
          } finally {
            clearInterval(heartbeat);
          }
          controller.close();
        }
      });
      return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8" } });
    }

    return json({ error: "Not found" }, 404);
  }
});

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" }
  });
}

console.log(`CodeGeni Brain listening on http://${hostname}:${port}${token ? " (token auth on)" : ""}`);
if (brain.workspacesRoot) {
  console.log(`Workspaces confined to ${brain.workspacesRoot}`);
}
if (envFile) {
  console.log(`Loaded settings from ${envFile}`);
}
console.log(
  brain.llm
    ? `Agent: Eshi using ${brain.llm.config.model} at ${brain.llm.config.baseUrl}`
    : "Agent: fixed LangGraph pipeline (set CODEGENI_LLM_BASE_URL to enable Eshi)"
);
