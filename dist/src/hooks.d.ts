import type { AfterNodeContext, RunFinishedContext, WorkflowHooks } from "./types.js";
/** 将多个 WorkflowHooks 按顺序组合成一条管道；beforeNode 合并 scopePatch/llm，遇 abort 或 skipWithOutput 立即短路。 */
export declare function composeWorkflowHooks(...list: Array<WorkflowHooks | undefined>): WorkflowHooks;
export declare function normalizeWorkflowHooks(hooks: WorkflowHooks | WorkflowHooks[] | undefined): WorkflowHooks;
export declare function safeAfterNode(hooks: WorkflowHooks, ctx: AfterNodeContext): Promise<void>;
export declare function safeRunFinished(hooks: WorkflowHooks, ctx: RunFinishedContext): Promise<void>;
