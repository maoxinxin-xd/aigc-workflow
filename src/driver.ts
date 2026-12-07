import {
  CAPABILITY_SCHEMA_URL,
  renderTemplate,
  taskError,
  type CapabilityDef,
  type CapabilityStatus,
  type Driver,
  type DriverContext,
  type DriverTemplate,
  type ErrorRule,
  type JsonSchema,
  type PollResult,
  type PollTiming,
  type ScenarioDef,
  type SubmitResult,
} from "@miragari/async-exec/core";
import { workflowToTool, workflowToUiSchema, type WorkflowCatalog } from "./ai-contract.js";
import { INTERNAL_DAG_RUNNER, type WorkflowDagRunner } from "./runner.js";
import type {
  SlotInputValue,
  WorkflowEngineMode,
  WorkflowEvent,
  WorkflowLlmAdapter,
  WorkflowRunSnapshot,
  WorkflowRunStatus,
  WorkflowSpec,
} from "./types.js";
import { resolveSlotInputs, validateWorkflowSpec } from "./validator.js";

/** `async-exec` 中注册的第三方工作流执行驱动名 */
export const WORKFLOW_DRIVER_NAME = "x-workflow" as const;

const RESERVED_RESUME_FIELDS = ["resumeFrom", "onlyNodeId", "acknowledgeUnknownNodeIds"] as const;
const VALID_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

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
  onEvent?: (runId: string, event: WorkflowEvent, ctx: { taskId: string; workflowId: string }) => void;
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

interface ActiveRunEntry {
  controller: AbortController;
  workflowId: string;
  fallbackBody: WorkflowPollBody;
  done: Promise<void>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** 将 workflowId 规范化为默认 Capability ID（如 `brand.poster` → `wf.brand.poster`） */
export function defaultWorkflowCapabilityId(workflowId: string): string {
  const cleaned = workflowId
    .replace(/[^A-Za-z0-9._:-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "");
  const base = cleaned || "workflow";
  const prefixed = base.startsWith("wf.") ? base : `wf.${base}`;
  return prefixed.slice(0, 128);
}

function sanitizeCapabilityTags(rawTags?: string[]): string[] {
  const out = new Set<string>(["workflow"]);
  for (const tag of rawTags ?? []) {
    const normalized = tag.trim().toLowerCase().replace(/\s+/g, "-");
    if (VALID_TAG_RE.test(normalized)) out.add(normalized);
  }
  return [...out];
}

function defaultWorkflowErrors(): ErrorRule[] {
  return [
    {
      id: "workflow-unknown-guard",
      match: { json: { path: "$.status", equals: "unknown" } },
      hint: "工作流中有节点的上游扣费结果不明，或进程重启导致在途状态中断，已触发防双扣拦截。请按 task.remoteId（即 runId）查询 WorkflowRunStore 核实各节点 taskId 后，使用 #resume 场景传入 resumeFrom（必要时加 acknowledgeUnknownNodeIds）续跑，切勿直接重提整条工作流。",
      nextAction: "ask_user",
      retryable: false,
    },
    {
      id: "workflow-paused",
      match: { json: { path: "$.status", equals: "paused" } },
      hint: "工作流已暂停或被中止。如需从断点继续，请使用 #resume 场景传入 resumeFrom（即 task.remoteId）以复用已完成节点的缓存。",
      nextAction: "abort",
      retryable: false,
    },
  ];
}

function defaultWorkflowCompletion(): CapabilityDef["completion"] {
  return {
    mode: "poll",
    remoteId: "$.runId",
    status: {
      path: "$.status",
      map: {
        idle: "running",
        running: "running",
        succeeded: "succeeded",
        failed: "failed",
        unknown: "unknown",
        paused: "failed",
      },
    },
    progress: "$.progress",
    result: {
      runId: "$.runId",
      workflowId: "$.workflowId",
      outputs: "$.outputs",
    },
    error: "$.error.message",
  };
}

function defaultWorkflowOutputSchema(): JsonSchema {
  return {
    type: "object",
    required: ["runId", "workflowId", "outputs"],
    properties: {
      runId: { type: "string", description: "工作流运行快照 ID（与 task.remoteId 一致）" },
      workflowId: { type: "string", description: "执行的工作流 ID" },
      outputs: {
        type: "object",
        additionalProperties: true,
        description: "按 WorkflowSpec.outputs 映射出的最终产物表",
      },
    },
  };
}

function resumeControlProperties(): Record<string, JsonSchema> {
  return {
    resumeFrom: {
      type: "string",
      minLength: 1,
      description: "上一次运行的 runId（外层任务的 task.remoteId），用于增量复用未变更节点缓存",
    },
    onlyNodeId: {
      type: "string",
      minLength: 1,
      description: "可选：仅执行至指定节点及其祖先节点（单步调试）",
    },
    acknowledgeUnknownNodeIds: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description: "可选：已人工核实上游状态、允许放行重试的 unknown 节点 ID 列表",
    },
  };
}

/**
 * 将运行快照归一化为 `async-exec` poll 可提取的扁平响应体。
 */
export function formatWorkflowPollBody(snapshot: WorkflowRunSnapshot): WorkflowPollBody {
  const execNodes = Object.values(snapshot.nodes).filter(
    (n) => n.type !== "start" && n.type !== "end",
  );
  const doneCount = execNodes.filter(
    (n) => n.status === "succeeded" || n.status === "skipped",
  ).length;
  const progress =
    snapshot.status === "succeeded"
      ? 1
      : execNodes.length > 0
        ? Math.min(0.99, Number((doneCount / execNodes.length).toFixed(4)))
        : 0;

  const unknownNodeIds = Object.values(snapshot.nodes)
    .filter((n) => n.status === "unknown" || n.submissionUncertain)
    .map((n) => n.nodeId);

  return {
    runId: snapshot.runId,
    workflowId: snapshot.workflowId,
    status: snapshot.status,
    progress,
    outputs: snapshot.outputs,
    ...(snapshot.error ? { error: snapshot.error } : {}),
    unknownNodeIds,
  };
}

/**
 * 将任意固化 `WorkflowSpec` 即时编译为可注册进 `@miragari/async-exec` 的 `CapabilityDef`：
 * - 所有 `x-workflow` 调度/轮询/防双扣样板由本函数统一生成，工作流分享包本身保持零 `async-exec` 冗余；
 * - 通过原生 `scenarios` 严格隔离业务调用（`#run`，仅暴露业务槽位）与恢复调用（`#resume`，开放 `resumeFrom`/`onlyNodeId`/`acknowledgeUnknownNodeIds`）；
 * - 富 UI 元数据与明文 Spec 挂在 `x-workflow-ui` / `x-workflow-meta` / `x-workflow-spec` 扩展字段中，经 `executor.describe()` 无损透传。
 */
export function workflowToCapability(
  spec: WorkflowSpec,
  opts: WorkflowCapabilityOptions = {},
): CapabilityDef {
  const check = validateWorkflowSpec(spec);
  if (!check.valid) {
    throw new Error(
      `无法将非法工作流「${spec?.meta?.id ?? "unknown"}」编译为 CapabilityDef：\n- ${check.issues.join("\n- ")}`,
    );
  }

  const includeResume = opts.includeResumeScenario ?? true;
  if (includeResume) {
    for (const slot of spec.slots) {
      if ((RESERVED_RESUME_FIELDS as readonly string[]).includes(slot.name)) {
        throw new Error(
          `工作流「${spec.meta.id}」的插槽名「${slot.name}」与 #resume 场景保留字段冲突（保留字：${RESERVED_RESUME_FIELDS.join(", ")}）`,
        );
      }
    }
  }

  const tool = workflowToTool(spec);
  const uiSchema = workflowToUiSchema(spec);
  const capabilityId = opts.capabilityId ?? defaultWorkflowCapabilityId(spec.meta.id);

  // 构造 submit.slots 模板：必填或带默认值的槽位用强引用，纯可选槽位加 `?` 以通过 async-exec 零告警静态分析
  const slotTemplates: Record<string, string> = {};
  for (const slot of spec.slots) {
    const guaranteed = Boolean(slot.required) || slot.default !== undefined;
    slotTemplates[slot.name] = guaranteed
      ? `{{input.${slot.name}}}`
      : `{{input.${slot.name}?}}`;
  }

  const submitExec: WorkflowDriverSubmitExecution = {
    workflowId: spec.meta.id,
    slots: slotTemplates,
    ...(includeResume
      ? {
          resumeFrom: "{{input.resumeFrom?}}",
          onlyNodeId: "{{input.onlyNodeId?}}",
          acknowledgeUnknownNodeIds: "{{input.acknowledgeUnknownNodeIds?}}",
        }
      : {}),
  };

  const pollExec: WorkflowDriverPollExecution = {
    runId: "{{remoteId}}",
    intervalMs: opts.poll?.intervalMs ?? 1500,
    backoff: opts.poll?.backoff ?? 1.2,
    maxIntervalMs: opts.poll?.maxIntervalMs ?? 5000,
  };

  const baseRequired = [...tool.inputSchema.required];
  const scenarios: Record<string, ScenarioDef> | undefined = includeResume
    ? {
        run: {
          summary: spec.meta.summary,
          ...(spec.meta.whenToUse?.length ? { when: spec.meta.whenToUse.join("；") } : {}),
        },
        resume: {
          summary: `从已有 runId 增量续跑「${spec.meta.name}」（自动复用未变更节点缓存，支持单步调试与 unknown 防双扣放行）`,
          when: "需要复用历史运行缓存、局部改参重跑、单步调试，或在人工核实 unknown 节点后放行续跑时使用",
          input: {
            required: [...baseRequired, "resumeFrom"],
            properties: resumeControlProperties(),
          },
        },
      }
    : undefined;

  const execNodeCount = spec.nodes.filter((n) => n.type === "llm" || n.type === "generate").length;

  const def: CapabilityDef = {
    $schema: CAPABILITY_SCHEMA_URL,
    schemaVersion: 1,
    id: capabilityId,
    version: spec.meta.version ?? "1.0.0",
    status: opts.status ?? "experimental",
    tags: sanitizeCapabilityTags(spec.meta.tags),
    description: `${spec.meta.name}：${spec.meta.summary}`,
    input: {
      type: "object",
      properties: tool.inputSchema.properties,
      ...(baseRequired.length ? { required: baseRequired } : {}),
    },
    ...(scenarios ? { scenarios } : {}),
    execution: {
      driver: WORKFLOW_DRIVER_NAME,
      submit: submitExec,
      poll: pollExec,
      cancel: { runId: "{{remoteId}}" },
    } as WorkflowDriverExecution,
    completion: defaultWorkflowCompletion(),
    output: defaultWorkflowOutputSchema(),
    errors: defaultWorkflowErrors(),
    policy: {
      idempotent: false,
      maxSubmitAttempts: 1,
      deadlineMs: opts.policy?.deadlineMs ?? 1_800_000,
      ...(opts.policy?.concurrency !== undefined ? { concurrency: opts.policy.concurrency } : {}),
      ...(opts.policy?.submitTimeoutMs !== undefined
        ? { submitTimeoutMs: opts.policy.submitTimeoutMs }
        : {}),
      ...(opts.policy?.pollTimeoutMs !== undefined
        ? { pollTimeoutMs: opts.policy.pollTimeoutMs }
        : {}),
      ...(opts.policy?.cancelTimeoutMs !== undefined
        ? { cancelTimeoutMs: opts.policy.cancelTimeoutMs }
        : {}),
    },
    ...(spec.meta.whenToUse?.length || spec.meta.whenNotToUse?.length
      ? {
          "x-routing": {
            ...(spec.meta.whenToUse?.length ? { whenToUse: spec.meta.whenToUse } : {}),
            ...(spec.meta.whenNotToUse?.length ? { whenNotToUse: spec.meta.whenNotToUse } : {}),
          },
        }
      : {}),
    "x-ui": {
      title: spec.meta.name,
      tagline: spec.meta.summary,
      ...(includeResume ? { hiddenFields: [...RESERVED_RESUME_FIELDS] } : {}),
      fields: uiSchema.fields.map((f) => ({
        name: f.name,
        label: f.label,
        kind: f.kind,
        required: f.required,
        ...(f.description ? { description: f.description } : {}),
        ...(f.default !== undefined ? { default: f.default } : {}),
        ...(f.options?.length ? { options: f.options } : {}),
      })),
    },
    "x-workflow-meta": {
      workflowId: spec.meta.id,
      name: spec.meta.name,
      summary: spec.meta.summary,
      ...(spec.meta.version ? { version: spec.meta.version } : {}),
      ...(spec.meta.tags ? { tags: spec.meta.tags } : {}),
      ...(spec.meta.whenToUse ? { whenToUse: spec.meta.whenToUse } : {}),
      ...(spec.meta.whenNotToUse ? { whenNotToUse: spec.meta.whenNotToUse } : {}),
      nodeCount: execNodeCount,
    },
    "x-workflow-ui": uiSchema,
    ...(opts.includeSpec !== false ? { "x-workflow-spec": structuredClone(spec) } : {}),
  };

  return def;
}

/**
 * 生成一个通用的动态工作流执行元能力（默认 `wf.execute`，含 `#run` / `#resume` 双场景），
 * 用于直接提交由 Planner 动态规划或外部传入的任意 `WorkflowSpec` JSON。
 */
export function createExecuteWorkflowCapability(
  opts: ExecuteWorkflowCapabilityOptions = {},
): CapabilityDef {
  const includeResume = opts.includeResumeScenario ?? true;

  const scenarios: Record<string, ScenarioDef> | undefined = includeResume
    ? {
        run: {
          summary: "提交并执行一份动态 WorkflowSpec JSON 工作流",
          when: "首次运行由动态规划或外部传入的工作流定义时使用",
        },
        resume: {
          summary: "基于历史 runId 增量续跑一份动态 WorkflowSpec 工作流",
          when: "修改部分节点/槽位后希望复用上游缓存，或人工确认 unknown 节点后放行续跑时使用",
          input: {
            required: ["spec", "resumeFrom"],
            properties: {
              resumeFrom: resumeControlProperties().resumeFrom,
              acknowledgeUnknownNodeIds: resumeControlProperties().acknowledgeUnknownNodeIds,
            },
          },
        },
      }
    : undefined;

  return {
    $schema: CAPABILITY_SCHEMA_URL,
    schemaVersion: 1,
    id: opts.capabilityId ?? "wf.execute",
    version: opts.version ?? "1.0.0",
    status: opts.status ?? "experimental",
    tags: ["workflow", "dynamic"],
    description: "执行任意符合 aigc-workflow v1 协议的动态 WorkflowSpec DAG 工作流。",
    input: {
      type: "object",
      required: ["spec"],
      properties: {
        spec: {
          type: "object",
          additionalProperties: true,
          description: "完整的 WorkflowSpec v1 JSON 对象",
        },
        slots: {
          type: "object",
          additionalProperties: true,
          description: "可选：传给工作流插槽的键值映射",
        },
        onlyNodeId: {
          type: "string",
          minLength: 1,
          description: "可选：仅执行至指定节点及其祖先节点（单步调试）",
        },
        maxConcurrency: {
          type: "integer",
          minimum: 1,
          description: "可选：覆盖单条工作流内部最大并行节点数",
        },
        enabledCapabilityIds: {
          type: "array",
          items: { type: "string", minLength: 1 },
          description: "可选：覆盖本次运行允许路由的能力 ID 白名单",
        },
        llmOverrideId: {
          type: "string",
          minLength: 1,
          description: "内部字段：单次运行临时 LLM 覆写引用",
        },
      },
    },
    ...(scenarios ? { scenarios } : {}),
    execution: {
      driver: WORKFLOW_DRIVER_NAME,
      submit: {
        spec: "{{input.spec}}",
        slots: "{{input.slots?}}",
        onlyNodeId: "{{input.onlyNodeId?}}",
        maxConcurrency: "{{input.maxConcurrency?}}",
        enabledCapabilityIds: "{{input.enabledCapabilityIds?}}",
        llmOverrideId: "{{input.llmOverrideId?}}",
        ...(includeResume
          ? {
              resumeFrom: "{{input.resumeFrom?}}",
              acknowledgeUnknownNodeIds: "{{input.acknowledgeUnknownNodeIds?}}",
            }
          : {}),
      },
      poll: {
        runId: "{{remoteId}}",
        intervalMs: opts.poll?.intervalMs ?? 1500,
        backoff: opts.poll?.backoff ?? 1.2,
        maxIntervalMs: opts.poll?.maxIntervalMs ?? 5000,
      },
      cancel: { runId: "{{remoteId}}" },
    } as WorkflowDriverExecution,
    completion: defaultWorkflowCompletion(),
    output: defaultWorkflowOutputSchema(),
    errors: defaultWorkflowErrors(),
    policy: {
      idempotent: false,
      maxSubmitAttempts: 1,
      deadlineMs: opts.policy?.deadlineMs ?? 1_800_000,
      ...(opts.policy?.concurrency !== undefined ? { concurrency: opts.policy.concurrency } : {}),
      ...(opts.policy?.submitTimeoutMs !== undefined
        ? { submitTimeoutMs: opts.policy.submitTimeoutMs }
        : {}),
      ...(opts.policy?.pollTimeoutMs !== undefined
        ? { pollTimeoutMs: opts.policy.pollTimeoutMs }
        : {}),
      ...(opts.policy?.cancelTimeoutMs !== undefined
        ? { cancelTimeoutMs: opts.policy.cancelTimeoutMs }
        : {}),
    },
  };
}

/**
 * 便捷语法糖：将固化 `WorkflowSpec` 同步注册进 `engine.catalog` 与外层 `async-exec` Executor。
 */
export function registerWorkflowCapability(
  executor: { register(def: CapabilityDef): unknown },
  engine: { readonly catalog: WorkflowCatalog },
  spec: WorkflowSpec,
  opts?: WorkflowCapabilityOptions,
): CapabilityDef {
  engine.catalog.register(spec);
  const def = workflowToCapability(spec, opts);
  executor.register(def);
  return def;
}

/**
 * 创建面向 `@miragari/async-exec` 的 `x-workflow` Driver：
 * - `submit()`：前置校验 Spec 与槽位，非阻塞启动 DAG 并立刻返回 `runId` 作为 `remoteId`；
 * - `poll()`：按 `remoteId` 查询 `WorkflowRunStore` 快照并计算 `0..1` 进度与终态产物；
 * - `cancel()`：通过 `AbortController` 优雅中止在途工作流。
 */
export function createWorkflowDriver(opts: WorkflowDriverOptions): Driver {
  const dagRunner = opts.dagRunner ?? opts.engine?.[INTERNAL_DAG_RUNNER];
  if (!dagRunner) {
    throw new Error("createWorkflowDriver requires an engine created by createWorkflowEngine()");
  }
  const { onEvent } = opts;
  const mode: WorkflowEngineMode = opts.mode ?? "worker";
  const treatOrphanRunningAsUnknown = opts.treatOrphanRunningAsUnknown ?? true;
  const activeRuns = new Map<string, ActiveRunEntry>();
  /** 缓存尚未或无法落盘的终态兜底结果（例如引擎内部未捕获异常） */
  const crashedRuns = new Map<string, WorkflowPollBody>();

  return {
    name: WORKFLOW_DRIVER_NAME,

    validate(execution, { label, mode }) {
      const issues: string[] = [];
      const allowed = new Set(["driver", "submit", "poll", "cancel"]);
      for (const k of Object.keys(execution)) {
        if (!allowed.has(k)) {
          issues.push(`${label}: unknown key "${k}" (x-workflow supports: submit, poll, cancel)`);
        }
      }
      if (mode !== "poll") {
        issues.push(`${label}: x-workflow only supports completion.mode "poll"`);
      }

      const submit = execution.submit;
      if (!isPlainObject(submit)) {
        issues.push(`${label}.submit must be an object`);
      } else {
        const hasWorkflowId = submit.workflowId !== undefined;
        const hasSpec = submit.spec !== undefined;
        if (hasWorkflowId === hasSpec) {
          issues.push(`${label}.submit must specify exactly one of "workflowId" or "spec"`);
        }
        if (hasWorkflowId && (typeof submit.workflowId !== "string" || !submit.workflowId.trim())) {
          issues.push(`${label}.submit.workflowId must be a non-empty string`);
        }
        const allowedSubmit = new Set([
          "workflowId",
          "spec",
          "slots",
          "resumeFrom",
          "onlyNodeId",
          "acknowledgeUnknownNodeIds",
          "maxConcurrency",
          "enabledCapabilityIds",
          "llmOverrideId",
        ]);
        for (const k of Object.keys(submit)) {
          if (!allowedSubmit.has(k)) {
            issues.push(`${label}.submit: unknown key "${k}"`);
          }
        }
      }

      const poll = execution.poll;
      if (!isPlainObject(poll)) {
        issues.push(`${label}.poll must be an object`);
      } else {
        if (typeof poll.runId !== "string" || !poll.runId.trim()) {
          issues.push(`${label}.poll.runId must be a template string (e.g. "{{remoteId}}")`);
        }
        for (const numKey of ["intervalMs", "backoff", "maxIntervalMs"] as const) {
          const val = poll[numKey];
          if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val) || val <= 0)) {
            issues.push(`${label}.poll.${numKey} must be a positive number`);
          }
        }
        const allowedPoll = new Set(["runId", "intervalMs", "backoff", "maxIntervalMs"]);
        for (const k of Object.keys(poll)) {
          if (!allowedPoll.has(k)) {
            issues.push(`${label}.poll: unknown key "${k}"`);
          }
        }
      }

      if (execution.cancel !== undefined) {
        if (!isPlainObject(execution.cancel)) {
          issues.push(`${label}.cancel must be an object`);
        } else {
          if (typeof execution.cancel.runId !== "string" || !execution.cancel.runId.trim()) {
            issues.push(`${label}.cancel.runId must be a template string (e.g. "{{remoteId}}")`);
          }
          for (const k of Object.keys(execution.cancel)) {
            if (k !== "runId") {
              issues.push(`${label}.cancel: unknown key "${k}"`);
            }
          }
        }
      }

      return issues;
    },

    templates(execution, label): DriverTemplate[] {
      const out: DriverTemplate[] = [
        { where: `${label}.submit`, value: execution.submit, phase: "submit" },
      ];
      if (execution.poll !== undefined) {
        out.push({ where: `${label}.poll`, value: execution.poll, phase: "poll" });
      }
      if (execution.cancel !== undefined) {
        out.push({ where: `${label}.cancel`, value: execution.cancel, phase: "cancel" });
      }
      return out;
    },

    supportsCancel(execution) {
      return isPlainObject(execution.cancel);
    },

    pollTiming(execution): Partial<PollTiming> {
      if (!isPlainObject(execution.poll)) return {};
      const poll = execution.poll;
      return {
        ...(typeof poll.intervalMs === "number" ? { intervalMs: poll.intervalMs } : {}),
        ...(typeof poll.backoff === "number" ? { backoff: poll.backoff } : {}),
        ...(typeof poll.maxIntervalMs === "number" ? { maxIntervalMs: poll.maxIntervalMs } : {}),
      };
    },

    async submit(execution, ctx: DriverContext): Promise<SubmitResult> {
      if (ctx.signal.aborted) return { kind: "aborted" };

      const rendered = (await renderTemplate(execution.submit, ctx.template)) as
        | WorkflowDriverSubmitExecution
        | undefined;
      if (!isPlainObject(rendered)) {
        return {
          kind: "fatal",
          error: taskError("CONFIG", "x-workflow submit rendered to a non-object value", false),
        };
      }

      // 1. 解析 WorkflowSpec
      let spec: WorkflowSpec | undefined;
      if (rendered.spec !== undefined) {
        if (!isPlainObject(rendered.spec)) {
          return {
            kind: "rejected",
            retry: false,
            error: taskError("VALIDATION", "WorkflowSpec must be a plain object", false),
          };
        }
        spec = rendered.spec as unknown as WorkflowSpec;
      } else if (typeof rendered.workflowId === "string" && rendered.workflowId.trim()) {
        spec = opts.resolveWorkflow
          ? await opts.resolveWorkflow(rendered.workflowId)
          : dagRunner.catalog.get(rendered.workflowId);
        if (!spec) {
          return {
            kind: "fatal",
            error: taskError(
              "CONFIG",
              `Workflow "${rendered.workflowId}" is not registered in engine.catalog`,
              false,
            ),
          };
        }
      } else {
        return {
          kind: "fatal",
          error: taskError("CONFIG", "x-workflow submit requires either workflowId or spec", false),
        };
      }

      // 2. 前置静态图校验与槽位校验（失败立即 rejected，不产生幽灵 running 任务）
      const specCheck = validateWorkflowSpec(spec);
      if (!specCheck.valid) {
        return {
          kind: "rejected",
          retry: false,
          error: taskError(
            "VALIDATION",
            `Invalid WorkflowSpec "${spec.meta?.id ?? "unknown"}": ${specCheck.issues.join("; ")}`,
            false,
            { details: { issues: specCheck.issues } },
          ),
        };
      }

      const rawSlots = rendered.slots === undefined ? {} : rendered.slots;
      if (!isPlainObject(rawSlots)) {
        return {
          kind: "rejected",
          retry: false,
          error: taskError("VALIDATION", "Workflow slots must be an object", false),
        };
      }
      const slots = rawSlots as Record<string, SlotInputValue | undefined>;
      const slotCheck = resolveSlotInputs(spec, slots);
      if (!slotCheck.valid) {
        return {
          kind: "rejected",
          retry: false,
          error: taskError(
            "VALIDATION",
            `Invalid workflow slots: ${slotCheck.errors.join("; ") || slotCheck.missing.map((m) => m.question).join("; ")}`,
            false,
            { details: { missing: slotCheck.missing, errors: slotCheck.errors } },
          ),
        };
      }

      if (
        rendered.onlyNodeId !== undefined &&
        !spec.nodes.some((n) => n.id === rendered.onlyNodeId)
      ) {
        return {
          kind: "rejected",
          retry: false,
          error: taskError(
            "VALIDATION",
            `onlyNodeId "${rendered.onlyNodeId}" does not exist in workflow "${spec.meta.id}"`,
            false,
          ),
        };
      }

      const ackIds = Array.isArray(rendered.acknowledgeUnknownNodeIds)
        ? rendered.acknowledgeUnknownNodeIds.filter((x): x is string => typeof x === "string")
        : undefined;
      const enabledCaps = Array.isArray(rendered.enabledCapabilityIds)
        ? rendered.enabledCapabilityIds.filter((x): x is string => typeof x === "string")
        : undefined;
      const llmOverride =
        typeof rendered.llmOverrideId === "string" && rendered.llmOverrideId.trim()
          ? opts.consumeLlmOverride?.(rendered.llmOverrideId)
          : undefined;

      // 3. 启动执行：stateless 模式单步非阻塞推进；worker 模式后台跑完完整 DAG
      const runId = opts.makeRunId ? opts.makeRunId(ctx) : `wf_${ctx.taskId}`;

      if (mode === "stateless") {
        let startRes;
        try {
          startRes = await dagRunner.startRun(spec, {
            runId,
            slots,
            ...(ctx.scope ? { executionScope: ctx.scope } : {}),
            ...(enabledCaps ? { enabledCapabilityIds: enabledCaps } : {}),
            ...(llmOverride ? { llm: llmOverride } : {}),
            ...(typeof rendered.resumeFrom === "string" && rendered.resumeFrom.trim()
              ? { resumeFrom: rendered.resumeFrom }
              : {}),
            ...(typeof rendered.onlyNodeId === "string" && rendered.onlyNodeId.trim()
              ? { onlyNodeId: rendered.onlyNodeId }
              : {}),
            ...(ackIds?.length ? { acknowledgeUnknownNodeIds: ackIds } : {}),
            ...(typeof rendered.maxConcurrency === "number"
              ? { maxConcurrency: rendered.maxConcurrency }
              : {}),
            signal: ctx.signal,
            onEvent: (event) => {
              onEvent?.(runId, event, { taskId: ctx.taskId, workflowId: spec.meta.id });
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            kind: "rejected",
            retry: false,
            error: taskError("VALIDATION", ctx.redact(message), false),
          };
        }

        if (startRes.status === "need_input") {
          return {
            kind: "rejected",
            retry: false,
            error: taskError(
              "VALIDATION",
              `Invalid workflow slots: ${startRes.errors.join("; ") || startRes.missing.map((m) => m.question).join("; ")}`,
              false,
              { details: { missing: startRes.missing, errors: startRes.errors } },
            ),
          };
        }

        const body = { runId, workflowId: spec.meta.id, status: startRes.snapshot.status };
        return {
          kind: "accepted",
          reply: {
            status: 202,
            text: JSON.stringify(body),
            json: body,
          },
        };
      }

      const controller = new AbortController();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const entry: ActiveRunEntry = {
        controller,
        workflowId: spec.meta.id,
        fallbackBody: {
          runId,
          workflowId: spec.meta.id,
          status: "running",
          progress: 0,
          outputs: {},
          unknownNodeIds: [],
        },
        done,
      };
      activeRuns.set(runId, entry);
      crashedRuns.delete(runId);

      void dagRunner
        .runDag(spec, {
          runId,
          slots,
          ...(ctx.scope ? { executionScope: ctx.scope } : {}),
          ...(enabledCaps ? { enabledCapabilityIds: enabledCaps } : {}),
          ...(llmOverride ? { llm: llmOverride } : {}),
          ...(typeof rendered.resumeFrom === "string" && rendered.resumeFrom.trim()
            ? { resumeFrom: rendered.resumeFrom }
            : {}),
          ...(typeof rendered.onlyNodeId === "string" && rendered.onlyNodeId.trim()
            ? { onlyNodeId: rendered.onlyNodeId }
            : {}),
          ...(ackIds?.length ? { acknowledgeUnknownNodeIds: ackIds } : {}),
          ...(typeof rendered.maxConcurrency === "number"
            ? { maxConcurrency: rendered.maxConcurrency }
            : {}),
          signal: controller.signal,
          onEvent: (event) => {
            onEvent?.(runId, event, { taskId: ctx.taskId, workflowId: spec.meta.id });
          },
        })
        .then((res) => {
          if (res.status === "need_input") {
            crashedRuns.set(runId, {
              runId,
              workflowId: spec.meta.id,
              status: "failed",
              progress: 0,
              outputs: {},
              unknownNodeIds: [],
              error: {
                code: "NEED_INPUT",
                message:
                  res.errors.join("; ") || res.missing.map((m) => m.question).join("; "),
              },
            });
          }
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          crashedRuns.set(runId, {
            runId,
            workflowId: spec.meta.id,
            status: "failed",
            progress: 0,
            outputs: {},
            unknownNodeIds: [],
            error: {
              code: "WORKFLOW_EXECUTION_CRASH",
              message: ctx.redact(message),
            },
          });
        })
        .finally(() => {
          activeRuns.delete(runId);
          resolveDone();
        });

      const body = { runId, workflowId: spec.meta.id, status: "running" };
      return {
        kind: "accepted",
        reply: {
          status: 202,
          text: JSON.stringify(body),
          json: body,
        },
      };
    },

    async poll(execution, ctx: DriverContext): Promise<PollResult> {
      if (ctx.signal.aborted) return { kind: "aborted" };

      const rendered = (await renderTemplate(execution.poll, ctx.template)) as
        | { runId?: unknown }
        | undefined;
      if (!isPlainObject(rendered) || typeof rendered.runId !== "string" || !rendered.runId) {
        return {
          kind: "fatal",
          error: taskError("CONFIG", "x-workflow poll.runId rendered to an empty value", true),
        };
      }
      const runId = rendered.runId;

      if (mode === "stateless") {
        const current = await dagRunner.getRun(runId);
        const wfId = current?.workflowId ?? "";
        const res = await dagRunner.advanceRun(runId, {
          signal: ctx.signal,
          onEvent: (event) => {
            onEvent?.(runId, event, { taskId: ctx.taskId, workflowId: wfId });
          },
        });
        if (!res.snapshot) {
          return {
            kind: "fatal",
            error: taskError(
              "REMOTE_TASK_FAILED",
              `Workflow run "${runId}" was not found in WorkflowRunStore`,
              true,
            ),
          };
        }
        const body = formatWorkflowPollBody(res.snapshot);
        return {
          kind: "reply",
          reply: { status: 200, text: JSON.stringify(body), json: body },
        };
      }

      const crashed = crashedRuns.get(runId);
      if (crashed) {
        crashedRuns.delete(runId);
        return {
          kind: "reply",
          reply: { status: 200, text: JSON.stringify(crashed), json: crashed },
        };
      }

      const snapshot = await dagRunner.getRun(runId);
      const active = activeRuns.get(runId);

      // 首帧尚未完成第一次 runStore.saveRun，返回兜底 running 避免误判丢失
      if (!snapshot && active) {
        const body = active.fallbackBody;
        return {
          kind: "reply",
          reply: { status: 200, text: JSON.stringify(body), json: body },
        };
      }

      if (!snapshot) {
        return {
          kind: "fatal",
          error: taskError(
            "REMOTE_TASK_FAILED",
            `Workflow run "${runId}" was not found in WorkflowRunStore`,
            true,
          ),
        };
      }

      // 孤儿 running 检测：进程重启后旧运行已无内存句柄，直接转为 unknown 防双扣拦截
      if (snapshot.status === "running" && !active && treatOrphanRunningAsUnknown) {
        const orphanBody: WorkflowPollBody = {
          ...formatWorkflowPollBody(snapshot),
          status: "unknown",
          error: {
            code: "WORKFLOW_ORPHANED",
            message: `Workflow run "${runId}" was left in "running" state without an active worker (likely interrupted by process restart). Inspect WorkflowRunStore and resume via #resume scenario.`,
          },
        };
        return {
          kind: "reply",
          reply: { status: 200, text: JSON.stringify(orphanBody), json: orphanBody },
        };
      }

      const body = formatWorkflowPollBody(snapshot);
      return {
        kind: "reply",
        reply: { status: 200, text: JSON.stringify(body), json: body },
      };
    },

    async cancel(execution, ctx: DriverContext): Promise<boolean> {
      if (!isPlainObject(execution.cancel)) return false;
      const rendered = (await renderTemplate(execution.cancel, ctx.template)) as
        | { runId?: unknown }
        | undefined;
      if (!isPlainObject(rendered) || typeof rendered.runId !== "string" || !rendered.runId) {
        return false;
      }
      if (mode === "stateless") {
        const cancelled = await dagRunner.cancelRun(rendered.runId);
        return Boolean(cancelled);
      }
      const active = activeRuns.get(rendered.runId);
      if (!active) return false;
      active.controller.abort();
      await Promise.race([
        active.done,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 250);
        }),
      ]);
      return true;
    },
  };
}
