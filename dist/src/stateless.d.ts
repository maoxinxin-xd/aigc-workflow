import type { RouterRequest } from "@miragari/aigc-router";
import type { TaskScope } from "@miragari/async-exec/core";
import type { WorkflowCatalog } from "./ai-contract.js";
import type { ArtifactExtractorRegistry } from "./artifact.js";
import { type RuntimeRefContext } from "./refs.js";
import type { AssetStore, GenerateNode, LlmNode, MissingSlotPrompt, NodeOutput, NodeRunState, SlotInputValue, WorkflowEngineOptions, WorkflowEvent, WorkflowHooks, WorkflowLlmAdapter, WorkflowOutputValue, WorkflowRunSnapshot, WorkflowRunStore, WorkflowSpec } from "./types.js";
export interface StartRunOptions {
    slots?: Record<string, SlotInputValue | undefined>;
    /** 可选指定运行 ID（默认生成 UUID） */
    runId?: string;
    /** 从历史快照或历史 runId 增量恢复 */
    resumeFrom?: string | WorkflowRunSnapshot;
    /** 仅运行指定节点及其未缓存上游祖先 */
    onlyNodeId?: string;
    /** 显式确认可重跑之前处于 unknown / submissionUncertain 状态的节点 ID */
    acknowledgeUnknownNodeIds?: string[];
    /** 覆盖最大并发节点数 */
    maxConcurrency?: number;
    /** 运行级非敏感租户/渠道作用域 */
    executionScope?: TaskScope;
    /** 允许内层 router 路由的能力白名单 */
    enabledCapabilityIds?: string[];
    /** 可选单次运行覆盖的 LLM（支持 BYOK LLM） */
    llm?: WorkflowLlmAdapter;
    /** 覆盖本次推进租约时长（毫秒） */
    leaseMs?: number;
    /** 首次推进最多连续执行的就绪节点数（默认 8） */
    maxStepsPerAdvance?: number;
    /** 是否在创建初始快照后立即执行一次非阻塞推进（默认 true） */
    advanceImmediately?: boolean;
    signal?: AbortSignal;
    onEvent?: (event: WorkflowEvent) => void;
}
export type StartRunResult = {
    status: "started";
    snapshot: WorkflowRunSnapshot;
    advanced: boolean;
    completedNodes: string[];
    dispatchedNodes: string[];
} | {
    status: "need_input";
    missing: MissingSlotPrompt[];
    errors: string[];
};
export interface AdvanceRunOptions {
    /** 强制忽略未到期租约并强制轮询内层任务（常用于测试或人工接管） */
    force?: boolean;
    /** 覆盖单次推进租约时长（毫秒） */
    leaseMs?: number;
    /** 单次 advanceRun 最多连续推进的就绪节点数（含 llm / 同步 generate，默认 8） */
    maxStepsPerAdvance?: number;
    /** 可选本次推进使用的 LLM（支持 BYOK LLM） */
    llm?: WorkflowLlmAdapter;
    signal?: AbortSignal;
    onEvent?: (event: WorkflowEvent) => void;
}
export interface AdvanceRunResult {
    snapshot: WorkflowRunSnapshot | undefined;
    /** 本次调用是否实际抢到租约并推进了状态 */
    advanced: boolean;
    /** 是否因其他无状态实例正持有租约或发生 CAS 冲突而安全跳过 */
    skippedBecauseLeased?: boolean;
    /** 本次调用内到达 succeeded 的节点 ID */
    completedNodes: string[];
    /** 本次调用内新派发的异步 generate 节点 ID */
    dispatchedNodes: string[];
}
export interface SweepDueRunsOptions {
    /** 单次扫盘最多拉取的到期运行数（默认 50） */
    limit?: number;
    /** 当前时间戳（毫秒，默认 Date.now()，便于测试） */
    now?: number;
    leaseMs?: number;
    maxStepsPerAdvance?: number;
    llm?: WorkflowLlmAdapter;
    signal?: AbortSignal;
    onEvent?: (runId: string, event: WorkflowEvent) => void;
}
export interface SweepDueRunsResult {
    scanned: number;
    advanced: number;
    completed: number;
    failed: number;
    unknown: number;
    skipped: number;
    errors: Array<{
        runId: string;
        message: string;
    }>;
}
export type PreparedGenerateAction = {
    kind: "pinned";
    address: string;
    input: Record<string, unknown>;
} | {
    kind: "dynamic";
    request: Omit<RouterRequest, "signal" | "onEvent" | "executionScope" | "clientRequestId" | "enabledCapabilityIds" | "llm">;
    pinFallback?: NodeRunState["pinFallback"];
} | {
    kind: "error";
    address?: string;
    error: NonNullable<NodeRunState["error"]>;
};
/**
 * 为 worker 与 stateless 两种模式共用的 generate 节点准备逻辑：
 * 处理 pinned 模板解析、跨环境缺失降级策略（strictPin / node_pin_fallback）、资产绑定收集与动态路由请求构造。
 */
export declare function prepareGenerateAction(args: {
    node: GenerateNode;
    ctx: RuntimeRefContext;
    strictPin: boolean;
    enabledCapabilityIds?: string[];
    checkCatalogAvailability: (address: string, enabledCapabilityIds?: string[]) => boolean | undefined;
    onEvent?: (event: WorkflowEvent) => void;
}): PreparedGenerateAction;
export declare function computeWorkflowOutputs(spec: WorkflowSpec, ctx: RuntimeRefContext): Record<string, WorkflowOutputValue>;
export interface StatelessControllerDeps {
    engineOpts: WorkflowEngineOptions;
    catalog: WorkflowCatalog;
    runStore: WorkflowRunStore;
    assetStore: AssetStore;
    extractors: ArtifactExtractorRegistry;
    hooks: WorkflowHooks;
    defaultMaxConcurrency: number;
    resolveSpecAsync: (specOrId: WorkflowSpec | string, ctx?: {
        executionScope?: TaskScope;
    }) => Promise<WorkflowSpec>;
    executeLlmNode: (node: LlmNode, ctx: RuntimeRefContext, signal: AbortSignal, llmOverride?: WorkflowLlmAdapter) => Promise<{
        output: NodeOutput;
        usage?: NodeRunState["llmUsage"];
    }>;
    checkCatalogAvailability: (address: string, enabledCapabilityIds?: string[]) => boolean | undefined;
}
export interface StatelessWorkflowController {
    startRun(specOrId: WorkflowSpec | string, opts?: StartRunOptions): Promise<StartRunResult>;
    advanceRun(runId: string, opts?: AdvanceRunOptions): Promise<AdvanceRunResult>;
    sweepDueRuns(opts?: SweepDueRunsOptions): Promise<SweepDueRunsResult>;
    cancelRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
}
export declare function createStatelessController(deps: StatelessControllerDeps): StatelessWorkflowController;
