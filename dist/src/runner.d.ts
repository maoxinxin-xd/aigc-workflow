import type { TaskScope } from "@miragari/async-exec/core";
import { WorkflowCatalog, type FillSlotsResult } from "./ai-contract.js";
import { ArtifactExtractorRegistry } from "./artifact.js";
import { type PlanWorkflowOptions, type PlanWorkflowResult } from "./planner.js";
import { type AdvanceRunOptions, type AdvanceRunResult, type StartRunOptions, type StartRunResult, type SweepDueRunsOptions, type SweepDueRunsResult } from "./stateless.js";
import type { MissingSlotPrompt, SlotInputValue, WorkflowAsset, WorkflowEngineOptions, WorkflowEvent, WorkflowLlmAdapter, WorkflowRunListFilter, WorkflowRunSnapshot, WorkflowSpec } from "./types.js";
/** 内部符号：供 x-workflow Driver 从 AigcWorkflowEngine 提取底层 DAG 内核，避免对外暴露绕过 async-exec 的裸跑入口 */
export declare const INTERNAL_DAG_RUNNER: unique symbol;
export interface DagRunOptions {
    slots?: Record<string, SlotInputValue | undefined>;
    /** 可选指定本次运行的 runId（默认自动生成 UUID） */
    runId?: string;
    /** 从历史快照或历史 runId 增量恢复（签名相同的已成功节点直接跳过） */
    resumeFrom?: string | WorkflowRunSnapshot;
    /** 仅运行指定节点（及其未缓存的上游祖先），非常适合单步调试 */
    onlyNodeId?: string;
    /** 显式确认可重跑之前处于 unknown / submissionUncertain 状态的节点 ID（默认严格拒绝防双扣） */
    acknowledgeUnknownNodeIds?: string[];
    /** 最大并行节点数（默认沿用引擎配置） */
    maxConcurrency?: number;
    /** 本次运行的非敏感租户/渠道作用域（持久化进快照并透传给所有 generate 节点；严禁跨租户复用缓存） */
    executionScope?: TaskScope;
    /** 本次运行允许路由的能力白名单（透传给内层 aigc-router） */
    enabledCapabilityIds?: string[];
    /** 可选单次运行覆盖的 LLM（同时作用于 llm 节点和 generate 节点路由，支持 BYOK LLM） */
    llm?: WorkflowLlmAdapter;
    signal?: AbortSignal;
    onEvent?: (event: WorkflowEvent) => void;
}
export type DagRunResult = {
    status: "succeeded" | "failed" | "unknown" | "paused";
    snapshot: WorkflowRunSnapshot;
} | {
    status: "need_input";
    missing: MissingSlotPrompt[];
    errors: string[];
};
/**
 * 将快照里某个已成功运行的 generate 节点固化为确定性 pinned 节点（0 LLM 成本重跑）。
 * 仅复制 spec 返回新对象，不修改原 spec。
 */
export declare function pinNodeFromSnapshot(spec: WorkflowSpec, snapshot: WorkflowRunSnapshot, nodeId: string): WorkflowSpec;
/**
 * 内部 DAG 调度执行器，仅由 `x-workflow` Driver 与 `createWorkflowEngine` 驱动。
 * 所有对外工作流执行均统一收口至 `@miragari/async-exec`。
 */
export interface WorkflowDagRunner {
    readonly catalog: WorkflowCatalog;
    readonly extractors: ArtifactExtractorRegistry;
    resolveSpec(specOrId: WorkflowSpec | string): WorkflowSpec;
    resolveSpecAsync(specOrId: WorkflowSpec | string, ctx?: {
        executionScope?: TaskScope;
    }): Promise<WorkflowSpec>;
    plan(opts: Omit<PlanWorkflowOptions, "llm" | "capabilityCatalog"> & Partial<Pick<PlanWorkflowOptions, "llm" | "capabilityCatalog">>): Promise<PlanWorkflowResult>;
    fillSlots(specOrId: WorkflowSpec | string, opts: {
        intent: string;
        assets?: WorkflowAsset[];
        existingSlots?: Record<string, SlotInputValue | undefined>;
        llm?: WorkflowLlmAdapter;
        signal?: AbortSignal;
        onEvent?: (e: WorkflowEvent) => void;
    }): Promise<FillSlotsResult>;
    runDag(specOrId: WorkflowSpec | string, opts?: DagRunOptions): Promise<DagRunResult>;
    startRun(specOrId: WorkflowSpec | string, opts?: StartRunOptions): Promise<StartRunResult>;
    advanceRun(runId: string, opts?: AdvanceRunOptions): Promise<AdvanceRunResult>;
    sweepDueRuns(opts?: SweepDueRunsOptions): Promise<SweepDueRunsResult>;
    cancelRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
    getRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
    listRuns(workflowId?: string, filter?: WorkflowRunListFilter): Promise<WorkflowRunSnapshot[]>;
}
export declare function createWorkflowDagRunner(engineOpts: WorkflowEngineOptions): WorkflowDagRunner;
