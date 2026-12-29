#!/usr/bin/env bun
/**
 * Eshi terminal client.
 *
 *   bun run eshi                       interactive chat in the current directory
 *   bun run eshi "fix the failing test" one-shot task
 *   bun run eshi --dir ../my-app --manual
 *
 * Commands inside the chat: /mode auto|manual, /clear, /status, /exit
 */
import path from "node:path";
import readline from "node:readline/promises";
import { loadEnvFile } from "./env";

loadEnvFile();
const { CodegeniBrain } = await import("./brain");

const argv = process.argv.slice(2);
let workspace = process.env.CODEGENI_WORKSPACE ?? process.env.INIT_CWD ?? process.cwd();
let mode: "auto" | "manual" = "auto";
const goalParts: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--dir" || arg === "-d") {
    workspace = argv[++i];
  } else if (arg === "--manual") {
    mode = "manual";
  } else if (arg === "--help" || arg === "-h") {
    console.log("Usage: eshi [--dir <workspace>] [--manual] [task...]");
    process.exit(0);
  } else {
    goalParts.push(arg);
  }
}
const brain = new CodegeniBrain();
try {
  // On a server (CODEGENI_WORKSPACES_ROOT set) --dir takes a project name, e.g. --dir my-app.
  workspace = brain.workspacesRoot ? brain.resolveWorkspace(workspace) : path.resolve(workspace);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
if (!brain.eshi) {
  console.error("Eshi needs an LLM. Set CODEGENI_LLM_BASE_URL (see .env.example).");
  process.exit(1);
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

const history: Array<{ role: "user" | "assistant"; content: string }> = [];

async function runTask(goal: string): Promise<void> {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  const started = Date.now();
  try {
    const result = await brain.handleTask(
      { goal, mode, history, workspaceRoot: workspace },
      {
        signal: controller.signal,
        onEvent: (event) => {
          if (event.stage === "tool") {
            console.log(dim(`  ⚙ ${event.message}`));
          } else if (event.stage === "error") {
            console.log(red(`  ✗ ${event.message}`));
          } else if (event.stage === "plan" && !event.message.startsWith("Eshi is working")) {
            console.log(dim(`  … ${event.message.split("\n")[0]}`));
          }
        }
      }
    );
    const summary = "summary" in result ? result.summary : JSON.stringify(result, null, 2);
    console.log(`\n${cyan("Eshi")}: ${summary}\n`);
    console.log(dim(`(${((Date.now() - started) / 1000).toFixed(1)}s)`));
    history.push({ role: "user", content: goal }, { role: "assistant", content: summary });
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

if (goalParts.length > 0) {
  await runTask(goalParts.join(" "));
  process.exit(0);
}

console.log(bold("CodeGeni · Eshi"));
console.log(dim(`workspace ${workspace}`));
console.log(dim(`model     ${brain.llm!.config.model} @ ${brain.llm!.config.baseUrl}`));
console.log(dim(`mode      ${mode}   (/mode auto|manual, /clear, /status, /exit, Ctrl+C cancels a task)\n`));

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
while (true) {
  let line: string;
  try {
    line = (await rl.question(bold("you › "))).trim();
  } catch {
    break;
  }
  if (!line) continue;
  if (line === "/exit" || line === "/quit") break;
  if (line === "/clear") {
    history.length = 0;
    console.log(dim("history cleared"));
    continue;
  }
  if (line.startsWith("/mode")) {
    const next = line.split(/\s+/)[1];
    if (next === "auto" || next === "manual") mode = next;
    console.log(dim(`mode ${mode}`));
    continue;
  }
  if (line === "/status") {
    console.log(await brain.llmStatus());
    continue;
  }
  rl.pause();
  try {
    await runTask(line);
  } catch (error) {
    console.log(red(`Error: ${(error as Error).message}`));
  }
  rl.resume();
}
rl.close();
process.exit(0);
