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
  readonly llm?: LlmClient;
  readonly eshi?: EshiAgent;

  constructor(options: BrainOptions = {}) {
    this.defaultWorkspace = options.workspaceRoot;
    const config = loadLlmConfigFromEnv();
    if (config) {
      this.llm = new LlmClient(config);
      this.eshi = new EshiAgent(this.llm, this.registry);
    }
  }

  /** Runs Eshi when an LLM is configured, otherwise the fixed LangGraph pipeline. */
  async handleTask(input: BrainTask, callbacks?: EshiCallbacks): Promise<EshiResult | GraphResult> {
    const workspaceRoot = input.workspaceRoot ?? this.defaultWorkspace;
    if (!workspaceRoot) {
      throw new Error("workspaceRoot must be provided either in the request or constructor");
    }
    if (this.eshi) {
      return this.eshi.run({ ...input, workspaceRoot }, callbacks);
    }
    const request: TaskRequest = TaskRequestSchema.parse({ goal: input.goal, planHints: input.planHints, workspaceRoot });
    return this.graph.runTask(request);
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
