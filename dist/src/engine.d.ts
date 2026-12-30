import { Executor, type CapabilityDef, type ListFilter, type PollOnceOptions, type SweepDueTasksOptions, type SweepDueTasksResult, type Task, type TaskScope } from "@miragari/async-exec/core";
import type { FillSlotsResult, WorkflowCatalog } from "./ai-contract.js";
import type { ArtifactExtractorRegistry } from "./artifact.js";
import { type WorkflowCapabilityOptions } from "./driver.js";
import type { PlanWorkflowOptions, PlanWorkflowResult } from "./planner.js";
import { INTERNAL_DAG_RUNNER, type WorkflowDagRunner } from "./runner.js";
import type { AdvanceRunOptions, AdvanceRunResult, StartRunOptions, StartRunResult, SweepDueRunsOptions, SweepDueRunsResult } from "./stateless.js";
import type { SlotInputValue, WorkflowAsset, WorkflowEngineOptions, WorkflowEvent, WorkflowLlmAdapter, WorkflowRunListFilter, WorkflowRunSnapshot, WorkflowSpec } from "./types.js";
export type WorkflowEventListener = (event: WorkflowEvent, meta: {
    taskId: string;
    runId: string;
    workflowId: string;
}) => void;
export interface WorkflowEventSubscribeOptions {
    /** 是否先按序回放此前已经缓冲的事件，避免 submit 与订阅之间的竞态丢帧（默认 true） */
    replay?: boolean;
}
export interface SubmitWorkflowOptions {
    slots?: Record<string, SlotInputValue | undefined>;
    /** 增量续跑的历史 runId（即外层 task.remoteId）或历史快照 */
    resumeFrom?: string | WorkflowRunSnapshot;
    /** 仅运行指定节点及其未缓存的上游祖先（单步调试） */
    onlyNodeId?: string;
    /** 显式确认可重跑之前处于 unknown / submissionUncertain 状态的节点 ID */
    acknowledgeUnknownNodeIds?: string[];
    /** 覆盖单条工作流内部最大并行节点数 */
    maxConcurrency?: number;
    /** 透传给外层与内层 async-exec 的非敏感租户/渠道作用域（持久化于运行快照，严禁跨租户复用缓存） */
    executionScope?: TaskScope;
    /** 本次运行允许内层 router 路由的能力 ID 白名单 */
    enabledCapabilityIds?: string[];
    /** 可选单次运行覆盖的 LLM（支持 BYOK LLM） */
    llm?: WorkflowLlmAdapter;
    /** 透传给 async-exec 的客户端幂等请求 ID */
    clientRequestId?: string;
    /** 可选实时事件监听器（自动绑定至本次 taskId，终态自动解绑） */
    onEvent?: (event: WorkflowEvent) => void;
}
export interface SubmitWorkflowResult {
    taskId: string;
    runId: string;
    address: string;
    task: Task;
    snapshot?: WorkflowRunSnapshot;
}
export interface SubmitByIntentOptions {
    intent: string;
    assets?: WorkflowAsset[];
    existingSlots?: Record<string, SlotInputValue | undefined>;
    resumeFrom?: string | WorkflowRunSnapshot;
    onlyNodeId?: string;
    acknowledgeUnknownNodeIds?: string[];
    maxConcurrency?: number;
    executionScope?: TaskScope;
    enabledCapabilityIds?: string[];
    llm?: WorkflowLlmAdapter;
    clientRequestId?: string;
    /** 用于中断前置 AI 填槽（提交到 async-exec 后请通过 cancelTask(taskId) 中止） */
    signal?: AbortSignal;
    onEvent?: (event: WorkflowEvent) => void;
}
export type SubmitByIntentResult = {
    status: "submitted";
    taskId: string;
    runId: string;
    address: string;
    task: Task;
    fillSummary: string;
    slots: Record<string, SlotInputValue>;
} | {
    status: "need_input";
    fillResult: Extract<FillSlotsResult, {
        status: "need_input";
    }>;
} | {
    status: "failed";
    message: string;
    issues?: string[];
};
export interface WaitWorkflowTaskOptions {
    /** 最长等待毫秒数；超时不抛错，返回当前最新任务与快照 */
    timeoutMs?: number;
    /** 若 signal 触发中止，自动调用 cancelTask(taskId) 优雅中止工作流 */
    signal?: AbortSignal;
}
export interface WorkflowTaskView {
    task: Task;
    snapshot?: WorkflowRunSnapshot;
}
export interface AigcWorkflowEngine {
    /** 内置独立的 @miragari/async-exec 外层控制面 Executor（已挂载 x-workflow Driver 与所有已注册工作流） */
    readonly executor: Executor;
    readonly catalog: WorkflowCatalog;
    readonly extractors: ArtifactExtractorRegistry;
    /** @internal */
    readonly [INTERNAL_DAG_RUNNER]: WorkflowDagRunner;
    /** 启动外层 async-exec Executor（含崩溃恢复）；所有 submit/wait/cancel 方法也会自动幂等启动 */
    start(): Promise<void>;
    /** 停止外层 async-exec Executor，清理定时器与在途句柄 */
    stop(): void;
    /** 将固化工作流同步注册进 catalog 与外层 async-exec Executor（自动生成 #run / #resume 双场景） */
    registerWorkflow(spec: WorkflowSpec, opts?: WorkflowCapabilityOptions): CapabilityDef;
    /** 动态规划或对话改流（纯规划，0 生图费） */
    plan(opts: Omit<PlanWorkflowOptions, "llm" | "capabilityCatalog"> & Partial<Pick<PlanWorkflowOptions, "llm" | "capabilityCatalog">>): Promise<PlanWorkflowResult>;
    /** 自然语言自动填槽（缺必填项返回 need_input，0 生图费） */
    fillSlots(specOrId: WorkflowSpec | string, opts: {
        intent: string;
        assets?: WorkflowAsset[];
        existingSlots?: Record<string, SlotInputValue | undefined>;
        llm?: WorkflowLlmAdapter;
        signal?: AbortSignal;
        onEvent?: (e: WorkflowEvent) => void;
    }): Promise<FillSlotsResult>;
    /** 通过 async-exec 提交工作流执行（立即返回 taskId / runId / address，自动路由 #run 与 #resume） */
    submit(specOrId: WorkflowSpec | string, opts?: SubmitWorkflowOptions): Promise<SubmitWorkflowResult>;
    /** 无状态立即提交：通过外层 async-exec.submitNow() 同步完成首次非阻塞推进并返回 task 与最新快照 */
    submitNow(specOrId: WorkflowSpec | string, opts?: SubmitWorkflowOptions): Promise<SubmitWorkflowResult>;
    /** 无状态按需懒轮询：推进外层 async-exec 任务一步并返回最新 task 与快照 */
    pollOnce(taskId: string, opts?: PollOnceOptions): Promise<WorkflowTaskView | undefined>;
    /** 无状态批量扫盘：透传外层 async-exec.sweepDueTasks() 供定时 Cron 触发 */
    sweepDueTasks(opts?: SweepDueTasksOptions): Promise<SweepDueTasksResult>;
    /** 无状态直推原语：在 WorkflowRunStore 中创建运行快照并执行首次非阻塞推进 */
    startRun(specOrId: WorkflowSpec | string, opts?: StartRunOptions): Promise<StartRunResult>;
    /** 无状态单步推进：CAS 抢占短租约 → 轮询在途 generate → 推进就绪节点 → 释放租约返回 */
    advanceRun(runId: string, opts?: AdvanceRunOptions): Promise<AdvanceRunResult>;
    /** 无状态批量扫盘推进：拉取 WorkflowRunStore 中到期 running 快照逐条调用 advanceRun */
    sweepDueRuns(opts?: SweepDueRunsOptions): Promise<SweepDueRunsResult>;
    /** 无状态取消运行：级联取消在途内层任务并通过 CAS 置为 paused */
    cancelRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
    /** 自然语言填槽后通过 async-exec 提交工作流执行（缺参返 need_input，0 提交、0 生图费） */
    submitByIntent(specOrId: WorkflowSpec | string, opts: SubmitByIntentOptions): Promise<SubmitByIntentResult>;
    /** 查询外层 async-exec 任务及其对应的节点级 DAG 快照 */
    getTask(taskId: string): Promise<WorkflowTaskView | undefined>;
    /** 列出外层 async-exec 任务 */
    listTasks(filter?: ListFilter): Promise<{
        items: Task[];
        nextCursor?: string;
    }>;
    /** 等待外层 async-exec 任务到达终态或超时（支持 signal 联动 cancelTask） */
    waitTask(taskId: string, opts?: WaitWorkflowTaskOptions): Promise<WorkflowTaskView | undefined>;
    /** 通过 async-exec 优雅中止在途工作流任务 */
    cancelTask(taskId: string): Promise<Task | undefined>;
    /** 订阅指定 taskId 或 runId 的旁路实时双层事件流（默认回放已缓冲事件，不丢帧） */
    subscribe(taskOrRunId: string, listener: WorkflowEventListener, opts?: WorkflowEventSubscribeOptions): () => void;
    /** 查询 WorkflowRunStore 中的节点级运行快照 */
    getRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
    /** 列出 WorkflowRunStore 中的历史运行快照（支持按 executionScope 过滤） */
    listRuns(workflowId?: string, filter?: WorkflowRunListFilter): Promise<WorkflowRunSnapshot[]>;
}
/**
 * 创建统一收口于 `@miragari/async-exec` 的 AI-First AIGC 工作流引擎：
 * - 所有工作流执行均通过内置独立的外层 `Executor` + `x-workflow` Driver 完成；
 * - 自动隔离外层任务控制面与内层 `router` 所用原子执行器，避免嵌套并发槽死锁；
 * - 内置事件缓冲总线，支持 `submit` 后任意时刻 `subscribe(taskId)` 无损回放双层事件流。
 */
export declare function createWorkflowEngine(engineOpts: WorkflowEngineOptions): AigcWorkflowEngine;
