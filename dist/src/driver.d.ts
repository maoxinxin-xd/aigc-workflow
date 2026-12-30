import { type CapabilityDef, type CapabilityStatus, type Driver, type DriverContext, type PollTiming } from "@miragari/async-exec/core";
import { type WorkflowCatalog } from "./ai-contract.js";
import { INTERNAL_DAG_RUNNER, type WorkflowDagRunner } from "./runner.js";
import type { WorkflowEngineMode, WorkflowEvent, WorkflowLlmAdapter, WorkflowRunSnapshot, WorkflowRunStatus, WorkflowSpec } from "./types.js";
/** `async-exec` 中注册的第三方工作流执行驱动名 */
export declare const WORKFLOW_DRIVER_NAME: "x-workflow";
export interface WorkflowDriverSubmitExecution {
    /** 已注册到 engine.catalog 的固化工作流 ID（与 spec 二选一） */
    workflowId?: string;
    /** 动态传入的 WorkflowSpec 或模板字符串 "{{input.spec}}"（与 workflowId 二选一） */
    spec?: unknown;
    /** 业务插槽参数映射（对象或模板字符串） */
    slots?: unknown;
    /** 增量续跑的历史 runId（通常仅在 #resume 场景下通过 "{{input.resumeFrom?}}" 传入） */
    resumeFrom?: string;
    /** 单步调试目标节点 ID */
    onlyNodeId?: string;
    /** 人工核实后放行的 unknown 节点 ID 列表 */
    acknowledgeUnknownNodeIds?: unknown;
    /** 单条工作流内部最大并发节点数（数值或模板字符串） */
    maxConcurrency?: number | string;
    /** 本次运行允许路由的能力白名单（字符串数组或模板字符串） */
    enabledCapabilityIds?: unknown;
    /** @internal 单次运行临时 LLM 覆写引用 ID（由 createWorkflowEngine 内部注入，避免非序列化函数落库） */
    llmOverrideId?: string;
}
export interface WorkflowDriverPollExecution {
    /** 固定模板 "{{remoteId}}" */
    runId: string;
    intervalMs?: number;
    backoff?: number;
    maxIntervalMs?: number;
}
export interface WorkflowDriverCancelExecution {
    /** 固定模板 "{{remoteId}}" */
    runId: string;
}
export interface WorkflowDriverExecution {
    driver: typeof WORKFLOW_DRIVER_NAME;
    submit: WorkflowDriverSubmitExecution;
    poll: WorkflowDriverPollExecution;
    cancel?: WorkflowDriverCancelExecution;
    [key: string]: unknown;
}
export interface WorkflowPollBody {
    runId: string;
    workflowId: string;
    status: WorkflowRunStatus;
    progress: number;
    outputs: WorkflowRunSnapshot["outputs"];
    error?: WorkflowRunSnapshot["error"];
    unknownNodeIds: string[];
}
export interface WorkflowDriverEngineRef {
    readonly catalog: WorkflowCatalog;
    getRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
    readonly [INTERNAL_DAG_RUNNER]: WorkflowDagRunner;
}
export interface WorkflowDriverOptions {
    /**
     * 底层工作流编排引擎（由 createWorkflowEngine 创建）。
     * 重要：若手动挂载到自定义外层 Executor，该外层 Executor 必须与 router 所用的内层 Executor 隔离，避免共享全局并发槽导致嵌套死锁。
     */
    engine?: WorkflowDriverEngineRef;
    /** @internal 内部 DAG 执行器（供 createWorkflowEngine 内置外层 Executor 使用） */
    dagRunner?: WorkflowDagRunner;
    /** 可选自定义工作流解析器（默认从 engine.catalog.get(workflowId) 读取） */
    resolveWorkflow?: (workflowId: string) => WorkflowSpec | undefined | Promise<WorkflowSpec | undefined>;
    /** 可选自定义 runId 生成器（默认 `wf_${ctx.taskId}`，保持与外层 taskId 1:1 可追踪） */
    makeRunId?: (ctx: DriverContext) => string;
    /** 旁路实时事件监听，便于 SSE / WebSocket 按 runId 推送逐节点进度与 RouterEvent */
    onEvent?: (runId: string, event: WorkflowEvent, ctx: {
        taskId: string;
        workflowId: string;
    }) => void;
    /**
     * 驱动执行模式（默认 `"worker"`）：
     * - `"worker"`：在进程内后台跑完整 DAG 并维护内存 `activeRuns`；
     * - `"stateless"`：零内存状态，`submit()` 仅初始化快照并推进一步，`poll()` 每次调用 `advanceRun()` 单步推进，`cancel()` 直接通过 `cancelRun()` 级联中止。
     */
    mode?: WorkflowEngineMode;
    /**
     * 当持久化存储中快照仍为 running，但当前进程内存里无活跃句柄时（仅 `mode === "worker"` 生效）：
     * - true（默认）：立即上报 status="unknown"（错误码 WORKFLOW_ORPHANED），触发防双扣人工核对，不傻等到 deadlineMs；
     * - false：视为外部/多进程 worker 正在执行，继续正常轮询。
     */
    treatOrphanRunningAsUnknown?: boolean;
    /** @internal 供 createWorkflowEngine 消费单次运行的 LLM 覆写对象 */
    consumeLlmOverride?: (id: string) => WorkflowLlmAdapter | undefined;
}
export interface WorkflowCapabilityOptions {
    /** 生成的 Capability ID，默认 `wf.${sanitizeId(spec.meta.id)}` */
    capabilityId?: string;
    /** 能力生命周期状态（默认 "experimental"） */
    status?: CapabilityStatus;
    /** 是否包含 #resume 场景（默认 true） */
    includeResumeScenario?: boolean;
    /** 是否在 `x-workflow-spec` 扩展字段中附带完整明文 WorkflowSpec 以便分享/二创（默认 true） */
    includeSpec?: boolean;
    /** 轮询节奏覆盖 */
    poll?: Partial<PollTiming>;
    /** 并发与超时策略覆盖（注意：idempotent 固定为 false、maxSubmitAttempts 固定为 1 以防多步重复扣费） */
    policy?: {
        deadlineMs?: number;
        concurrency?: number;
        submitTimeoutMs?: number;
        pollTimeoutMs?: number;
        cancelTimeoutMs?: number;
    };
}
export interface ExecuteWorkflowCapabilityOptions {
    /** 能力 ID，默认 "wf.execute" */
    capabilityId?: string;
    version?: string;
    status?: CapabilityStatus;
    includeResumeScenario?: boolean;
    poll?: Partial<PollTiming>;
    policy?: WorkflowCapabilityOptions["policy"];
}
/** 将 workflowId 规范化为默认 Capability ID（如 `brand.poster` → `wf.brand.poster`） */
export declare function defaultWorkflowCapabilityId(workflowId: string): string;
/**
 * 将运行快照归一化为 `async-exec` poll 可提取的扁平响应体。
 */
export declare function formatWorkflowPollBody(snapshot: WorkflowRunSnapshot): WorkflowPollBody;
/**
 * 将任意固化 `WorkflowSpec` 即时编译为可注册进 `@miragari/async-exec` 的 `CapabilityDef`：
 * - 所有 `x-workflow` 调度/轮询/防双扣样板由本函数统一生成，工作流分享包本身保持零 `async-exec` 冗余；
 * - 通过原生 `scenarios` 严格隔离业务调用（`#run`，仅暴露业务槽位）与恢复调用（`#resume`，开放 `resumeFrom`/`onlyNodeId`/`acknowledgeUnknownNodeIds`）；
 * - 富 UI 元数据与明文 Spec 挂在 `x-workflow-ui` / `x-workflow-meta` / `x-workflow-spec` 扩展字段中，经 `executor.describe()` 无损透传。
 */
export declare function workflowToCapability(spec: WorkflowSpec, opts?: WorkflowCapabilityOptions): CapabilityDef;
/**
 * 生成一个通用的动态工作流执行元能力（默认 `wf.execute`，含 `#run` / `#resume` 双场景），
 * 用于直接提交由 Planner 动态规划或外部传入的任意 `WorkflowSpec` JSON。
 */
export declare function createExecuteWorkflowCapability(opts?: ExecuteWorkflowCapabilityOptions): CapabilityDef;
/**
 * 便捷语法糖：将固化 `WorkflowSpec` 同步注册进 `engine.catalog` 与外层 `async-exec` Executor。
 */
export declare function registerWorkflowCapability(executor: {
    register(def: CapabilityDef): unknown;
}, engine: {
    readonly catalog: WorkflowCatalog;
}, spec: WorkflowSpec, opts?: WorkflowCapabilityOptions): CapabilityDef;
/**
 * 创建面向 `@miragari/async-exec` 的 `x-workflow` Driver：
 * - `submit()`：前置校验 Spec 与槽位，非阻塞启动 DAG 并立刻返回 `runId` 作为 `remoteId`；
 * - `poll()`：按 `remoteId` 查询 `WorkflowRunStore` 快照并计算 `0..1` 进度与终态产物；
 * - `cancel()`：通过 `AbortController` 优雅中止在途工作流。
 */
export declare function createWorkflowDriver(opts: WorkflowDriverOptions): Driver;
