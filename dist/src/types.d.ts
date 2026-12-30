import type { AigcRouter, LlmUsage, RouterEvent, RouterTrace } from "@miragari/aigc-router";
import type { PollTiming, Store, TaskScope } from "@miragari/async-exec/core";
import type { WorkflowLlmAdapter } from "./llm/types.js";
export type { WorkflowLlmAdapter, WorkflowLlmInvokeInput, WorkflowLlmOutput, WorkflowLlmRequest, WorkflowLlmTaskMeta, WorkflowVisionImage, WorkflowVisionInput, WorkflowVisionInvokeInput, } from "./llm/types.js";
export type WorkflowMediaKind = "image" | "video" | "audio" | "model3d";
export type SlotScalarValue = string | number | boolean;
export type SlotKind = "text" | "choice" | "number" | "boolean" | WorkflowMediaKind;
export type ConstantKind = "text" | WorkflowMediaKind;
export type OutputKind = "text" | WorkflowMediaKind;
export interface WorkflowAsset {
    kind: WorkflowMediaKind;
    /** 公网 URL、Data URL 或由 AssetStore 托管的 URI */
    url: string;
    /** 语义标签（例如图层名称、上游节点说明），供下游 AI-First 选图使用 */
    label?: string;
    width?: number;
    height?: number;
    durationSec?: number;
    mimeType?: string;
    meta?: Record<string, unknown>;
}
export interface SlotOption {
    value: SlotScalarValue;
    label: string;
    description?: string;
}
export interface SlotPreset {
    id: string;
    label: string;
    description?: string;
    asset: WorkflowAsset;
}
export interface SlotConstraints {
    minLength?: number;
    maxLength?: number;
    maxItems?: number;
    pattern?: string;
    min?: number;
    max?: number;
    integer?: boolean;
}
export interface WorkflowSlot {
    name: string;
    label?: string;
    description?: string;
    kind: SlotKind;
    required?: boolean;
    /**
     * 默认值：
     * - text / choice：默认字符串（choice 也可为 number / boolean）
     * - number / boolean：默认数值或布尔值
     * - 媒体槽位：可填 `"preset:<presetId>"` 指向预设素材，或直接填 URL
     */
    default?: SlotScalarValue;
    /** 受限选项（适用于 choice 或带建议值的 text） */
    options?: SlotOption[];
    /** choice 槽位是否允许填写枚举外的自定义值（默认 false） */
    allowCustom?: boolean;
    /** 媒体槽位的预设素材库（如品牌 IP 角色立绘） */
    presets?: SlotPreset[];
    /** 媒体槽位是否允许用户/调用方自行上传，false 表示严格仅限 presets（默认 true） */
    allowUpload?: boolean;
    /** 是否允许传入多个媒体资产（默认 false） */
    multiple?: boolean;
    constraints?: SlotConstraints;
}
export interface WorkflowConstant {
    name: string;
    kind: ConstantKind;
    value?: string;
    asset?: WorkflowAsset;
    description?: string;
}
export interface WorkflowExample {
    intent: string;
    slots: Record<string, unknown>;
}
export interface WorkflowMeta {
    id: string;
    name: string;
    version?: string;
    summary: string;
    whenToUse?: string[];
    whenNotToUse?: string[];
    tags?: string[];
    author?: string;
    examples?: WorkflowExample[];
}
export interface WorkflowOutputDef {
    name: string;
    kind: OutputKind;
    /** 指向任意有效祖先产出的引用，如 `{{gen_hero.outputs.0}}` 或 `{{director.fields.title}}` */
    source: string;
    description?: string;
}
export interface StartNode {
    id: string;
    type: "start";
    title?: string;
}
export interface LlmOutputFieldDef {
    name: string;
    description?: string;
}
export interface LlmNode {
    id: string;
    type: "llm";
    title: string;
    system?: string;
    /** 支持 `{{start.slots.x}}`、`{{node.text}}`、`{{node.fields.y}}` 以及媒体引用（自动走 Vision 或语义注入） */
    prompt: string;
    mode: "text" | "json";
    /** mode === "json" 时建议声明，供静态校验与下游 `{{node.fields.<name>}}` 引用 */
    outputFields?: LlmOutputFieldDef[];
    temperature?: number;
    maxTokens?: number;
    /** 若引用了图片且底层 LLM 不支持 Vision，true 时报错；false（默认）降级为图片语义描述 */
    requireVision?: boolean;
}
export interface AssetBinding {
    /** 引用表达式，如 `{{start.slots.product}}`、`{{step1.outputs.0}}`、`{{step1.outputs.*}}` */
    source: string;
    /** 给下游 aigc-router 看的角色提示，如 "首帧" / "参考角色" / "底图" */
    roleHint?: string;
}
export interface PinnedGenerateConfig {
    address: string;
    /** 支持在字符串值内使用 `{{...}}` 模板插值（文本或单媒体 URL），执行时 0 LLM 成本直走 router.replay() */
    inputTemplate: Record<string, unknown>;
}
export interface GenerateNode {
    id: string;
    type: "generate";
    title: string;
    outputKind: WorkflowMediaKind;
    /** 核心自然语言意图/提示词模板，支持 `{{...}}` */
    prompt: string;
    /** 附加要求模板（如比例、分辨率、时长、风格、去水印），自然语言描述 */
    requirements?: string;
    /** 可选显式绑定上游媒体资产及 roleHint；写在 prompt 里的媒体引用也会自动收集 */
    assetBindings?: AssetBinding[];
    /** 可选目标能力或场景，透传给 aigc-router（如 "image.seedream-5-5" 或 "image.seedream-5-5#rgba"） */
    target?: string;
    routeHints?: string;
    compileHints?: string;
    allowPromptRewrite?: boolean;
    allowFallback?: boolean;
    waitTimeoutMs?: number;
    /** 确定性锁定：存在时跳过 AI 路由与拼参，直接走 router.replay() */
    pinned?: PinnedGenerateConfig;
}
export interface EndNode {
    id: string;
    type: "end";
    title?: string;
}
export type WorkflowNode = StartNode | LlmNode | GenerateNode | EndNode;
export interface WorkflowEdge {
    from: string;
    to: string;
}
export interface WorkflowUiMetadata {
    positions?: Record<string, {
        x: number;
        y: number;
    }>;
    viewport?: {
        x: number;
        y: number;
        zoom: number;
    };
}
export interface WorkflowSpec {
    format: "aigc-workflow";
    version: 1;
    meta: WorkflowMeta;
    slots: WorkflowSlot[];
    constants?: WorkflowConstant[];
    nodes: WorkflowNode[];
    edges: WorkflowEdge[];
    outputs: WorkflowOutputDef[];
    /** 纯展示元数据，不参与节点内容签名计算 */
    ui?: WorkflowUiMetadata;
}
/** 外部调用方传入的原始插槽值 */
export type SlotInputValue = string | number | boolean | WorkflowAsset | WorkflowAsset[] | string[];
export interface ResolvedSlotValue {
    name: string;
    kind: SlotKind;
    text?: string;
    /** 保留强类型标量值（number / boolean / choice / text），供 pinned 模板零损还原 */
    value?: SlotScalarValue;
    assets?: WorkflowAsset[];
    presetId?: string;
}
export interface MissingSlotPrompt {
    slotName: string;
    label: string;
    kind: SlotKind;
    question: string;
    options?: SlotOption[];
    presets?: Array<{
        id: string;
        label: string;
        description?: string;
    }>;
    allowCustom?: boolean;
    allowUpload?: boolean;
}
export interface NodeOutput {
    text?: string;
    fields?: Record<string, unknown>;
    assets: WorkflowAsset[];
    /** 保留原始上游返回，便于排障或高级后处理 */
    raw?: unknown;
}
export type NodeStatus = "idle" | "queued" | "running" | "succeeded" | "failed" | "unknown" | "paused" | "skipped";
export interface NodeRunError {
    code: string;
    message: string;
    issues?: string[];
}
export interface NodeRunState {
    nodeId: string;
    type: WorkflowNode["type"];
    signature: string;
    status: NodeStatus;
    cached?: boolean;
    output?: NodeOutput;
    address?: string;
    taskId?: string;
    /** true 表示无状态推进器已抢占提交权、正在调用上游但尚未回写 taskId；若租约过期仍如此则严禁重提并直接熔断 unknown */
    submitting?: boolean;
    /** true 表示底层 async-exec 返回 unknown，可能已扣费，严禁自动重试 */
    submissionUncertain?: boolean;
    /** 图被修改但上一次提交结果仍不确定，提醒人工核对 */
    invalidatedSubmission?: boolean;
    routerTrace?: RouterTrace;
    /** 本次成功运行的已校验原生输入（便于一键 pinNode 固化为确定性节点） */
    compiledInput?: Record<string, unknown>;
    /** 当节点原本配置了 pinned 能力，但目标环境未注册该能力并自动降级为动态路由时记录 */
    pinFallback?: {
        pinnedAddress: string;
        reason: string;
    };
    llmUsage?: LlmUsage;
    error?: NodeRunError;
    startedAt?: number;
    finishedAt?: number;
    durationMs?: number;
}
export type WorkflowRunStatus = "idle" | "running" | "succeeded" | "failed" | "unknown" | "paused";
export interface WorkflowOutputValue {
    name: string;
    kind: OutputKind;
    description?: string;
    text?: string;
    asset?: WorkflowAsset;
    assets?: WorkflowAsset[];
}
/** 可持久化的非敏感运行期参数（供无状态多实例推进恢复使用，绝不含任何凭据或 LLM 客户端实例） */
export interface WorkflowRunConfig {
    onlyNodeId?: string;
    maxConcurrency?: number;
    enabledCapabilityIds?: string[];
    strictPin?: boolean;
}
export interface WorkflowRunSnapshot {
    runId: string;
    workflowId: string;
    workflowVersion?: string;
    graphHash: string;
    status: WorkflowRunStatus;
    /** 乐观锁递增版本号（初始 1），供无状态多实例 CAS 原子更新 */
    version?: number;
    /** 无状态多实例推进短租约到期时间戳（毫秒）；非空且 > now 时其余实例自动跳过避免并发重跑 */
    leaseUntil?: number;
    /** 无状态模式下一次建议推进/Cron 扫描时间戳（毫秒） */
    nextPollAt?: number;
    /** 本次运行固化下来的完整工作流图快照（任意无状态实例无需外部查库即可独立推进，且隔离后续模板修改） */
    specSnapshot?: WorkflowSpec;
    /** 本次运行的非敏感配置（onlyNodeId / maxConcurrency / enabledCapabilityIds / strictPin） */
    runConfig?: WorkflowRunConfig;
    /** 运行级非敏感租户/渠道作用域（不参与节点内容签名哈希，用于跨租户缓存隔离与续跑沿用） */
    executionScope?: TaskScope;
    resolvedSlots: Record<string, ResolvedSlotValue>;
    nodes: Record<string, NodeRunState>;
    outputs: Record<string, WorkflowOutputValue>;
    createdAt: number;
    updatedAt: number;
    finishedAt?: number;
    error?: {
        code: string;
        message: string;
        nodeId?: string;
    };
}
export interface PlanAttemptTrace {
    attempt: number;
    status: "ready" | "invalid_json" | "validation_failed";
    issues?: string[];
    durationMs: number;
    usage?: LlmUsage;
}
export type WorkflowEvent = {
    type: "plan_start";
    attempt: number;
    isRepair: boolean;
    isEdit: boolean;
} | {
    type: "plan_attempt";
    trace: PlanAttemptTrace;
} | {
    type: "fill_slots_start";
} | {
    type: "fill_slots_done";
    status: "ready" | "need_input" | "failed";
    summary?: string;
} | {
    type: "run_start";
    runId: string;
    workflowId: string;
    order: string[];
} | {
    type: "slots_resolved";
    slots: Record<string, ResolvedSlotValue>;
} | {
    type: "node_cached";
    nodeId: string;
    signature: string;
} | {
    type: "node_start";
    nodeId: string;
    nodeType: WorkflowNode["type"];
    title?: string;
} | {
    type: "node_pin_fallback";
    nodeId: string;
    pinnedAddress: string;
    reason: string;
} | {
    type: "router_event";
    nodeId: string;
    event: RouterEvent;
} | {
    type: "llm_node_done";
    nodeId: string;
    usage?: LlmUsage;
    fields?: string[];
} | {
    type: "node_done";
    nodeId: string;
    state: NodeRunState;
} | {
    type: "node_failed";
    nodeId: string;
    state: NodeRunState;
} | {
    type: "node_unknown";
    nodeId: string;
    state: NodeRunState;
} | {
    type: "run_done";
    snapshot: WorkflowRunSnapshot;
};
export interface AssetPersistContext {
    runId: string;
    workflowId: string;
    nodeId: string;
    index: number;
}
export interface AssetStore {
    persist(asset: WorkflowAsset, context: AssetPersistContext): Promise<WorkflowAsset>;
}
export type ArtifactExtractorFn = (output: unknown, fallbackKind: WorkflowMediaKind) => WorkflowAsset[];
export interface WorkflowRunListFilter {
    /** 按 executionScope 子集过滤（如 `{ tenantId: "u_1" }`） */
    scope?: TaskScope;
}
export interface WorkflowRunStore {
    saveRun(snapshot: WorkflowRunSnapshot): Promise<void> | void;
    /**
     * 原子 CAS 条件保存（供无状态多实例推进防并发覆盖）：
     * - `expectedVersion === 0`：仅当 `runId` 不存在时插入；
     * - `expectedVersion > 0`：仅当已存在记录的 `(version ?? 1) === expectedVersion` 时覆盖更新。
     * 返回 `true` 表示写入成功，`false` 表示发生版本冲突。
     */
    compareAndSaveRun?(snapshot: WorkflowRunSnapshot, expectedVersion: number): Promise<boolean> | boolean;
    getRun(runId: string): Promise<WorkflowRunSnapshot | undefined> | WorkflowRunSnapshot | undefined;
    listRuns(workflowId?: string, filter?: WorkflowRunListFilter): Promise<WorkflowRunSnapshot[]> | WorkflowRunSnapshot[];
    /** 列出到点且无有效租约的在途运行（status === "running"），供定时 Cron 批量扫盘推进 */
    listDueRuns?(now: number, limit?: number): Promise<WorkflowRunSnapshot[]> | WorkflowRunSnapshot[];
    deleteRun(runId: string): Promise<void> | void;
}
export interface WorkflowLibraryStore {
    saveWorkflow(spec: WorkflowSpec): Promise<void> | void;
    getWorkflow(workflowId: string): Promise<WorkflowSpec | undefined> | WorkflowSpec | undefined;
    listWorkflows(): Promise<WorkflowSpec[]> | WorkflowSpec[];
    deleteWorkflow(workflowId: string): Promise<void> | void;
}
/** 异步按 workflowId 解析固化工作流定义（用于无状态多实例按需从数据库/远端加载租户私有模板） */
export type WorkflowSpecResolver = (workflowId: string, ctx?: {
    executionScope?: TaskScope;
}) => Promise<WorkflowSpec | undefined> | WorkflowSpec | undefined;
export interface BeforeNodeContext {
    runId: string;
    workflowId: string;
    node: LlmNode | GenerateNode;
    executionScope?: TaskScope;
    resolvedSlots: Record<string, ResolvedSlotValue>;
    snapshot: WorkflowRunSnapshot;
}
export interface BeforeNodeDecision {
    /** 中止本次节点及工作流运行（保留已完成上游缓存，不调用 LLM/上游生图） */
    abort?: {
        code: string;
        message: string;
    };
    /** 直接跳过节点执行并以此产出标记为 succeeded（如外部缓存命中或审核替代） */
    skipWithOutput?: NodeOutput;
    /** 覆盖当前节点使用的 LLM（适用于按节点切换推理/轻量模型） */
    llm?: WorkflowLlmAdapter;
    /** 追加合并至本节点 generate 派发的 executionScope（不污染全局快照 scope） */
    executionScopePatch?: TaskScope;
}
export interface AfterNodeContext {
    runId: string;
    workflowId: string;
    node: WorkflowNode;
    state: NodeRunState;
    executionScope?: TaskScope;
}
export interface RunFinishedContext {
    runId: string;
    workflowId: string;
    snapshot: WorkflowRunSnapshot;
    reason: "finish" | "cancel" | "unknown_guard";
}
/** 可组合的工作流生命周期插件钩子（节点预算熔断、内容合规拦截、成本统计、Cron 终态 Webhook） */
export interface WorkflowHooks {
    beforeNode?(ctx: BeforeNodeContext): Promise<BeforeNodeDecision | void> | BeforeNodeDecision | void;
    afterNode?(ctx: AfterNodeContext): Promise<void> | void;
    onRunFinished?(ctx: RunFinishedContext): Promise<void> | void;
}
export type WorkflowEngineMode = "worker" | "stateless";
export interface WorkflowEngineOptions {
    /**
     * 引擎运行模式（默认 `"worker"`）：
     * - `"worker"`：单实例常驻进程模式，外层 async-exec 自动后台轮询并持有内存活跃句柄；
     * - `"stateless"`：无状态多实例模式，不启后台常驻轮询循环，由 `submitNow / pollOnce / advanceRun / sweepDueRuns` 按需推进。
     */
    mode?: WorkflowEngineMode;
    /** 无状态模式下单次 `advanceRun` 持有的短租约时长（毫秒，默认 30_000） */
    leaseMs?: number;
    /** 无状态模式下在途异步节点未提供 nextPollAt 时的默认建议推进间隔（毫秒，默认 2_000） */
    defaultPollIntervalMs?: number;
    /** 用于执行 generate 节点的单步 AI 路由器（其内部 Executor 与工作流外层 Executor 隔离） */
    router: AigcRouter;
    /** 用于 llm 节点、动态规划和 AI 自动填槽的 LLM（支持任意 BaseLlmClient / LlmAdapter） */
    llm: WorkflowLlmAdapter;
    /** 可选运行快照存储（默认 MemoryRunStore） */
    runStore?: WorkflowRunStore;
    /** 可选固化工作流模板库（当内存 catalog 未命中 workflowId 时自动异步回源加载） */
    libraryStore?: WorkflowLibraryStore;
    /** 可选自定义异步模板解析器（优先级：catalog > resolveSpec > libraryStore） */
    resolveSpec?: WorkflowSpecResolver;
    /** 可选工作流生命周期钩子（单个或按顺序执行的链）：beforeNode / afterNode / onRunFinished */
    hooks?: WorkflowHooks | WorkflowHooks[];
    /** 可选外层 async-exec 任务存储（默认 MemoryStore；生产可传 async-exec/sqlite 或 async-exec/pg，严禁与内层 router 的 Executor 共享同一 Store 实例） */
    taskStore?: Store;
    /** 可选资产转存器（默认直通） */
    assetStore?: AssetStore;
    /** 按 capabilityId 注册的自定义产物提取器 */
    artifactExtractors?: Record<string, ArtifactExtractorFn>;
    /** 单条工作流内部默认节点并发上限（默认 4） */
    maxConcurrency?: number;
    /** 外层 async-exec 同时在途的工作流任务上限（默认 16） */
    outerMaxConcurrency?: number;
    /** 外层 async-exec 轮询节奏覆盖（默认 intervalMs=200, backoff=1.25, maxIntervalMs=2000） */
    poll?: Partial<PollTiming>;
    /**
     * 孤儿 running 快照处理策略（默认 true）：
     * 进程重启后若 WorkflowRunStore 中仍有 running 快照但无活跃句柄，外层 poll 立即转 unknown 防双扣拦截。
     */
    treatOrphanRunningAsUnknown?: boolean;
    /**
     * pinned 节点跨环境兼容策略（默认 false）：
     * - false（默认）：当节点 pinned 的能力在当前 router.catalog 中不存在时，自动剥离 pinned 回退到 router.run 动态选型，并发出 node_pin_fallback 事件；
     * - true（严格模式）：缺失 pinned 能力时直接失败（PINNED_CAPABILITY_MISSING），绝不静默降级。
     */
    strictPin?: boolean;
    /** 全局旁路实时事件回调（也可通过 engine.subscribe(taskId | runId, listener) 按任务订阅） */
    onEvent?: (runId: string, event: WorkflowEvent, ctx: {
        taskId: string;
        workflowId: string;
    }) => void;
    /** 预置注册的固化工作流列表（自动同步注册进 catalog 与外层 async-exec Executor） */
    workflows?: WorkflowSpec[];
}
