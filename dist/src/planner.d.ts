import { CapabilityCatalog } from "@miragari/aigc-router";
import type { PlanAttemptTrace, SlotInputValue, WorkflowAsset, WorkflowEvent, WorkflowLlmAdapter, WorkflowSpec } from "./types.js";
export interface PlanWorkflowOptions {
    /** 用户的一句话多步需求（或对已有工作流的修改指令） */
    intent: string;
    /** 用于规划的 LLM */
    llm: WorkflowLlmAdapter;
    /** 可选能力目录（告知 Planner 系统支持哪些模态/生成能力） */
    capabilityCatalog?: CapabilityCatalog;
    /** 用户当前随对话附带的素材（Planner 会自动为它们声明对应 start slots 并预填 initialSlots） */
    assets?: WorkflowAsset[];
    /** 可选已有工作流：传入即进入「对话改流」模式 */
    existingSpec?: WorkflowSpec;
    /** 额外偏好提示（如“优先并行出图”、“步骤尽量不超过 4 步”） */
    plannerHints?: string;
    /** 静态校验不通过时的最大自修复轮数（默认 2） */
    maxRepairAttempts?: number;
    signal?: AbortSignal;
    onEvent?: (event: WorkflowEvent) => void;
}
export type PlanWorkflowResult = {
    status: "ready";
    spec: WorkflowSpec;
    /** 若用户在规划时就附带了素材，这里自动映射出初始 slots 便于直接运行 */
    initialSlots: Record<string, SlotInputValue>;
    summary: string;
    attempts: PlanAttemptTrace[];
} | {
    status: "failed";
    message: string;
    issues: string[];
    attempts: PlanAttemptTrace[];
};
/**
 * 动态流水线规划器：
 * - 一句话生成标准 WorkflowSpec JSON；
 * - 传入 existingSpec 可进行多轮对话改流；
 * - 内置静态图强校验 + 自动回喂自修闭环，确保输出 100% 合法可执行。
 */
export declare function planWorkflow(opts: PlanWorkflowOptions): Promise<PlanWorkflowResult>;
