import fs from "node:fs";
import path from "node:path";
import { createCodegeniToolRegistry } from "@codegeni/tools";
import {
  CodegeniLangGraph,
  EshiAgent,
  LlmClient,
  loadLlmConfigFromEnv,
  TaskRequestSchema,
  type EshiCallbacks,
  type EshiRequest,
  type EshiResult,
  type GraphResult,
  type TaskRequest
} from "@codegeni/langgraph";

export interface BrainOptions {
  workspaceRoot?: string;
}

export type BrainTask = Omit<EshiRequest, "workspaceRoot"> & { workspaceRoot?: string; planHints?: string[] };

export class CodegeniBrain {
  private readonly registry = createCodegeniToolRegistry();
  private readonly graph = new CodegeniLangGraph(this.registry);
  private readonly defaultWorkspace?: string;
  /** When set (CODEGENI_WORKSPACES_ROOT), every workspace must live inside this folder. */
  readonly workspacesRoot?: string;
  readonly llm?: LlmClient;
  readonly eshi?: EshiAgent;

  constructor(options: BrainOptions = {}) {
    this.defaultWorkspace = options.workspaceRoot;
    this.workspacesRoot = process.env.CODEGENI_WORKSPACES_ROOT
      ? path.resolve(process.env.CODEGENI_WORKSPACES_ROOT)
      : undefined;
    const config = loadLlmConfigFromEnv();
    if (config) {
      this.llm = new LlmClient(config);
      this.eshi = new EshiAgent(this.llm, this.registry);
    }
  }

  /** Runs Eshi when an LLM is configured, otherwise the fixed LangGraph pipeline. */
  async handleTask(input: BrainTask, callbacks?: EshiCallbacks): Promise<EshiResult | GraphResult> {
    const workspaceRoot = this.resolveWorkspace(input.workspaceRoot);
    if (this.eshi) {
      return this.eshi.run({ ...input, workspaceRoot }, callbacks);
    }
    const request: TaskRequest = TaskRequestSchema.parse({ goal: input.goal, planHints: input.planHints, workspaceRoot });
    return this.graph.runTask(request);
  }

  /**
   * Without CODEGENI_WORKSPACES_ROOT any absolute path is accepted (local use).
   * With it (server use), a relative name like "my-app" means <root>/my-app and
   * anything resolving outside the root is rejected.
   */
  resolveWorkspace(requested?: string): string {
    const raw = requested ?? this.defaultWorkspace;
    if (!raw) {
      throw new WorkspaceError("workspaceRoot must be provided either in the request or constructor");
    }
    if (!this.workspacesRoot) {
      return path.resolve(raw);
    }
    const resolved = path.resolve(this.workspacesRoot, raw);
    const rel = path.relative(this.workspacesRoot, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new WorkspaceError(
        `Workspace "${raw}" is outside ${this.workspacesRoot}. Use a project folder name such as "my-app".`
      );
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new WorkspaceError(`Workspace "${raw}" does not exist on the server. Available: ${this.listWorkspaces().join(", ") || "(none)"}`);
    }
    return resolved;
  }

  listWorkspaces(): string[] {
    if (!this.workspacesRoot || !fs.existsSync(this.workspacesRoot)) {
      return [];
    }
    return fs
      .readdirSync(this.workspacesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  }

  async llmStatus(): Promise<Record<string, unknown>> {
    if (!this.llm) {
      return { configured: false };
    }
    try {
      const models = await this.llm.listModels();
      return {
        configured: true,
        reachable: true,
        baseUrl: this.llm.config.baseUrl,
        model: this.llm.config.model,
        modelAvailable: models.includes(this.llm.config.model)
      };
    } catch (error) {
      return {
        configured: true,
        reachable: false,
        baseUrl: this.llm.config.baseUrl,
        model: this.llm.config.model,
        error: (error as Error).message
      };
    }
  }
}

export class WorkspaceError extends Error {
  readonly status = 400;
}
