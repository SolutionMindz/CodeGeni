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

    // Add a project to the server by cloning a git repository into the workspaces root.
    if (request.method === "POST" && url.pathname === "/workspaces") {
      try {
        const body = z
          .object({
            name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "use letters, digits, . _ -"),
            gitUrl: z.string().regex(/^(https:\/\/|git@)[^\s]+$/, "use an https:// or git@ URL"),
            branch: z.string().regex(/^[A-Za-z0-9._\/-]+$/).optional()
          })
          .parse(await request.json());
        if (!brain.workspacesRoot) {
          return json({ error: "Adding projects needs CODEGENI_WORKSPACES_ROOT on the server." }, 400);
        }
        if (brain.listWorkspaces().includes(body.name)) {
          return json({ error: `Workspace "${body.name}" already exists.` }, 409);
        }
        const args = ["git", "clone", "--", body.gitUrl, `${brain.workspacesRoot}/${body.name}`];
        if (body.branch) {
          args.splice(2, 0, "--branch", body.branch);
        }
        const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0" } });
        const timer = setTimeout(() => proc.kill(), 300_000);
        const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
        clearTimeout(timer);
        if (code !== 0) {
          return json({ error: `git clone failed: ${stderr.trim().slice(-500)}` }, 400);
        }
        return json({ ok: true, workspace: body.name, workspaces: brain.listWorkspaces() });
      } catch (error) {
        return json({ error: (error as Error).message }, 400);
      }
    }

    // Changes in a workspace, so a remote client can review what Eshi did.
    if (request.method === "GET" && url.pathname === "/diff") {
      try {
        const root = brain.resolveWorkspace(url.searchParams.get("workspace") ?? undefined);
        const file = url.searchParams.get("path") ?? undefined;
        if (file) {
          const rel = safeRelative(file);
          const modified = await readIfExists(`${root}/${rel}`);
          const original = await gitShow(root, rel);
          const diff = await git(root, ["diff", "--", rel]);
          return json({ path: rel, original, modified, diff });
        }
        const status = await git(root, ["status", "--porcelain"]);
        const diff = await git(root, ["diff"]);
        return json({ status, diff });
      } catch (error) {
        return json({ error: (error as Error).message }, 400);
      }
    }

    if (request.method === "GET" && url.pathname === "/file") {
      try {
        const root = brain.resolveWorkspace(url.searchParams.get("workspace") ?? undefined);
        const rel = safeRelative(url.searchParams.get("path") ?? "");
        const content = await readIfExists(`${root}/${rel}`);
        return content === null ? json({ error: "not found" }, 404) : json({ path: rel, content });
      } catch (error) {
        return json({ error: (error as Error).message }, 400);
      }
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

function cleanEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !/^CODEGENI_(LLM_|BRAIN_TOKEN$)/.test(entry[0])
    )
  );
}

function safeRelative(file: string): string {
  const normalized = file.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.split("/").includes("..")) {
    throw new Error(`Invalid path: ${file}`);
  }
  return normalized;
}

async function readIfExists(absolute: string): Promise<string | null> {
  const file = Bun.file(absolute);
  if (!(await file.exists())) {
    return null;
  }
  if (file.size > 2_000_000) {
    throw new Error("File too large to transfer (over 2 MB)");
  }
  return file.text();
}

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: cleanEnv() });
  const [out, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return code === 0 ? out : "";
}

/** File content at HEAD, or "" for new/untracked files and non-git folders. */
async function gitShow(cwd: string, rel: string): Promise<string> {
  return git(cwd, ["show", `HEAD:${rel}`]);
}
