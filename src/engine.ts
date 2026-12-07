import {
  Executor,
  MemoryStore,
  isTerminal,
  type CapabilityDef,
  type ListFilter,
  type PollOnceOptions,
  type PollTiming,
  type SubmitOptions,
  type SweepDueTasksOptions,
  type SweepDueTasksResult,
  type Task,
  type TaskScope,
} from "@miragari/async-exec/core";
import type { FillSlotsResult, WorkflowCatalog } from "./ai-contract.js";
import type { ArtifactExtractorRegistry } from "./artifact.js";
import {
  createExecuteWorkflowCapability,
  createWorkflowDriver,
  defaultWorkflowCapabilityId,
  workflowToCapability,
  type WorkflowCapabilityOptions,
} from "./driver.js";
import type { PlanWorkflowOptions, PlanWorkflowResult } from "./planner.js";
import {
  INTERNAL_DAG_RUNNER,
  createWorkflowDagRunner,
  type WorkflowDagRunner,
} from "./runner.js";
import type {
  AdvanceRunOptions,
  AdvanceRunResult,
  StartRunOptions,
  StartRunResult,
  SweepDueRunsOptions,
  SweepDueRunsResult,
} from "./stateless.js";
import type {
  SlotInputValue,
  WorkflowAsset,
  WorkflowEngineMode,
  WorkflowEngineOptions,
  WorkflowEvent,
  WorkflowLlmAdapter,
  WorkflowRunListFilter,
  WorkflowRunSnapshot,
  WorkflowSpec,
} from "./types.js";

const DEFAULT_POLL_TIMING: PollTiming = {
  intervalMs: 200,
  backoff: 1.25,
  maxIntervalMs: 2000,
};

const MAX_BUFFERED_EVENTS_PER_RUN = 1000;
const MAX_BUFFERED_CHANNELS = 200;

export type WorkflowEventListener = (
  event: WorkflowEvent,
  meta: { taskId: string; runId: string; workflowId: string },
) => void;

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

export type SubmitByIntentResult =
  | {
      status: "submitted";
      taskId: string;
      runId: string;
      address: string;
      task: Task;
      fillSummary: string;
      slots: Record<string, SlotInputValue>;
    }
  | {
      status: "need_input";
      fillResult: Extract<FillSlotsResult, { status: "need_input" }>;
    }
  | {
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
  plan(
    opts: Omit<PlanWorkflowOptions, "llm" | "capabilityCatalog"> &
      Partial<Pick<PlanWorkflowOptions, "llm" | "capabilityCatalog">>,
  ): Promise<PlanWorkflowResult>;

  /** 自然语言自动填槽（缺必填项返回 need_input，0 生图费） */
  fillSlots(
    specOrId: WorkflowSpec | string,
    opts: {
      intent: string;
      assets?: WorkflowAsset[];
      existingSlots?: Record<string, SlotInputValue | undefined>;
      llm?: WorkflowLlmAdapter;
      signal?: AbortSignal;
      onEvent?: (e: WorkflowEvent) => void;
    },
  ): Promise<FillSlotsResult>;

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
  submitByIntent(
    specOrId: WorkflowSpec | string,
    opts: SubmitByIntentOptions,
  ): Promise<SubmitByIntentResult>;

  /** 查询外层 async-exec 任务及其对应的节点级 DAG 快照 */
  getTask(taskId: string): Promise<WorkflowTaskView | undefined>;

  /** 列出外层 async-exec 任务 */
  listTasks(filter?: ListFilter): Promise<{ items: Task[]; nextCursor?: string }>;

  /** 等待外层 async-exec 任务到达终态或超时（支持 signal 联动 cancelTask） */
  waitTask(taskId: string, opts?: WaitWorkflowTaskOptions): Promise<WorkflowTaskView | undefined>;

  /** 通过 async-exec 优雅中止在途工作流任务 */
  cancelTask(taskId: string): Promise<Task | undefined>;

  /** 订阅指定 taskId 或 runId 的旁路实时双层事件流（默认回放已缓冲事件，不丢帧） */
  subscribe(
    taskOrRunId: string,
    listener: WorkflowEventListener,
    opts?: WorkflowEventSubscribeOptions,
  ): () => void;

  /** 查询 WorkflowRunStore 中的节点级运行快照 */
  getRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;

  /** 列出 WorkflowRunStore 中的历史运行快照（支持按 executionScope 过滤） */
  listRuns(workflowId?: string, filter?: WorkflowRunListFilter): Promise<WorkflowRunSnapshot[]>;
}

interface BufferedEventItem {
  event: WorkflowEvent;
  meta: { taskId: string; runId: string; workflowId: string };
}

interface EventChannel {
  events: BufferedEventItem[];
  listeners: Set<WorkflowEventListener>;
  closed: boolean;
  touchedAt: number;
}

function hasObjectSlotValue(slots?: Record<string, SlotInputValue | undefined>): boolean {
  if (!slots) return false;
  for (const val of Object.values(slots)) {
    if (val === undefined) continue;
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") continue;
    if (Array.isArray(val)) {
      if (val.some((item) => typeof item !== "string")) return true;
      continue;
    }
    if (typeof val === "object" && val !== null) return true;
  }
  return false;
}

/**
 * 创建统一收口于 `@miragari/async-exec` 的 AI-First AIGC 工作流引擎：
 * - 所有工作流执行均通过内置独立的外层 `Executor` + `x-workflow` Driver 完成；
 * - 自动隔离外层任务控制面与内层 `router` 所用原子执行器，避免嵌套并发槽死锁；
 * - 内置事件缓冲总线，支持 `submit` 后任意时刻 `subscribe(taskId)` 无损回放双层事件流。
 */
export function createWorkflowEngine(engineOpts: WorkflowEngineOptions): AigcWorkflowEngine {
  const mode: WorkflowEngineMode = engineOpts.mode ?? "worker";
  const dagRunner = createWorkflowDagRunner(engineOpts);
  const pollTiming: PollTiming = {
    intervalMs: engineOpts.poll?.intervalMs ?? DEFAULT_POLL_TIMING.intervalMs,
    backoff: engineOpts.poll?.backoff ?? DEFAULT_POLL_TIMING.backoff,
    maxIntervalMs: engineOpts.poll?.maxIntervalMs ?? DEFAULT_POLL_TIMING.maxIntervalMs,
  };

  const channels = new Map<string, EventChannel>();
  const registeredCapIds = new Map<string, string>();
  const llmOverrides = new Map<string, WorkflowLlmAdapter>();

  const toRunId = (taskOrRunId: string): string => {
    if (channels.has(taskOrRunId)) return taskOrRunId;
    if (taskOrRunId.startsWith("wf_")) return taskOrRunId;
    return `wf_${taskOrRunId}`;
  };

  const getOrCreateChannel = (runId: string): EventChannel => {
    let ch = channels.get(runId);
    if (!ch) {
      ch = { events: [], listeners: new Set(), closed: false, touchedAt: Date.now() };
      channels.set(runId, ch);
    }
    ch.touchedAt = Date.now();
    return ch;
  };

  const pruneChannels = (): void => {
    if (channels.size <= MAX_BUFFERED_CHANNELS) return;
    const closedEntries = [...channels.entries()]
      .filter(([, ch]) => ch.closed && ch.listeners.size === 0)
      .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
    for (const [key] of closedEntries) {
      channels.delete(key);
      if (channels.size <= MAX_BUFFERED_CHANNELS) break;
    }
  };

  const publishEvent = (
    taskId: string,
    runId: string,
    workflowId: string,
    event: WorkflowEvent,
  ): void => {
    const ch = getOrCreateChannel(runId);
    const meta = { taskId, runId, workflowId };
    ch.events.push({ event, meta });
    if (ch.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
      ch.events.splice(0, ch.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
    }
    for (const listener of [...ch.listeners]) {
      try {
        listener(event, meta);
      } catch {
        // 单个订阅者异常不影响工作流执行与其他订阅者
      }
    }
    try {
      engineOpts.onEvent?.(runId, event, { taskId, workflowId });
    } catch {
      // 忽略全局回调异常
    }
    if (event.type === "run_done") {
      ch.closed = true;
      pruneChannels();
    }
  };

  const executor = new Executor({
    mode,
    store: engineOpts.taskStore ?? new MemoryStore(),
    maxConcurrency: Math.max(1, engineOpts.outerMaxConcurrency ?? 16),
    drivers: [
      createWorkflowDriver({
        dagRunner,
        mode,
        resolveWorkflow: (wfId) => dagRunner.resolveSpecAsync(wfId).catch(() => undefined),
        treatOrphanRunningAsUnknown: engineOpts.treatOrphanRunningAsUnknown ?? true,
        consumeLlmOverride: (id) => {
          const found = llmOverrides.get(id);
          llmOverrides.delete(id);
          return found;
        },
        onEvent: (runId, event, ctx) => {
          publishEvent(ctx.taskId, runId, ctx.workflowId, event);
        },
      }),
    ],
  });

  // 注册动态工作流执行元能力 wf.execute (#run / #resume)
  executor.register(createExecuteWorkflowCapability({ poll: pollTiming }));

  const registerWorkflow = (
    spec: WorkflowSpec,
    opts?: WorkflowCapabilityOptions,
  ): CapabilityDef => {
    dagRunner.catalog.register(spec);
    const def = workflowToCapability(spec, {
      ...opts,
      poll: { ...pollTiming, ...(opts?.poll ?? {}) },
    });
    executor.register(def);
    registeredCapIds.set(spec.meta.id, def.id);
    return def;
  };

  for (const spec of engineOpts.workflows ?? []) {
    registerWorkflow(spec);
  }

  let startPromise: Promise<void> | null = null;

  const ensureStarted = async (): Promise<void> => {
    if (!startPromise) {
      startPromise = executor.start().catch((err) => {
        startPromise = null;
        throw err;
      });
    }
    await startPromise;
  };

  const subscribe = (
    taskOrRunId: string,
    listener: WorkflowEventListener,
    opts?: WorkflowEventSubscribeOptions,
  ): (() => void) => {
    const runId = toRunId(taskOrRunId);
    const ch = getOrCreateChannel(runId);
    const replay = opts?.replay ?? true;
    if (replay) {
      for (const item of ch.events) {
        try {
          listener(item.event, item.meta);
        } catch {
          // 忽略订阅者异常
        }
      }
    }
    if (!ch.closed) {
      ch.listeners.add(listener);
    }
    return () => {
      ch.listeners.delete(listener);
    };
  };

  const submitInternal = async (
    specOrId: WorkflowSpec | string,
    opts: SubmitWorkflowOptions = {},
    immediate: boolean,
  ): Promise<SubmitWorkflowResult> => {
    await ensureStarted();

    const resumeFromId =
      typeof opts.resumeFrom === "string"
        ? opts.resumeFrom.trim() || undefined
        : opts.resumeFrom?.runId;
    const isResume = Boolean(resumeFromId);

    let address: string;
    let params: Record<string, unknown>;

    const canUseRegisteredCapability =
      typeof specOrId === "string" &&
      !hasObjectSlotValue(opts.slots) &&
      opts.maxConcurrency === undefined &&
      opts.enabledCapabilityIds === undefined &&
      opts.llm === undefined &&
      (isResume || (!opts.onlyNodeId && !opts.acknowledgeUnknownNodeIds?.length));

    let llmOverrideId: string | undefined;
    if (canUseRegisteredCapability) {
      const spec = await dagRunner.resolveSpecAsync(specOrId, {
        ...(opts.executionScope ? { executionScope: opts.executionScope } : {}),
      });
      let capId = registeredCapIds.get(spec.meta.id);
      if (!capId) {
        const def = registerWorkflow(spec);
        capId = def.id;
      } else if (!executor.describe(`${capId}#run`)) {
        const def = registerWorkflow(spec, { capabilityId: capId });
        capId = def.id;
      }
      address = `${capId ?? defaultWorkflowCapabilityId(spec.meta.id)}#${isResume ? "resume" : "run"}`;
      params = {};
      if (opts.slots) {
        for (const [k, v] of Object.entries(opts.slots)) {
          if (v !== undefined) params[k] = v;
        }
      }
      if (resumeFromId) params.resumeFrom = resumeFromId;
      if (opts.onlyNodeId) params.onlyNodeId = opts.onlyNodeId;
      if (opts.acknowledgeUnknownNodeIds?.length) {
        params.acknowledgeUnknownNodeIds = opts.acknowledgeUnknownNodeIds;
      }
    } else {
      const spec = await dagRunner.resolveSpecAsync(specOrId, {
        ...(opts.executionScope ? { executionScope: opts.executionScope } : {}),
      });
      address = `wf.execute#${isResume ? "resume" : "run"}`;
      if (opts.llm) {
        llmOverrideId = crypto.randomUUID();
        llmOverrides.set(llmOverrideId, opts.llm);
      }
      params = {
        spec,
        ...(opts.slots ? { slots: opts.slots } : {}),
        ...(resumeFromId ? { resumeFrom: resumeFromId } : {}),
        ...(opts.onlyNodeId ? { onlyNodeId: opts.onlyNodeId } : {}),
        ...(opts.acknowledgeUnknownNodeIds?.length
          ? { acknowledgeUnknownNodeIds: opts.acknowledgeUnknownNodeIds }
          : {}),
        ...(opts.maxConcurrency !== undefined ? { maxConcurrency: opts.maxConcurrency } : {}),
        ...(opts.enabledCapabilityIds !== undefined
          ? { enabledCapabilityIds: opts.enabledCapabilityIds }
          : {}),
        ...(llmOverrideId ? { llmOverrideId } : {}),
      };
    }

    const submitOpts: SubmitOptions | undefined =
      opts.clientRequestId || opts.executionScope
        ? {
            ...(opts.clientRequestId ? { clientRequestId: opts.clientRequestId } : {}),
            ...(opts.executionScope ? { scope: opts.executionScope } : {}),
          }
        : undefined;

    let taskId: string;
    let task: Task;
    try {
      if (immediate) {
        task = await executor.submitNow(address, params, submitOpts);
        taskId = task.id;
      } else {
        const res = await executor.submit(address, params, submitOpts);
        taskId = res.taskId;
        task = (await executor.get(taskId))!;
      }
    } catch (err) {
      if (llmOverrideId) llmOverrides.delete(llmOverrideId);
      throw err;
    }
    if (llmOverrideId && isTerminal(task.status)) llmOverrides.delete(llmOverrideId);
    const runId = task.remoteId ?? `wf_${taskId}`;
    const snapshot = immediate ? await dagRunner.getRun(runId) : undefined;

    if (opts.onEvent && !isTerminal(task.status)) {
      const userListener = opts.onEvent;
      let unsub: (() => void) | null = null;
      const onTaskUpdate = (updated: Task) => {
        if (updated.id === taskId && isTerminal(updated.status)) {
          executor.off("update", onTaskUpdate);
          unsub?.();
        }
      };
      unsub = subscribe(
        runId,
        (event) => {
          userListener(event);
          if (event.type === "run_done") {
            executor.off("update", onTaskUpdate);
            unsub?.();
          }
        },
        { replay: true },
      );
      executor.on("update", onTaskUpdate);
    }

    return {
      taskId,
      runId,
      address,
      task,
      ...(snapshot ? { snapshot } : {}),
    };
  };

  const submit = (
    specOrId: WorkflowSpec | string,
    opts?: SubmitWorkflowOptions,
  ): Promise<SubmitWorkflowResult> => submitInternal(specOrId, opts, false);

  const submitNow = (
    specOrId: WorkflowSpec | string,
    opts?: SubmitWorkflowOptions,
  ): Promise<SubmitWorkflowResult> => submitInternal(specOrId, opts, true);

  const pollOnce = async (
    taskId: string,
    opts?: PollOnceOptions,
  ): Promise<WorkflowTaskView | undefined> => {
    await ensureStarted();
    const task = await executor.pollOnce(taskId, opts);
    if (!task) return undefined;
    const runId = task.remoteId ?? `wf_${task.id}`;
    const snapshot = await dagRunner.getRun(runId);
    return {
      task,
      ...(snapshot ? { snapshot } : {}),
    };
  };

  const sweepDueTasks = async (opts?: SweepDueTasksOptions): Promise<SweepDueTasksResult> => {
    await ensureStarted();
    return executor.sweepDueTasks(opts);
  };

  const getTask = async (taskId: string): Promise<WorkflowTaskView | undefined> => {
    const task = await executor.get(taskId);
    if (!task) return undefined;
    const runId = task.remoteId ?? `wf_${task.id}`;
    const snapshot = await dagRunner.getRun(runId);
    return {
      task,
      ...(snapshot ? { snapshot } : {}),
    };
  };

  const cancelTask = async (taskId: string): Promise<Task | undefined> => {
    await ensureStarted();
    return executor.cancel(taskId);
  };

  const waitTask = async (
    taskId: string,
    opts: WaitWorkflowTaskOptions = {},
  ): Promise<WorkflowTaskView | undefined> => {
    await ensureStarted();

    const onAbort = () => {
      void cancelTask(taskId);
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        await cancelTask(taskId);
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      const task = await executor.wait(
        taskId,
        opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined,
      );
      if (!task) return undefined;
      const runId = task.remoteId ?? `wf_${task.id}`;
      const snapshot = await dagRunner.getRun(runId);
      return {
        task,
        ...(snapshot ? { snapshot } : {}),
      };
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    executor,
    catalog: dagRunner.catalog,
    extractors: dagRunner.extractors,
    [INTERNAL_DAG_RUNNER]: dagRunner,

    start: ensureStarted,

    stop() {
      executor.stop();
      startPromise = null;
    },

    registerWorkflow,
    plan: dagRunner.plan,
    fillSlots: dagRunner.fillSlots,
    submit,
    submitNow,
    pollOnce,
    sweepDueTasks,
    startRun: dagRunner.startRun,
    advanceRun: dagRunner.advanceRun,
    sweepDueRuns: dagRunner.sweepDueRuns,
    cancelRun: dagRunner.cancelRun,

    async submitByIntent(specOrId, opts): Promise<SubmitByIntentResult> {
      const spec = await dagRunner.resolveSpecAsync(specOrId, {
        ...(opts.executionScope ? { executionScope: opts.executionScope } : {}),
      });
      const fill = await dagRunner.fillSlots(spec, {
        intent: opts.intent,
        assets: opts.assets,
        existingSlots: opts.existingSlots,
        llm: opts.llm,
        signal: opts.signal,
        onEvent: opts.onEvent,
      });
      if (fill.status === "need_input") {
        return { status: "need_input", fillResult: fill };
      }
      if (fill.status === "failed") {
        return { status: "failed", message: fill.message, issues: fill.issues };
      }
      const submitted = await submit(specOrId, {
        slots: fill.slots,
        resumeFrom: opts.resumeFrom,
        onlyNodeId: opts.onlyNodeId,
        acknowledgeUnknownNodeIds: opts.acknowledgeUnknownNodeIds,
        maxConcurrency: opts.maxConcurrency,
        executionScope: opts.executionScope,
        enabledCapabilityIds: opts.enabledCapabilityIds,
        llm: opts.llm,
        clientRequestId: opts.clientRequestId,
        onEvent: opts.onEvent,
      });
      return {
        status: "submitted",
        ...submitted,
        fillSummary: fill.summary,
        slots: fill.slots,
      };
    },

    getTask,

    async listTasks(filter) {
      return executor.list(filter);
    },

    waitTask,
    cancelTask,
    subscribe,
    getRun: dagRunner.getRun,
    listRuns: dagRunner.listRuns,
  };
}
