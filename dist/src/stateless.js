import { splitCapabilityAddress } from "./bundle-core.js";
import { safeAfterNode, safeRunFinished } from "./hooks.js";
import { extractRefs, interpolateTemplate, parseRef, resolveParsedRef, resolvePinnedTemplate, } from "./refs.js";
import { computeGraphHash, computeNodeSignatures, reconcileRunSnapshot } from "./signature.js";
import { resolveSlotInputs, validateWorkflowSpec } from "./validator.js";
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_STEPS_PER_ADVANCE = 8;
const MEDIA_KIND_LABELS = {
    image: "图片",
    video: "视频",
    audio: "音频",
    model3d: "3D 模型",
};
function toRouterAssetKind(kind) {
    if (kind === "video")
        return "video";
    if (kind === "audio")
        return "audio";
    return "image";
}
function makeRunId() {
    return crypto.randomUUID();
}
function messageOf(err) {
    return err instanceof Error ? err.message : String(err);
}
function isAbortError(err) {
    if (!err || typeof err !== "object")
        return false;
    return err.name === "AbortError";
}
/**
 * 为 worker 与 stateless 两种模式共用的 generate 节点准备逻辑：
 * 处理 pinned 模板解析、跨环境缺失降级策略（strictPin / node_pin_fallback）、资产绑定收集与动态路由请求构造。
 */
export function prepareGenerateAction(args) {
    const { node, ctx, strictPin, enabledCapabilityIds, checkCatalogAvailability, onEvent } = args;
    let pinFallback;
    let usePinned = Boolean(node.pinned);
    if (node.pinned) {
        const available = checkCatalogAvailability(node.pinned.address, enabledCapabilityIds);
        if (available === false) {
            const { capabilityId } = splitCapabilityAddress(node.pinned.address);
            const reason = `当前环境未注册或未授权 pinned 能力「${node.pinned.address}」（capabilityId=${capabilityId}）`;
            if (strictPin) {
                return {
                    kind: "error",
                    address: node.pinned.address,
                    error: {
                        code: "PINNED_CAPABILITY_MISSING",
                        message: `严格 pin 模式下节点「${node.title}」执行中止：${reason}`,
                    },
                };
            }
            if (!node.prompt || !node.prompt.trim()) {
                return {
                    kind: "error",
                    address: node.pinned.address,
                    error: {
                        code: "PINNED_CAPABILITY_MISSING",
                        message: `节点「${node.title}」的 ${reason}，且未配置自然语言 prompt，无法降级动态路由`,
                    },
                };
            }
            usePinned = false;
            pinFallback = { pinnedAddress: node.pinned.address, reason };
            onEvent?.({
                type: "node_pin_fallback",
                nodeId: node.id,
                pinnedAddress: node.pinned.address,
                reason,
            });
        }
    }
    if (usePinned && node.pinned) {
        const resolvedInput = resolvePinnedTemplate(node.pinned.inputTemplate, ctx);
        return {
            kind: "pinned",
            address: node.pinned.address,
            input: resolvedInput,
        };
    }
    const promptInterp = interpolateTemplate(node.prompt, ctx);
    const reqInterp = interpolateTemplate(node.requirements, ctx);
    const assetList = [];
    const seenKeys = new Set();
    const pushWorkflowAsset = (asset, roleHint) => {
        const key = `${asset.kind}:${asset.url}`;
        if (seenKeys.has(key))
            return;
        seenKeys.add(key);
        assetList.push({
            kind: toRouterAssetKind(asset.kind),
            url: asset.url,
            ...(roleHint || asset.label ? { roleHint: roleHint ?? asset.label } : {}),
            ...(asset.width ? { width: asset.width } : {}),
            ...(asset.height ? { height: asset.height } : {}),
            ...(asset.durationSec ? { durationSec: asset.durationSec } : {}),
            ...(asset.mimeType ? { mimeType: asset.mimeType } : {}),
            ...(asset.label ? { label: asset.label } : {}),
        });
    };
    for (const binding of node.assetBindings ?? []) {
        const refs = extractRefs(binding.source);
        for (const r of refs) {
            const parsed = parseRef(r);
            if (!parsed)
                throw new Error(`无效的 assetBinding 引用：${binding.source}`);
            const resolved = resolveParsedRef(parsed, ctx);
            if (resolved.kind !== "assets") {
                throw new Error(`assetBinding 引用 ${binding.source} 必须指向媒体资产`);
            }
            for (const a of resolved.assets ?? []) {
                pushWorkflowAsset(a, binding.roleHint ?? a.label ?? resolved.sourceLabel);
            }
        }
    }
    for (const item of [...promptInterp.collectedAssets, ...reqInterp.collectedAssets]) {
        pushWorkflowAsset(item.asset, item.roleHint);
    }
    const effectiveTarget = node.target &&
        (!pinFallback || checkCatalogAvailability(node.target, enabledCapabilityIds) !== false)
        ? node.target
        : undefined;
    const intentParts = [
        `目标生成模态：${MEDIA_KIND_LABELS[node.outputKind]}（${node.outputKind}）`,
        promptInterp.text.trim(),
        reqInterp.text.trim() ? `附加要求：${reqInterp.text.trim()}` : "",
    ].filter(Boolean);
    const routeHintParts = [
        !effectiveTarget
            ? `优先选择输出模态为 ${node.outputKind}（${MEDIA_KIND_LABELS[node.outputKind]}）的能力。`
            : "",
        node.routeHints ?? "",
    ].filter(Boolean);
    return {
        kind: "dynamic",
        ...(pinFallback ? { pinFallback } : {}),
        request: {
            intent: intentParts.join("\n"),
            prompt: promptInterp.text.trim(),
            ...(assetList.length ? { assets: assetList } : {}),
            ...(effectiveTarget ? { target: effectiveTarget } : {}),
            ...(routeHintParts.length ? { routeHints: routeHintParts.join(" ") } : {}),
            ...(node.compileHints ? { compileHints: node.compileHints } : {}),
            allowPromptRewrite: node.allowPromptRewrite ?? false,
            ...(node.allowFallback !== undefined ? { allowFallback: node.allowFallback } : {}),
            ...(node.waitTimeoutMs ? { waitTimeoutMs: node.waitTimeoutMs } : {}),
        },
    };
}
export function computeWorkflowOutputs(spec, ctx) {
    const outputs = {};
    for (const outDef of spec.outputs) {
        const refs = extractRefs(outDef.source);
        const parsed = refs[0] ? parseRef(refs[0]) : null;
        if (!parsed)
            continue;
        try {
            const val = resolveParsedRef(parsed, ctx);
            outputs[outDef.name] = {
                name: outDef.name,
                kind: outDef.kind,
                ...(outDef.description ? { description: outDef.description } : {}),
                ...(val.kind === "text" ? { text: val.text } : {}),
                ...(val.kind === "assets" && val.assets?.length
                    ? { asset: val.assets[0], assets: val.assets }
                    : {}),
            };
        }
        catch {
            // onlyNodeId 模式下部分下游尚未运行，忽略未生成的 output
        }
    }
    return outputs;
}
async function casSave(runStore, snapshot, expectedVersion) {
    if (typeof runStore.compareAndSaveRun === "function") {
        return await runStore.compareAndSaveRun(snapshot, expectedVersion);
    }
    snapshot.version = expectedVersion === 0 ? (snapshot.version ?? 1) : expectedVersion + 1;
    await runStore.saveRun(snapshot);
    return true;
}
export function createStatelessController(deps) {
    const { engineOpts, catalog, runStore, assetStore, extractors, hooks, defaultMaxConcurrency, resolveSpecAsync, executeLlmNode, checkCatalogAvailability, } = deps;
    const defaultLeaseMs = Math.max(1_000, engineOpts.leaseMs ?? DEFAULT_LEASE_MS);
    const defaultPollIntervalMs = Math.max(100, engineOpts.defaultPollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    async function persistGenerateResult(args) {
        const capId = args.address?.split("#")[0];
        const extracted = extractors.extract(args.task.result, args.node.outputKind, capId);
        const persisted = [];
        for (let i = 0; i < extracted.length; i++) {
            const stored = await assetStore.persist(extracted[i], {
                runId: args.runId,
                workflowId: args.workflowId,
                nodeId: args.node.id,
                index: i,
            });
            persisted.push(stored);
        }
        return {
            assets: persisted,
            raw: args.task.result,
        };
    }
    async function advanceRun(runId, opts = {}) {
        const leaseMs = Math.max(1_000, opts.leaseMs ?? defaultLeaseMs);
        const maxSteps = Math.max(1, opts.maxStepsPerAdvance ?? DEFAULT_MAX_STEPS_PER_ADVANCE);
        const completedNodes = [];
        const dispatchedNodes = [];
        const initial = await runStore.getRun(runId);
        if (!initial) {
            return { snapshot: undefined, advanced: false, completedNodes, dispatchedNodes };
        }
        if (initial.status !== "running") {
            return { snapshot: initial, advanced: false, completedNodes, dispatchedNodes };
        }
        const now = Date.now();
        if (!opts.force && initial.leaseUntil !== undefined && initial.leaseUntil > now) {
            return {
                snapshot: initial,
                advanced: false,
                skippedBecauseLeased: true,
                completedNodes,
                dispatchedNodes,
            };
        }
        // Step 1: 原子 CAS 抢占短租约，全集群同一时刻最多 1 个无状态实例推进该 runId
        let heldVersion = initial.version ?? 1;
        const snapshot = structuredClone(initial);
        snapshot.leaseUntil = now + leaseMs;
        snapshot.updatedAt = now;
        const acquired = await casSave(runStore, snapshot, heldVersion);
        if (!acquired) {
            const latest = await runStore.getRun(runId);
            return {
                snapshot: latest ?? initial,
                advanced: false,
                skippedBecauseLeased: true,
                completedNodes,
                dispatchedNodes,
            };
        }
        heldVersion = snapshot.version ?? heldVersion + 1;
        let leaseReleased = false;
        const checkpoint = async (keepLease = true) => {
            const ts = Date.now();
            snapshot.updatedAt = ts;
            snapshot.leaseUntil = keepLease ? ts + leaseMs : undefined;
            const ok = await casSave(runStore, snapshot, heldVersion);
            if (ok) {
                heldVersion = snapshot.version ?? heldVersion + 1;
                if (!keepLease)
                    leaseReleased = true;
            }
            return ok;
        };
        const finalizeAndReturn = async (finalStatus, error) => {
            snapshot.status = finalStatus;
            if (error)
                snapshot.error = error;
            snapshot.finishedAt = Date.now();
            snapshot.nextPollAt = undefined;
            for (const st of Object.values(snapshot.nodes)) {
                if (st.status === "queued" && finalStatus !== "succeeded") {
                    st.status = finalStatus === "paused" ? "paused" : "skipped";
                }
            }
            const savedFinal = await checkpoint(false);
            const snapCopy = structuredClone(snapshot);
            opts.onEvent?.({ type: "run_done", snapshot: snapCopy });
            if (savedFinal) {
                await safeRunFinished(hooks, {
                    runId,
                    workflowId: snapshot.workflowId,
                    snapshot: snapCopy,
                    reason: finalStatus === "paused" ? "cancel" : "finish",
                });
            }
            return {
                snapshot: snapCopy,
                advanced: true,
                completedNodes,
                dispatchedNodes,
            };
        };
        try {
            // Step 2: 恢复图快照与运行上下文（缺失 specSnapshot 时回源 resolveSpecAsync）
            const spec = snapshot.specSnapshot ??
                catalog.get(snapshot.workflowId) ??
                (await resolveSpecAsync(snapshot.workflowId, {
                    ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                }).catch(() => undefined));
            if (!spec) {
                return await finalizeAndReturn("failed", {
                    code: "SPEC_NOT_FOUND",
                    message: `无状态推进无法恢复工作流定义「${snapshot.workflowId}」：快照缺少 specSnapshot 且未在 catalog 注册`,
                });
            }
            const validation = validateWorkflowSpec(spec);
            if (!validation.valid || !validation.graph) {
                return await finalizeAndReturn("failed", {
                    code: "INVALID_SPEC",
                    message: `工作流静态校验失败：${validation.issues.join("; ")}`,
                });
            }
            const graph = validation.graph;
            const runConfig = snapshot.runConfig ?? {};
            const maxConc = Math.max(1, runConfig.maxConcurrency ?? defaultMaxConcurrency);
            const strictPin = runConfig.strictPin ?? Boolean(engineOpts.strictPin);
            let targetSet;
            if (runConfig.onlyNodeId) {
                if (!graph.nodes.has(runConfig.onlyNodeId)) {
                    return await finalizeAndReturn("failed", {
                        code: "INVALID_ONLY_NODE",
                        message: `onlyNodeId 指向的节点不存在：「${runConfig.onlyNodeId}」`,
                    });
                }
                targetSet = new Set([
                    runConfig.onlyNodeId,
                    ...(graph.ancestors.get(runConfig.onlyNodeId) ?? []),
                ]);
            }
            else {
                targetSet = new Set(graph.order);
            }
            const nodeOutputs = new Map();
            for (const [nid, st] of Object.entries(snapshot.nodes)) {
                if (st.status === "succeeded" && st.output) {
                    nodeOutputs.set(nid, st.output);
                }
            }
            const constantsByName = new Map((spec.constants ?? []).map((c) => [c.name, c]));
            const ctx = {
                spec,
                resolvedSlots: snapshot.resolvedSlots,
                constantsByName,
                nodeOutputs,
                nodesById: graph.nodes,
            };
            // Step 3: 防双扣崩溃检测（硬红线）
            // 若上一台 Pod 在写入 submitting: true 后、回写 taskId 前崩溃并致租约过期，严禁重提！
            for (const nodeId of graph.order) {
                if (!targetSet.has(nodeId))
                    continue;
                const st = snapshot.nodes[nodeId];
                if (!st)
                    continue;
                if (st.status === "running" && st.submitting === true && !st.taskId) {
                    st.status = "unknown";
                    st.submitting = false;
                    st.submissionUncertain = true;
                    st.finishedAt = Date.now();
                    st.error = {
                        code: "SUBMISSION_UNCERTAIN_CRASH",
                        message: `节点「${nodeId}」在向上游提交期间实例中断且尚未记录 taskId，为防止重复扣费已熔断为 unknown`,
                    };
                    opts.onEvent?.({ type: "node_unknown", nodeId, state: structuredClone(st) });
                    return await finalizeAndReturn("unknown", {
                        code: "SUBMISSION_UNCERTAIN_CRASH",
                        nodeId,
                        message: st.error.message,
                    });
                }
                // 非付费的 llm / start / end 节点若因上一实例中途退出停留在 running，可安全回退到 queued 重试
                if (st.status === "running" && st.type !== "generate" && !st.taskId) {
                    st.status = "queued";
                }
            }
            // Step 4: 懒轮询全部在途 generate 节点
            const suggestedPollTimes = [];
            const inFlightGenerateNodes = graph.order
                .filter((id) => targetSet.has(id))
                .map((id) => ({ node: graph.nodes.get(id), state: snapshot.nodes[id] }))
                .filter((item) => item.node.type === "generate" &&
                item.state?.status === "running" &&
                Boolean(item.state.taskId));
            if (inFlightGenerateNodes.length > 0) {
                const polledResults = await Promise.all(inFlightGenerateNodes.map(async ({ node, state }) => {
                    const task = await engineOpts.router.pollTask(state.taskId, {
                        ...(opts.force ? { force: true } : {}),
                    });
                    return { node, state, task };
                }));
                let halt = null;
                for (const { node, state, task } of polledResults) {
                    if (!task) {
                        state.status = "unknown";
                        state.submissionUncertain = true;
                        state.finishedAt = Date.now();
                        state.error = {
                            code: "TASK_NOT_FOUND",
                            message: `无法在底层执行器找到节点「${node.title}」的 taskId=${state.taskId}，为防双扣已熔断为 unknown`,
                        };
                        opts.onEvent?.({ type: "node_unknown", nodeId: node.id, state: structuredClone(state) });
                        halt = {
                            status: "unknown",
                            error: { code: "TASK_NOT_FOUND", nodeId: node.id, message: state.error.message },
                        };
                        continue;
                    }
                    if (task.status === "succeeded") {
                        const output = await persistGenerateResult({
                            task,
                            node,
                            address: state.address,
                            runId,
                            workflowId: spec.meta.id,
                        });
                        state.status = "succeeded";
                        state.submitting = false;
                        state.output = output;
                        state.finishedAt = Date.now();
                        if (state.startedAt !== undefined) {
                            state.durationMs = state.finishedAt - state.startedAt;
                        }
                        nodeOutputs.set(node.id, output);
                        completedNodes.push(node.id);
                        opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(state) });
                        await safeAfterNode(hooks, {
                            runId,
                            workflowId: spec.meta.id,
                            node,
                            state: structuredClone(state),
                            ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                        });
                        continue;
                    }
                    if (task.status === "unknown") {
                        state.status = "unknown";
                        state.submitting = false;
                        state.submissionUncertain = true;
                        state.finishedAt = Date.now();
                        state.error = {
                            code: task.error?.code ?? "EXECUTION_UNKNOWN",
                            message: task.error?.message ??
                                "上游执行状态不明（可能已扣费），已熔断工作流并保留 taskId，禁止自动重提交",
                        };
                        opts.onEvent?.({ type: "node_unknown", nodeId: node.id, state: structuredClone(state) });
                        await safeAfterNode(hooks, {
                            runId,
                            workflowId: spec.meta.id,
                            node,
                            state: structuredClone(state),
                            ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                        });
                        halt = {
                            status: "unknown",
                            error: {
                                code: state.error.code,
                                nodeId: node.id,
                                message: state.error.message,
                            },
                        };
                        continue;
                    }
                    if (task.status === "failed" || task.status === "cancelled") {
                        state.status = "failed";
                        state.submitting = false;
                        state.finishedAt = Date.now();
                        state.error = {
                            code: task.error?.code ?? (task.status === "cancelled" ? "TASK_CANCELLED" : "GENERATE_FAILED"),
                            message: task.error?.message ?? `节点「${node.title}」执行失败（${task.status}）`,
                        };
                        opts.onEvent?.({ type: "node_failed", nodeId: node.id, state: structuredClone(state) });
                        await safeAfterNode(hooks, {
                            runId,
                            workflowId: spec.meta.id,
                            node,
                            state: structuredClone(state),
                            ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                        });
                        if (!halt || halt.status !== "unknown") {
                            halt = {
                                status: "failed",
                                error: {
                                    code: state.error.code,
                                    nodeId: node.id,
                                    message: state.error.message,
                                },
                            };
                        }
                        continue;
                    }
                    // queued / running
                    const taskNextPollAt = task.nextPollAt;
                    if (typeof taskNextPollAt === "number") {
                        suggestedPollTimes.push(taskNextPollAt);
                    }
                }
                if (halt) {
                    return await finalizeAndReturn(halt.status, halt.error);
                }
                if (completedNodes.length > 0) {
                    const ok = await checkpoint(true);
                    if (!ok) {
                        return {
                            snapshot: (await runStore.getRun(runId)) ?? snapshot,
                            advanced: true,
                            completedNodes,
                            dispatchedNodes,
                        };
                    }
                }
            }
            // Step 5: 推进当前就绪节点（选项 A：单次 advanceRun 内连续推进就绪 start/llm/同步 generate/end 直至等待异步节点或达上限）
            let stepsTaken = 0;
            const stepAbort = new AbortController();
            const onExtAbort = () => stepAbort.abort(opts.signal?.reason ?? new Error("推进已中止"));
            if (opts.signal?.aborted) {
                onExtAbort();
            }
            else {
                opts.signal?.addEventListener("abort", onExtAbort, { once: true });
            }
            try {
                while (stepsTaken < maxSteps && !stepAbort.signal.aborted) {
                    const readyNodes = [];
                    for (const nodeId of graph.order) {
                        if (!targetSet.has(nodeId))
                            continue;
                        const st = snapshot.nodes[nodeId];
                        if (st?.status !== "queued")
                            continue;
                        const deps = graph.incoming.get(nodeId) ?? [];
                        const depsDone = deps.every((e) => snapshot.nodes[e.from]?.status === "succeeded");
                        if (depsDone) {
                            readyNodes.push(graph.nodes.get(nodeId));
                        }
                    }
                    if (readyNodes.length === 0)
                        break;
                    let progressedSync = false;
                    // 5a) 轻量节点 start / end 即时完成
                    for (const node of readyNodes) {
                        if (node.type !== "start" && node.type !== "end")
                            continue;
                        const t0 = Date.now();
                        const state = snapshot.nodes[node.id];
                        state.startedAt = t0;
                        opts.onEvent?.({ type: "node_start", nodeId: node.id, nodeType: node.type, title: node.id });
                        if (node.type === "start") {
                            const allSlotAssets = Object.values(snapshot.resolvedSlots).flatMap((s) => s.assets ?? []);
                            const out = { assets: allSlotAssets };
                            nodeOutputs.set(node.id, out);
                            state.output = out;
                        }
                        else {
                            snapshot.outputs = computeWorkflowOutputs(spec, ctx);
                            const allOutAssets = Object.values(snapshot.outputs).flatMap((o) => o.assets ?? []);
                            const out = { assets: allOutAssets };
                            nodeOutputs.set(node.id, out);
                            state.output = out;
                        }
                        state.status = "succeeded";
                        state.finishedAt = Date.now();
                        state.durationMs = state.finishedAt - t0;
                        completedNodes.push(node.id);
                        progressedSync = true;
                        opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(state) });
                        await safeAfterNode(hooks, {
                            runId,
                            workflowId: spec.meta.id,
                            node,
                            state: structuredClone(state),
                            ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                        });
                    }
                    // 5b) 就绪 llm 节点（按并发槽与步数上限并发执行）
                    const inFlightCountNow = () => Object.values(snapshot.nodes).filter((s) => s.status === "running").length;
                    const readyLlms = readyNodes.filter((n) => n.type === "llm");
                    if (readyLlms.length > 0 && stepsTaken < maxSteps) {
                        const slotsAvail = Math.max(1, maxConc - inFlightCountNow());
                        const budget = Math.min(readyLlms.length, slotsAvail, maxSteps - stepsTaken);
                        const candidateBatch = readyLlms.slice(0, budget);
                        const toRunBatch = [];
                        for (const node of candidateBatch) {
                            const st = snapshot.nodes[node.id];
                            const t0 = Date.now();
                            st.startedAt = t0;
                            opts.onEvent?.({
                                type: "node_start",
                                nodeId: node.id,
                                nodeType: "llm",
                                title: node.title,
                            });
                            if (hooks.beforeNode) {
                                const dec = await hooks.beforeNode({
                                    runId,
                                    workflowId: spec.meta.id,
                                    node,
                                    ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    resolvedSlots: snapshot.resolvedSlots,
                                    snapshot: structuredClone(snapshot),
                                });
                                if (dec?.abort) {
                                    st.status = "failed";
                                    st.finishedAt = Date.now();
                                    st.durationMs = st.finishedAt - t0;
                                    st.error = { code: dec.abort.code, message: dec.abort.message };
                                    opts.onEvent?.({ type: "node_failed", nodeId: node.id, state: structuredClone(st) });
                                    await safeAfterNode(hooks, {
                                        runId,
                                        workflowId: spec.meta.id,
                                        node,
                                        state: structuredClone(st),
                                        ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    });
                                    return await finalizeAndReturn("failed", {
                                        code: dec.abort.code,
                                        nodeId: node.id,
                                        message: dec.abort.message,
                                    });
                                }
                                if (dec?.skipWithOutput) {
                                    nodeOutputs.set(node.id, dec.skipWithOutput);
                                    st.output = dec.skipWithOutput;
                                    st.status = "succeeded";
                                    st.finishedAt = Date.now();
                                    st.durationMs = st.finishedAt - t0;
                                    completedNodes.push(node.id);
                                    progressedSync = true;
                                    stepsTaken += 1;
                                    opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(st) });
                                    await safeAfterNode(hooks, {
                                        runId,
                                        workflowId: spec.meta.id,
                                        node,
                                        state: structuredClone(st),
                                        ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    });
                                    continue;
                                }
                                st.status = "running";
                                toRunBatch.push({ node, llmOverride: dec?.llm ?? opts.llm });
                            }
                            else {
                                st.status = "running";
                                toRunBatch.push({ node, llmOverride: opts.llm });
                            }
                        }
                        if (toRunBatch.length > 0) {
                            const ok = await checkpoint(true);
                            if (!ok) {
                                return {
                                    snapshot: (await runStore.getRun(runId)) ?? snapshot,
                                    advanced: true,
                                    completedNodes,
                                    dispatchedNodes,
                                };
                            }
                            const llmResults = await Promise.all(toRunBatch.map(async ({ node, llmOverride }) => {
                                try {
                                    const res = await executeLlmNode(node, ctx, stepAbort.signal, llmOverride);
                                    return { node, ok: true, res };
                                }
                                catch (err) {
                                    return { node, ok: false, err };
                                }
                            }));
                            let llmFail = null;
                            let llmAborted = false;
                            for (const item of llmResults) {
                                const state = snapshot.nodes[item.node.id];
                                state.finishedAt = Date.now();
                                if (state.startedAt !== undefined) {
                                    state.durationMs = state.finishedAt - state.startedAt;
                                }
                                stepsTaken += 1;
                                if (item.ok) {
                                    nodeOutputs.set(item.node.id, item.res.output);
                                    state.output = item.res.output;
                                    state.llmUsage = item.res.usage;
                                    state.status = "succeeded";
                                    completedNodes.push(item.node.id);
                                    progressedSync = true;
                                    opts.onEvent?.({
                                        type: "llm_node_done",
                                        nodeId: item.node.id,
                                        usage: item.res.usage,
                                        fields: item.res.output.fields ? Object.keys(item.res.output.fields) : undefined,
                                    });
                                    opts.onEvent?.({
                                        type: "node_done",
                                        nodeId: item.node.id,
                                        state: structuredClone(state),
                                    });
                                    await safeAfterNode(hooks, {
                                        runId,
                                        workflowId: spec.meta.id,
                                        node: item.node,
                                        state: structuredClone(state),
                                        ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    });
                                }
                                else if (isAbortError(item.err) || stepAbort.signal.aborted) {
                                    state.status = "paused";
                                    llmAborted = true;
                                }
                                else {
                                    state.status = "failed";
                                    state.error = { code: "NODE_EXCEPTION", message: messageOf(item.err) };
                                    opts.onEvent?.({
                                        type: "node_failed",
                                        nodeId: item.node.id,
                                        state: structuredClone(state),
                                    });
                                    await safeAfterNode(hooks, {
                                        runId,
                                        workflowId: spec.meta.id,
                                        node: item.node,
                                        state: structuredClone(state),
                                        ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    });
                                    if (!llmFail) {
                                        llmFail = {
                                            code: "NODE_EXCEPTION",
                                            nodeId: item.node.id,
                                            message: state.error.message,
                                        };
                                    }
                                }
                            }
                            if (llmFail) {
                                return await finalizeAndReturn("failed", llmFail);
                            }
                            if (llmAborted) {
                                return await finalizeAndReturn("paused");
                            }
                        }
                        const okAfterLlm = await checkpoint(true);
                        if (!okAfterLlm) {
                            return {
                                snapshot: (await runStore.getRun(runId)) ?? snapshot,
                                advanced: true,
                                completedNodes,
                                dispatchedNodes,
                            };
                        }
                        // LLM 刚跑完，立即重算就绪集合（下游 generate/end 可能已解锁）
                        if (progressedSync)
                            continue;
                    }
                    // 5c) 就绪 generate 节点：先 CAS 落库 submitting: true，再非阻塞 dispatch / dispatchReplay
                    const readyGenerates = readyNodes.filter((n) => n.type === "generate");
                    if (readyGenerates.length > 0 && stepsTaken < maxSteps) {
                        const avail = Math.max(0, maxConc - inFlightCountNow());
                        const budget = Math.min(readyGenerates.length, avail, maxSteps - stepsTaken);
                        const batch = readyGenerates.slice(0, budget);
                        for (const node of batch) {
                            const state = snapshot.nodes[node.id];
                            const t0 = Date.now();
                            state.startedAt = t0;
                            opts.onEvent?.({
                                type: "node_start",
                                nodeId: node.id,
                                nodeType: "generate",
                                title: node.title,
                            });
                            let nodeExecScope = snapshot.executionScope;
                            let nodeLlm = opts.llm;
                            if (hooks.beforeNode) {
                                const dec = await hooks.beforeNode({
                                    runId,
                                    workflowId: spec.meta.id,
                                    node,
                                    ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    resolvedSlots: snapshot.resolvedSlots,
                                    snapshot: structuredClone(snapshot),
                                });
                                if (dec?.abort) {
                                    state.status = "failed";
                                    state.finishedAt = Date.now();
                                    state.durationMs = state.finishedAt - t0;
                                    state.error = { code: dec.abort.code, message: dec.abort.message };
                                    opts.onEvent?.({
                                        type: "node_failed",
                                        nodeId: node.id,
                                        state: structuredClone(state),
                                    });
                                    await safeAfterNode(hooks, {
                                        runId,
                                        workflowId: spec.meta.id,
                                        node,
                                        state: structuredClone(state),
                                        ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    });
                                    return await finalizeAndReturn("failed", {
                                        code: dec.abort.code,
                                        nodeId: node.id,
                                        message: dec.abort.message,
                                    });
                                }
                                if (dec?.skipWithOutput) {
                                    nodeOutputs.set(node.id, dec.skipWithOutput);
                                    state.output = dec.skipWithOutput;
                                    state.status = "succeeded";
                                    state.finishedAt = Date.now();
                                    state.durationMs = state.finishedAt - t0;
                                    completedNodes.push(node.id);
                                    progressedSync = true;
                                    stepsTaken += 1;
                                    opts.onEvent?.({
                                        type: "node_done",
                                        nodeId: node.id,
                                        state: structuredClone(state),
                                    });
                                    await safeAfterNode(hooks, {
                                        runId,
                                        workflowId: spec.meta.id,
                                        node,
                                        state: structuredClone(state),
                                        ...(snapshot.executionScope ? { executionScope: snapshot.executionScope } : {}),
                                    });
                                    const okSkip = await checkpoint(true);
                                    if (!okSkip) {
                                        return {
                                            snapshot: (await runStore.getRun(runId)) ?? snapshot,
                                            advanced: true,
                                            completedNodes,
                                            dispatchedNodes,
                                        };
                                    }
                                    continue;
                                }
                                if (dec?.executionScopePatch) {
                                    nodeExecScope = { ...(snapshot.executionScope ?? {}), ...dec.executionScopePatch };
                                }
                                if (dec?.llm) {
                                    nodeLlm = dec.llm;
                                }
                            }
                            let action;
                            try {
                                action = prepareGenerateAction({
                                    node,
                                    ctx,
                                    strictPin,
                                    enabledCapabilityIds: runConfig.enabledCapabilityIds,
                                    checkCatalogAvailability,
                                    onEvent: opts.onEvent,
                                });
                            }
                            catch (err) {
                                state.status = "failed";
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                state.error = { code: "NODE_PREPARE_FAILED", message: messageOf(err) };
                                opts.onEvent?.({
                                    type: "node_failed",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                return await finalizeAndReturn("failed", {
                                    code: state.error.code,
                                    nodeId: node.id,
                                    message: state.error.message,
                                });
                            }
                            if (action.kind === "error") {
                                state.status = "failed";
                                state.address = action.address;
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                state.error = action.error;
                                opts.onEvent?.({
                                    type: "node_failed",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                return await finalizeAndReturn("failed", {
                                    code: action.error.code,
                                    nodeId: node.id,
                                    message: action.error.message,
                                });
                            }
                            // 防双扣硬红线：调上游前必须先 CAS 写入 status="running" + submitting=true
                            state.status = "running";
                            state.submitting = true;
                            if (action.kind === "dynamic" && action.pinFallback) {
                                state.pinFallback = action.pinFallback;
                            }
                            const claimed = await checkpoint(true);
                            if (!claimed) {
                                return {
                                    snapshot: (await runStore.getRun(runId)) ?? snapshot,
                                    advanced: true,
                                    completedNodes,
                                    dispatchedNodes,
                                };
                            }
                            const clientRequestId = `${snapshot.runId}:${node.id}`;
                            stepsTaken += 1;
                            let dispatched;
                            try {
                                if (action.kind === "pinned") {
                                    dispatched = await engineOpts.router.dispatchReplay(action.address, action.input, {
                                        ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                                        clientRequestId,
                                        signal: stepAbort.signal,
                                        onEvent: (event) => {
                                            opts.onEvent?.({ type: "router_event", nodeId: node.id, event });
                                        },
                                    });
                                }
                                else {
                                    dispatched = await engineOpts.router.dispatch({
                                        ...action.request,
                                        ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                                        clientRequestId,
                                        ...(runConfig.enabledCapabilityIds
                                            ? { enabledCapabilityIds: runConfig.enabledCapabilityIds }
                                            : {}),
                                        ...(nodeLlm ? { llm: nodeLlm } : {}),
                                        signal: stepAbort.signal,
                                        onEvent: (event) => {
                                            opts.onEvent?.({ type: "router_event", nodeId: node.id, event });
                                        },
                                    });
                                }
                            }
                            catch (err) {
                                // 无法确认上游是否已接单扣费，保守熔断 unknown
                                state.status = "unknown";
                                state.submitting = false;
                                state.submissionUncertain = true;
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                state.error = {
                                    code: "DISPATCH_UNCERTAIN",
                                    message: `节点「${node.title}」提交异常（无法确认是否已扣费）：${messageOf(err)}`,
                                };
                                opts.onEvent?.({
                                    type: "node_unknown",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                return await finalizeAndReturn("unknown", {
                                    code: "DISPATCH_UNCERTAIN",
                                    nodeId: node.id,
                                    message: state.error.message,
                                });
                            }
                            if (dispatched.status === "need_input") {
                                const questions = dispatched.needInput?.missing.map((m) => m.question).join("；") ||
                                    "缺少必要参数";
                                state.status = "failed";
                                state.submitting = false;
                                state.address = dispatched.address;
                                state.routerTrace = dispatched.trace;
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                state.error = {
                                    code: "NODE_NEED_INPUT",
                                    message: `节点「${node.title}」缺少必要输入：${questions}`,
                                };
                                opts.onEvent?.({
                                    type: "node_failed",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                return await finalizeAndReturn("failed", {
                                    code: "NODE_NEED_INPUT",
                                    nodeId: node.id,
                                    message: state.error.message,
                                });
                            }
                            if (dispatched.status !== "submitted" || !dispatched.taskId) {
                                const errIssues = dispatched.error &&
                                    "issues" in dispatched.error &&
                                    Array.isArray(dispatched.error.issues)
                                    ? dispatched.error.issues
                                    : undefined;
                                state.status = "failed";
                                state.submitting = false;
                                state.address = dispatched.address;
                                state.routerTrace = dispatched.trace;
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                state.error = {
                                    code: dispatched.error?.code ?? "GENERATE_FAILED",
                                    message: dispatched.error?.message ?? `节点「${node.title}」派发失败`,
                                    ...(errIssues ? { issues: errIssues } : {}),
                                };
                                opts.onEvent?.({
                                    type: "node_failed",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                return await finalizeAndReturn("failed", {
                                    code: state.error.code,
                                    nodeId: node.id,
                                    message: state.error.message,
                                });
                            }
                            // 已安全拿到 taskId，立即清除 submitting 标记并回写
                            state.submitting = false;
                            state.taskId = dispatched.taskId;
                            state.address = dispatched.address;
                            state.compiledInput = dispatched.input;
                            state.routerTrace = dispatched.trace;
                            const immediateTask = dispatched.task;
                            if (immediateTask?.status === "succeeded") {
                                const output = await persistGenerateResult({
                                    task: immediateTask,
                                    node,
                                    address: state.address,
                                    runId,
                                    workflowId: spec.meta.id,
                                });
                                state.status = "succeeded";
                                state.output = output;
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                nodeOutputs.set(node.id, output);
                                completedNodes.push(node.id);
                                progressedSync = true;
                                opts.onEvent?.({
                                    type: "node_done",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                await safeAfterNode(hooks, {
                                    runId,
                                    workflowId: spec.meta.id,
                                    node,
                                    state: structuredClone(state),
                                    ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                                });
                            }
                            else if (immediateTask?.status === "unknown") {
                                state.status = "unknown";
                                state.submissionUncertain = true;
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                state.error = {
                                    code: immediateTask.error?.code ?? "EXECUTION_UNKNOWN",
                                    message: immediateTask.error?.message ??
                                        "上游执行状态不明（可能已扣费），已熔断工作流并保留 taskId，禁止自动重提交",
                                };
                                opts.onEvent?.({
                                    type: "node_unknown",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                await safeAfterNode(hooks, {
                                    runId,
                                    workflowId: spec.meta.id,
                                    node,
                                    state: structuredClone(state),
                                    ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                                });
                                return await finalizeAndReturn("unknown", {
                                    code: state.error.code,
                                    nodeId: node.id,
                                    message: state.error.message,
                                });
                            }
                            else if (immediateTask?.status === "failed" ||
                                immediateTask?.status === "cancelled") {
                                state.status = "failed";
                                state.finishedAt = Date.now();
                                state.durationMs = state.finishedAt - t0;
                                state.error = {
                                    code: immediateTask.error?.code ?? "GENERATE_FAILED",
                                    message: immediateTask.error?.message ??
                                        `节点「${node.title}」执行失败（${immediateTask.status}）`,
                                };
                                opts.onEvent?.({
                                    type: "node_failed",
                                    nodeId: node.id,
                                    state: structuredClone(state),
                                });
                                await safeAfterNode(hooks, {
                                    runId,
                                    workflowId: spec.meta.id,
                                    node,
                                    state: structuredClone(state),
                                    ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                                });
                                return await finalizeAndReturn("failed", {
                                    code: state.error.code,
                                    nodeId: node.id,
                                    message: state.error.message,
                                });
                            }
                            else {
                                // 异步任务已派发，立即记录并等待下次 poll / advanceRun
                                dispatchedNodes.push(node.id);
                                const immediateNextPollAt = immediateTask?.nextPollAt;
                                if (typeof immediateNextPollAt === "number") {
                                    suggestedPollTimes.push(immediateNextPollAt);
                                }
                            }
                            const okAfterGen = await checkpoint(true);
                            if (!okAfterGen) {
                                return {
                                    snapshot: (await runStore.getRun(runId)) ?? snapshot,
                                    advanced: true,
                                    completedNodes,
                                    dispatchedNodes,
                                };
                            }
                        }
                    }
                    if (!progressedSync)
                        break;
                }
            }
            finally {
                opts.signal?.removeEventListener("abort", onExtAbort);
            }
            // Step 6: 判定是否全部目标节点均已成功
            const allTargetSucceeded = [...targetSet].every((nid) => snapshot.nodes[nid]?.status === "succeeded");
            if (allTargetSucceeded) {
                snapshot.outputs = computeWorkflowOutputs(spec, ctx);
                return await finalizeAndReturn("succeeded");
            }
            // 还有未完成节点：计算下一次建议推进时间并释放租约
            const hasReadyQueued = graph.order.some((nid) => {
                if (!targetSet.has(nid))
                    return false;
                if (snapshot.nodes[nid]?.status !== "queued")
                    return false;
                const deps = graph.incoming.get(nid) ?? [];
                return deps.every((e) => snapshot.nodes[e.from]?.status === "succeeded");
            });
            const ts = Date.now();
            if (hasReadyQueued) {
                snapshot.nextPollAt = ts;
            }
            else if (suggestedPollTimes.length > 0) {
                snapshot.nextPollAt = Math.min(...suggestedPollTimes);
            }
            else {
                snapshot.nextPollAt = ts + defaultPollIntervalMs;
            }
            await checkpoint(false);
            return {
                snapshot: structuredClone(snapshot),
                advanced: true,
                completedNodes,
                dispatchedNodes,
            };
        }
        finally {
            if (!leaseReleased) {
                try {
                    snapshot.leaseUntil = undefined;
                    snapshot.updatedAt = Date.now();
                    await casSave(runStore, snapshot, heldVersion);
                }
                catch {
                    // 忽略异常退出后的兜底租约释放失败；租约到期后其余实例仍可安全接管
                }
            }
        }
    }
    async function startRun(specOrId, opts = {}) {
        const spec = await resolveSpecAsync(specOrId, {
            ...(opts.executionScope ? { executionScope: opts.executionScope } : {}),
        });
        const validation = validateWorkflowSpec(spec);
        if (!validation.valid || !validation.graph) {
            throw new Error(`工作流静态校验失败：\n- ${validation.issues.join("\n- ")}`);
        }
        const graph = validation.graph;
        const slotRes = resolveSlotInputs(spec, opts.slots ?? {});
        if (!slotRes.valid) {
            return {
                status: "need_input",
                missing: slotRes.missing,
                errors: slotRes.errors,
            };
        }
        const resolvedSlots = slotRes.resolved;
        opts.onEvent?.({ type: "slots_resolved", slots: resolvedSlots });
        const previousSnapshot = typeof opts.resumeFrom === "string"
            ? await runStore.getRun(opts.resumeFrom)
            : opts.resumeFrom;
        // 多租户缓存硬隔离
        if (previousSnapshot?.executionScope?.tenantId &&
            opts.executionScope?.tenantId &&
            previousSnapshot.executionScope.tenantId !== opts.executionScope.tenantId) {
            throw new Error(`跨租户 resumeFrom 被拒绝：历史运行「${previousSnapshot.runId}」归属租户「${previousSnapshot.executionScope.tenantId}」，当前请求租户为「${opts.executionScope.tenantId}」`);
        }
        const effectiveScope = opts.executionScope
            ? { ...opts.executionScope }
            : previousSnapshot?.executionScope
                ? { ...previousSnapshot.executionScope }
                : undefined;
        const signatures = computeNodeSignatures(spec, resolvedSlots);
        const reconciled = reconcileRunSnapshot(spec, resolvedSlots, previousSnapshot);
        const ackUnknown = new Set(opts.acknowledgeUnknownNodeIds ?? []);
        // 安全红线：未确认的 unknown / submissionUncertain 节点严格拦截
        for (const [nodeId, prevState] of Object.entries(reconciled)) {
            if ((prevState.status === "unknown" || prevState.submissionUncertain) &&
                !ackUnknown.has(nodeId)) {
                const now = Date.now();
                const blockedSnapshot = {
                    runId: opts.runId ?? previousSnapshot?.runId ?? makeRunId(),
                    workflowId: spec.meta.id,
                    workflowVersion: spec.meta.version,
                    graphHash: computeGraphHash(spec),
                    status: "unknown",
                    version: 1,
                    specSnapshot: structuredClone(spec),
                    ...(effectiveScope ? { executionScope: effectiveScope } : {}),
                    resolvedSlots,
                    nodes: reconciled,
                    outputs: {},
                    createdAt: previousSnapshot?.createdAt ?? now,
                    updatedAt: now,
                    error: {
                        code: "UNKNOWN_SUBMISSION_GUARD",
                        nodeId,
                        message: `节点「${nodeId}」上一次提交结果不明（taskId=${prevState.taskId ?? "unknown"}），为防止重复扣费已拦截自动重试。请人工确认结果后传入 acknowledgeUnknownNodeIds: ["${nodeId}"] 再继续。`,
                    },
                };
                await runStore.saveRun(blockedSnapshot);
                const snapCopy = structuredClone(blockedSnapshot);
                opts.onEvent?.({ type: "run_done", snapshot: snapCopy });
                await safeRunFinished(hooks, {
                    runId: blockedSnapshot.runId,
                    workflowId: blockedSnapshot.workflowId,
                    snapshot: snapCopy,
                    reason: "unknown_guard",
                });
                return {
                    status: "started",
                    snapshot: snapCopy,
                    advanced: false,
                    completedNodes: [],
                    dispatchedNodes: [],
                };
            }
            if (ackUnknown.has(nodeId) && prevState.status === "unknown") {
                delete reconciled[nodeId];
            }
        }
        let targetSet;
        if (opts.onlyNodeId) {
            if (!graph.nodes.has(opts.onlyNodeId)) {
                throw new Error(`onlyNodeId 指向的节点不存在：「${opts.onlyNodeId}」`);
            }
            targetSet = new Set([opts.onlyNodeId, ...(graph.ancestors.get(opts.onlyNodeId) ?? [])]);
        }
        else {
            targetSet = new Set(graph.order);
        }
        const now = Date.now();
        const runId = opts.runId ?? makeRunId();
        const runConfig = {
            ...(opts.onlyNodeId ? { onlyNodeId: opts.onlyNodeId } : {}),
            ...(opts.maxConcurrency !== undefined ? { maxConcurrency: opts.maxConcurrency } : {}),
            ...(opts.enabledCapabilityIds !== undefined
                ? { enabledCapabilityIds: [...opts.enabledCapabilityIds] }
                : {}),
            ...(engineOpts.strictPin ? { strictPin: true } : {}),
        };
        const snapshot = {
            runId,
            workflowId: spec.meta.id,
            workflowVersion: spec.meta.version,
            graphHash: computeGraphHash(spec),
            status: "running",
            version: 1,
            nextPollAt: now,
            specSnapshot: structuredClone(spec),
            ...(Object.keys(runConfig).length > 0 ? { runConfig } : {}),
            ...(effectiveScope ? { executionScope: effectiveScope } : {}),
            resolvedSlots,
            nodes: {},
            outputs: {},
            createdAt: now,
            updatedAt: now,
        };
        for (const nodeId of graph.order) {
            const node = graph.nodes.get(nodeId);
            const sig = signatures[nodeId] ?? "";
            const prev = reconciled[nodeId];
            if (!targetSet.has(nodeId)) {
                snapshot.nodes[nodeId] = prev ?? {
                    nodeId,
                    type: node.type,
                    signature: sig,
                    status: "skipped",
                };
                continue;
            }
            if (prev && prev.status === "succeeded" && nodeId !== opts.onlyNodeId) {
                snapshot.nodes[nodeId] = { ...prev, cached: true };
                opts.onEvent?.({ type: "node_cached", nodeId, signature: sig });
            }
            else {
                snapshot.nodes[nodeId] = {
                    nodeId,
                    type: node.type,
                    signature: sig,
                    status: "queued",
                };
            }
        }
        const created = await casSave(runStore, snapshot, 0);
        if (created) {
            opts.onEvent?.({ type: "run_start", runId, workflowId: spec.meta.id, order: graph.order });
        }
        if (opts.advanceImmediately === false) {
            const stored = (await runStore.getRun(runId)) ?? snapshot;
            return {
                status: "started",
                snapshot: structuredClone(stored),
                advanced: false,
                completedNodes: [],
                dispatchedNodes: [],
            };
        }
        const res = await advanceRun(runId, {
            ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}),
            ...(opts.maxStepsPerAdvance !== undefined
                ? { maxStepsPerAdvance: opts.maxStepsPerAdvance }
                : {}),
            ...(opts.llm ? { llm: opts.llm } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
            ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
        });
        return {
            status: "started",
            snapshot: res.snapshot ?? structuredClone(snapshot),
            advanced: res.advanced,
            completedNodes: res.completedNodes,
            dispatchedNodes: res.dispatchedNodes,
        };
    }
    async function sweepDueRuns(opts = {}) {
        const now = opts.now ?? Date.now();
        const limit = Math.max(1, opts.limit ?? 50);
        let dueRuns;
        if (typeof runStore.listDueRuns === "function") {
            dueRuns = await runStore.listDueRuns(now, limit);
        }
        else {
            const all = await runStore.listRuns();
            dueRuns = all
                .filter((r) => r.status === "running" &&
                (r.nextPollAt === undefined || r.nextPollAt <= now) &&
                (r.leaseUntil === undefined || r.leaseUntil <= now))
                .sort((a, b) => (a.nextPollAt ?? a.updatedAt) - (b.nextPollAt ?? b.updatedAt))
                .slice(0, limit);
        }
        const summary = {
            scanned: dueRuns.length,
            advanced: 0,
            completed: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            errors: [],
        };
        for (const run of dueRuns) {
            if (opts.signal?.aborted)
                break;
            try {
                const res = await advanceRun(run.runId, {
                    ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}),
                    ...(opts.maxStepsPerAdvance !== undefined
                        ? { maxStepsPerAdvance: opts.maxStepsPerAdvance }
                        : {}),
                    ...(opts.llm ? { llm: opts.llm } : {}),
                    ...(opts.signal ? { signal: opts.signal } : {}),
                    ...(opts.onEvent
                        ? { onEvent: (event) => opts.onEvent?.(run.runId, event) }
                        : {}),
                });
                if (!res.advanced) {
                    summary.skipped += 1;
                    continue;
                }
                summary.advanced += 1;
                if (res.snapshot?.status === "succeeded")
                    summary.completed += 1;
                else if (res.snapshot?.status === "failed")
                    summary.failed += 1;
                else if (res.snapshot?.status === "unknown")
                    summary.unknown += 1;
            }
            catch (err) {
                summary.errors.push({ runId: run.runId, message: messageOf(err) });
            }
        }
        return summary;
    }
    async function cancelRun(runId) {
        for (let attempt = 0; attempt < 3; attempt++) {
            const current = await runStore.getRun(runId);
            if (!current)
                return undefined;
            if (current.status !== "running")
                return current;
            // 级联取消在途内层 generate 任务
            const inFlightTaskIds = Object.values(current.nodes)
                .filter((n) => n.status === "running" && Boolean(n.taskId))
                .map((n) => n.taskId);
            await Promise.allSettled(inFlightTaskIds.map((tid) => engineOpts.router.cancelTask(tid)));
            const expectedVer = current.version ?? 1;
            const next = structuredClone(current);
            const now = Date.now();
            next.status = "paused";
            next.leaseUntil = undefined;
            next.nextPollAt = undefined;
            next.finishedAt = now;
            next.updatedAt = now;
            for (const st of Object.values(next.nodes)) {
                if (st.status === "running" || st.status === "queued") {
                    st.status = "paused";
                    st.submitting = false;
                    st.finishedAt = now;
                }
            }
            const saved = await casSave(runStore, next, expectedVer);
            if (saved) {
                await safeRunFinished(hooks, {
                    runId: next.runId,
                    workflowId: next.workflowId,
                    snapshot: structuredClone(next),
                    reason: "cancel",
                });
                return next;
            }
        }
        return await runStore.getRun(runId);
    }
    return {
        startRun,
        advanceRun,
        sweepDueRuns,
        cancelRun,
    };
}
