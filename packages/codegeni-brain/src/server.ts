import { z } from "zod";
import { loadEnvFile } from "./env";

const envFile = loadEnvFile();
const { CodegeniBrain } = await import("./brain");

const brain = new CodegeniBrain({ workspaceRoot: process.env.CODEGENI_WORKSPACE ?? process.cwd() });
const port = Number(process.env.CODEGENI_BRAIN_PORT ?? 4100);
const hostname = process.env.CODEGENI_BRAIN_HOST ?? "127.0.0.1";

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
      return json({ status: "ok", agent: brain.eshi ? "eshi" : "langgraph", llm: await brain.llmStatus() });
    }

    if (request.method === "POST" && url.pathname === "/tasks") {
      let task: z.infer<typeof TaskSchema>;
      try {
        task = TaskSchema.parse(await request.json());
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

console.log(`CodeGeni Brain listening on http://${hostname}:${port}`);
if (envFile) {
  console.log(`Loaded settings from ${envFile}`);
}
console.log(
  brain.llm
    ? `Agent: Eshi using ${brain.llm.config.model} at ${brain.llm.config.baseUrl}`
    : "Agent: fixed LangGraph pipeline (set CODEGENI_LLM_BASE_URL to enable Eshi)"
);
