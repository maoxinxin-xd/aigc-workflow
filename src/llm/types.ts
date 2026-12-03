import type {
  LlmAdapter,
  LlmCompleteRequest,
  LlmCompleteResponse,
  LlmInvokeInput,
  LlmInvokeOutput,
} from "@miragari/aigc-router";

/**
 * 透传给 Workflow LLM 客户端的结构化任务元数据：
 * - 标准 / 非标准 LLM 可完全忽略，直接读 `prompt` 或 `system + messages`；
 * - 程序化 / 规则引擎 / 混合实现可直接按 `task.kind`、`workflowId`、`nodeId` 分支，
 *   无需反解析自然语言即可 0 Token 精确接管某个节点或流程阶段。
 */
export type WorkflowLlmTaskMeta =
  | {
      kind: "llm_node";
      workflowId: string;
      nodeId: string;
      nodeTitle: string;
      mode: "text" | "json";
      outputFields?: string[];
    }
  | {
      kind: "fill_slots";
      workflowId: string;
      slotNames: string[];
    }
  | {
      kind: "plan_workflow";
      isEdit: boolean;
      attempt: number;
    };

export interface WorkflowLlmRequest extends LlmCompleteRequest {
  /** 可选结构化任务上下文，便于程序化实现或精细路由 */
  task?: WorkflowLlmTaskMeta;
}

export interface WorkflowLlmInvokeInput extends LlmInvokeInput {
  /** 可选结构化任务上下文，便于程序化实现或精细路由 */
  task?: WorkflowLlmTaskMeta;
}

export interface WorkflowVisionImage {
  url: string;
  label?: string;
}

export interface WorkflowVisionInput {
  system: string;
  prompt: string;
  images: WorkflowVisionImage[];
  jsonMode?: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** 可选结构化任务上下文 */
  task?: WorkflowLlmTaskMeta;
}

/**
 * 传给 BaseWorkflowLlmClient.invokeWithImages() 的标准化入参：
 * - 标准多模态模型可读取 system + userPrompt + images
 * - 非标准/程序化实现可直接读取已拼装好的完整单字符串 prompt + images + task
 */
export interface WorkflowVisionInvokeInput extends WorkflowVisionInput {
  /** 仅用户侧正文（不含 system） */
  userPrompt: string;
  /** 已把 system 与正文合并好的完整自然语言 prompt */
  prompt: string;
}

export type WorkflowLlmOutput = LlmInvokeOutput;

/**
 * Workflow 引擎使用的统一 LLM 适配器接口：
 * - 完全向后兼容 `@miragari/aigc-router` 的任意 `LlmAdapter` / `BaseLlmClient`；
 * - 可选支持 `completeWithImages()` 多模态看图与 `task` 上下文元数据。
 */
export interface WorkflowLlmAdapter extends LlmAdapter {
  /** 是否支持多模态看图；省略时只要实现了 completeWithImages 即视为支持 */
  readonly supportsVision?: boolean;
  complete(req: WorkflowLlmRequest): Promise<LlmCompleteResponse>;
  completeWithImages?(req: WorkflowVisionInput): Promise<LlmCompleteResponse>;
}
