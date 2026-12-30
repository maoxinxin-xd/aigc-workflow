import { Executor, MemoryStore, isTerminal, } from "@miragari/async-exec/core";
import { createExecuteWorkflowCapability, createWorkflowDriver, defaultWorkflowCapabilityId, workflowToCapability, } from "./driver.js";
import { INTERNAL_DAG_RUNNER, createWorkflowDagRunner, } from "./runner.js";
const DEFAULT_POLL_TIMING = {
    intervalMs: 200,
    backoff: 1.25,
    maxIntervalMs: 2000,
};
const MAX_BUFFERED_EVENTS_PER_RUN = 1000;
const MAX_BUFFERED_CHANNELS = 200;
function hasObjectSlotValue(slots) {
    if (!slots)
        return false;
    for (const val of Object.values(slots)) {
        if (val === undefined)
            continue;
        if (typeof val === "string" || typeof val === "number" || typeof val === "boolean")
            continue;
        if (Array.isArray(val)) {
            if (val.some((item) => typeof item !== "string"))
                return true;
            continue;
        }
        if (typeof val === "object" && val !== null)
            return true;
    }
    return false;
}
/**
 * 创建统一收口于 `@miragari/async-exec` 的 AI-First AIGC 工作流引擎：
 * - 所有工作流执行均通过内置独立的外层 `Executor` + `x-workflow` Driver 完成；
 * - 自动隔离外层任务控制面与内层 `router` 所用原子执行器，避免嵌套并发槽死锁；
 * - 内置事件缓冲总线，支持 `submit` 后任意时刻 `subscribe(taskId)` 无损回放双层事件流。
 */
export function createWorkflowEngine(engineOpts) {
    const mode = engineOpts.mode ?? "worker";
    const dagRunner = createWorkflowDagRunner(engineOpts);
    const pollTiming = {
        intervalMs: engineOpts.poll?.intervalMs ?? DEFAULT_POLL_TIMING.intervalMs,
        backoff: engineOpts.poll?.backoff ?? DEFAULT_POLL_TIMING.backoff,
        maxIntervalMs: engineOpts.poll?.maxIntervalMs ?? DEFAULT_POLL_TIMING.maxIntervalMs,
    };
    const channels = new Map();
    const registeredCapIds = new Map();
    const llmOverrides = new Map();
    const toRunId = (taskOrRunId) => {
        if (channels.has(taskOrRunId))
            return taskOrRunId;
        if (taskOrRunId.startsWith("wf_"))
            return taskOrRunId;
        return `wf_${taskOrRunId}`;
    };
    const getOrCreateChannel = (runId) => {
        let ch = channels.get(runId);
        if (!ch) {
            ch = { events: [], listeners: new Set(), closed: false, touchedAt: Date.now() };
            channels.set(runId, ch);
        }
        ch.touchedAt = Date.now();
        return ch;
    };
    const pruneChannels = () => {
        if (channels.size <= MAX_BUFFERED_CHANNELS)
            return;
        const closedEntries = [...channels.entries()]
            .filter(([, ch]) => ch.closed && ch.listeners.size === 0)
            .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
        for (const [key] of closedEntries) {
            channels.delete(key);
            if (channels.size <= MAX_BUFFERED_CHANNELS)
                break;
        }
    };
    const publishEvent = (taskId, runId, workflowId, event) => {
        const ch = getOrCreateChannel(runId);
        const meta = { taskId, runId, workflowId };
        ch.events.push({ event, meta });
        if (ch.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
            ch.events.splice(0, ch.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
        }
        for (const listener of [...ch.listeners]) {
            try {
                listener(event, meta);
            }
            catch {
                // 单个订阅者异常不影响工作流执行与其他订阅者
            }
        }
        try {
            engineOpts.onEvent?.(runId, event, { taskId, workflowId });
        }
        catch {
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
    const registerWorkflow = (spec, opts) => {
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
    let startPromise = null;
    const ensureStarted = async () => {
        if (!startPromise) {
            startPromise = executor.start().catch((err) => {
                startPromise = null;
                throw err;
            });
        }
        await startPromise;
    };
    const subscribe = (taskOrRunId, listener, opts) => {
        const runId = toRunId(taskOrRunId);
        const ch = getOrCreateChannel(runId);
        const replay = opts?.replay ?? true;
        if (replay) {
            for (const item of ch.events) {
                try {
                    listener(item.event, item.meta);
                }
                catch {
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
    const submitInternal = async (specOrId, opts = {}, immediate) => {
        await ensureStarted();
        const resumeFromId = typeof opts.resumeFrom === "string"
            ? opts.resumeFrom.trim() || undefined
            : opts.resumeFrom?.runId;
        const isResume = Boolean(resumeFromId);
        let address;
        let params;
        const canUseRegisteredCapability = typeof specOrId === "string" &&
            !hasObjectSlotValue(opts.slots) &&
            opts.maxConcurrency === undefined &&
            opts.enabledCapabilityIds === undefined &&
            opts.llm === undefined &&
            (isResume || (!opts.onlyNodeId && !opts.acknowledgeUnknownNodeIds?.length));
        let llmOverrideId;
        if (canUseRegisteredCapability) {
            const spec = await dagRunner.resolveSpecAsync(specOrId, {
                ...(opts.executionScope ? { executionScope: opts.executionScope } : {}),
            });
            let capId = registeredCapIds.get(spec.meta.id);
            if (!capId) {
                const def = registerWorkflow(spec);
                capId = def.id;
            }
            else if (!executor.describe(`${capId}#run`)) {
                const def = registerWorkflow(spec, { capabilityId: capId });
                capId = def.id;
            }
            address = `${capId ?? defaultWorkflowCapabilityId(spec.meta.id)}#${isResume ? "resume" : "run"}`;
            params = {};
            if (opts.slots) {
                for (const [k, v] of Object.entries(opts.slots)) {
                    if (v !== undefined)
                        params[k] = v;
                }
            }
            if (resumeFromId)
                params.resumeFrom = resumeFromId;
            if (opts.onlyNodeId)
                params.onlyNodeId = opts.onlyNodeId;
            if (opts.acknowledgeUnknownNodeIds?.length) {
                params.acknowledgeUnknownNodeIds = opts.acknowledgeUnknownNodeIds;
            }
        }
        else {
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
        const submitOpts = opts.clientRequestId || opts.executionScope
            ? {
                ...(opts.clientRequestId ? { clientRequestId: opts.clientRequestId } : {}),
                ...(opts.executionScope ? { scope: opts.executionScope } : {}),
            }
            : undefined;
        let taskId;
        let task;
        try {
            if (immediate) {
                task = await executor.submitNow(address, params, submitOpts);
                taskId = task.id;
            }
            else {
                const res = await executor.submit(address, params, submitOpts);
                taskId = res.taskId;
                task = (await executor.get(taskId));
            }
        }
        catch (err) {
            if (llmOverrideId)
                llmOverrides.delete(llmOverrideId);
            throw err;
        }
        if (llmOverrideId && isTerminal(task.status))
            llmOverrides.delete(llmOverrideId);
        const runId = task.remoteId ?? `wf_${taskId}`;
        const snapshot = immediate ? await dagRunner.getRun(runId) : undefined;
        if (opts.onEvent && !isTerminal(task.status)) {
            const userListener = opts.onEvent;
            let unsub = null;
            const onTaskUpdate = (updated) => {
                if (updated.id === taskId && isTerminal(updated.status)) {
                    executor.off("update", onTaskUpdate);
                    unsub?.();
                }
            };
            unsub = subscribe(runId, (event) => {
                userListener(event);
                if (event.type === "run_done") {
                    executor.off("update", onTaskUpdate);
                    unsub?.();
                }
            }, { replay: true });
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
    const submit = (specOrId, opts) => submitInternal(specOrId, opts, false);
    const submitNow = (specOrId, opts) => submitInternal(specOrId, opts, true);
    const pollOnce = async (taskId, opts) => {
        await ensureStarted();
        const task = await executor.pollOnce(taskId, opts);
        if (!task)
            return undefined;
        const runId = task.remoteId ?? `wf_${task.id}`;
        const snapshot = await dagRunner.getRun(runId);
        return {
            task,
            ...(snapshot ? { snapshot } : {}),
        };
    };
    const sweepDueTasks = async (opts) => {
        await ensureStarted();
        return executor.sweepDueTasks(opts);
    };
    const getTask = async (taskId) => {
        const task = await executor.get(taskId);
        if (!task)
            return undefined;
        const runId = task.remoteId ?? `wf_${task.id}`;
        const snapshot = await dagRunner.getRun(runId);
        return {
            task,
            ...(snapshot ? { snapshot } : {}),
        };
    };
    const cancelTask = async (taskId) => {
        await ensureStarted();
        return executor.cancel(taskId);
    };
    const waitTask = async (taskId, opts = {}) => {
        await ensureStarted();
        const onAbort = () => {
            void cancelTask(taskId);
        };
        if (opts.signal) {
            if (opts.signal.aborted) {
                await cancelTask(taskId);
            }
            else {
                opts.signal.addEventListener("abort", onAbort, { once: true });
            }
        }
        try {
            const task = await executor.wait(taskId, opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined);
            if (!task)
                return undefined;
            const runId = task.remoteId ?? `wf_${task.id}`;
            const snapshot = await dagRunner.getRun(runId);
            return {
                task,
                ...(snapshot ? { snapshot } : {}),
            };
        }
        finally {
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
        async submitByIntent(specOrId, opts) {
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
