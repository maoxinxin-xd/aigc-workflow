import { extractJsonObject } from "@miragari/aigc-router";
import { fillSlots, WorkflowCatalog } from "./ai-contract.js";
import { ArtifactExtractorRegistry, PassthroughAssetStore } from "./artifact.js";
import { splitCapabilityAddress } from "./bundle-core.js";
import { normalizeWorkflowHooks, safeAfterNode, safeRunFinished } from "./hooks.js";
import { planWorkflow } from "./planner.js";
import { interpolateTemplate, } from "./refs.js";
import { computeGraphHash, computeNodeSignatures, reconcileRunSnapshot } from "./signature.js";
import { computeWorkflowOutputs, createStatelessController, prepareGenerateAction, } from "./stateless.js";
import { MemoryRunStore } from "./store.js";
import { resolveSlotInputs, validateWorkflowSpec } from "./validator.js";
/** 内部符号：供 x-workflow Driver 从 AigcWorkflowEngine 提取底层 DAG 内核，避免对外暴露绕过 async-exec 的裸跑入口 */
export const INTERNAL_DAG_RUNNER = Symbol("aigc-workflow.dagRunner");
function makeRunId() {
    return crypto.randomUUID();
}
function isAbortError(err) {
    if (!err || typeof err !== "object")
        return false;
    const name = err.name;
    return name === "AbortError";
}
function messageOf(err) {
    return err instanceof Error ? err.message : String(err);
}
/**
 * 将快照里某个已成功运行的 generate 节点固化为确定性 pinned 节点（0 LLM 成本重跑）。
 * 仅复制 spec 返回新对象，不修改原 spec。
 */
export function pinNodeFromSnapshot(spec, snapshot, nodeId) {
    const next = structuredClone(spec);
    const node = next.nodes.find((n) => n.id === nodeId);
    if (!node || node.type !== "generate") {
        throw new Error(`节点「${nodeId}」不是 generate 节点，无法 pin`);
    }
    const state = snapshot.nodes[nodeId];
    if (!state || state.status !== "succeeded" || !state.address || !state.compiledInput) {
        throw new Error(`快照中节点「${nodeId}」缺少已成功编译的 address / compiledInput，无法 pin`);
    }
    node.pinned = {
        address: state.address,
        inputTemplate: structuredClone(state.compiledInput),
    };
    return next;
}
export function createWorkflowDagRunner(engineOpts) {
    const catalog = new WorkflowCatalog(engineOpts.workflows);
    const runStore = engineOpts.runStore ?? new MemoryRunStore();
    const assetStore = engineOpts.assetStore ?? new PassthroughAssetStore();
    const extractors = new ArtifactExtractorRegistry(engineOpts.artifactExtractors);
    const hooks = normalizeWorkflowHooks(engineOpts.hooks);
    const defaultMaxConcurrency = Math.max(1, engineOpts.maxConcurrency ?? 4);
    const resolveSpec = (specOrId) => {
        if (typeof specOrId === "string") {
            const found = catalog.get(specOrId);
            if (!found)
                throw new Error(`未在 WorkflowCatalog 中找到工作流：「${specOrId}」`);
            return found;
        }
        return specOrId;
    };
    const resolveSpecAsync = async (specOrId, ctx) => {
        if (typeof specOrId !== "string")
            return specOrId;
        const inMem = catalog.get(specOrId);
        if (inMem)
            return inMem;
        if (engineOpts.resolveSpec) {
            const resolved = await engineOpts.resolveSpec(specOrId, ctx);
            if (resolved)
                return resolved;
        }
        if (engineOpts.libraryStore) {
            const stored = await engineOpts.libraryStore.getWorkflow(specOrId);
            if (stored)
                return stored;
        }
        throw new Error(`未在 WorkflowCatalog / libraryStore 中找到工作流：「${specOrId}」`);
    };
    async function executeLlmNode(node, ctx, signal, llmOverride) {
        const activeLlm = llmOverride ?? engineOpts.llm;
        const systemInterp = interpolateTemplate(node.system, ctx);
        const promptInterp = interpolateTemplate(node.prompt, ctx);
        const collectedImages = [...systemInterp.collectedAssets, ...promptInterp.collectedAssets]
            .filter((item) => item.asset.kind === "image")
            .map((item) => ({ url: item.asset.url, label: item.asset.label ?? item.roleHint }));
        const baseSystemParts = [];
        if (systemInterp.text.trim())
            baseSystemParts.push(systemInterp.text.trim());
        if (node.mode === "json") {
            baseSystemParts.push("你必须只返回一个严格合法的 JSON 对象，不要包含额外解释文本。");
            if (node.outputFields?.length) {
                const fieldDoc = node.outputFields
                    .map((f) => `- "${f.name}": ${f.description ?? "字符串值"}`)
                    .join("\n");
                baseSystemParts.push(`返回的 JSON 对象必须包含以下字段：\n${fieldDoc}`);
            }
        }
        const system = baseSystemParts.join("\n\n") || "你是专业、严谨的 AIGC 内容策划与提示词专家。";
        const textFallbackPrompt = collectedImages.length > 0
            ? `${promptInterp.text}\n\n（注：参考图片语义信息：${collectedImages
                .map((img, i) => `#${i + 1}:${img.label ?? "图片"}`)
                .join("、")}）`
            : promptInterp.text;
        const taskMeta = {
            kind: "llm_node",
            workflowId: ctx.spec.meta.id,
            nodeId: node.id,
            nodeTitle: node.title,
            mode: node.mode,
            ...(node.outputFields?.length
                ? { outputFields: node.outputFields.map((f) => f.name) }
                : {}),
        };
        const canVision = typeof activeLlm.completeWithImages === "function" &&
            activeLlm.supportsVision !== false;
        const runCall = async (messages, firstPrompt) => {
            if (collectedImages.length > 0 && messages.length === 1) {
                if (canVision && activeLlm.completeWithImages) {
                    try {
                        return await activeLlm.completeWithImages({
                            system,
                            prompt: firstPrompt,
                            images: collectedImages,
                            jsonMode: node.mode === "json",
                            temperature: node.temperature,
                            maxTokens: node.maxTokens,
                            signal,
                            task: taskMeta,
                        });
                    }
                    catch (err) {
                        if (isAbortError(err) || signal.aborted || node.requireVision) {
                            throw err;
                        }
                        // 上游 Vision 接口拒绝图片格式或拉取失败时，若非 requireVision，自动优雅降级为纯文本继续执行
                        return activeLlm.complete({
                            system,
                            messages: [{ role: "user", content: textFallbackPrompt }],
                            jsonMode: node.mode === "json",
                            temperature: node.temperature,
                            maxTokens: node.maxTokens,
                            signal,
                            task: taskMeta,
                        });
                    }
                }
                if (node.requireVision) {
                    throw new Error(`llm 节点「${node.title}」要求多模态看图（requireVision=true），但当前 LLM 未实现多模态能力`);
                }
            }
            return activeLlm.complete({
                system,
                messages,
                jsonMode: node.mode === "json",
                temperature: node.temperature,
                maxTokens: node.maxTokens,
                signal,
                task: taskMeta,
            });
        };
        const userPrompt = collectedImages.length > 0 && !canVision
            ? textFallbackPrompt
            : promptInterp.text;
        const messages = [{ role: "user", content: userPrompt }];
        if (node.mode === "text") {
            const resp = await runCall(messages, userPrompt);
            return {
                output: { text: resp.text.trim(), assets: [], raw: resp },
                usage: resp.usage,
            };
        }
        // mode === "json"：解析并校验 outputFields，失败自动纠错 1 次
        let lastError = "LLM 未返回合法 JSON 对象";
        for (let attempt = 1; attempt <= 2; attempt++) {
            const resp = await runCall(messages, userPrompt);
            const extracted = extractJsonObject(resp.text);
            if (!extracted.ok) {
                lastError = `LLM 输出无法解析为合法 JSON 对象：${extracted.error}`;
                messages.push({ role: "assistant", content: resp.text }, { role: "user", content: "输出不是合法 JSON，请严格只返回一个 JSON 对象。" });
                continue;
            }
            const parsed = extracted.value;
            const missingFields = (node.outputFields ?? [])
                .map((f) => f.name)
                .filter((key) => parsed[key] === undefined);
            if (missingFields.length > 0) {
                lastError = `LLM 返回的 JSON 缺少声明字段：${missingFields.join("、")}`;
                messages.push({ role: "assistant", content: resp.text }, {
                    role: "user",
                    content: `你的 JSON 缺少必填字段：${missingFields.join("、")}。请补齐后重新输出完整 JSON 对象。`,
                });
                continue;
            }
            return {
                output: {
                    text: JSON.stringify(parsed, null, 2),
                    fields: parsed,
                    assets: [],
                    raw: resp,
                },
                usage: resp.usage,
            };
        }
        throw new Error(`llm 节点「${node.title}」执行失败：${lastError}`);
    }
    const checkCatalogAvailability = (address, enabledCapabilityIds) => {
        const { capabilityId } = splitCapabilityAddress(address);
        if (enabledCapabilityIds && !enabledCapabilityIds.includes(capabilityId)) {
            return false;
        }
        const cat = engineOpts.router.catalog;
        if (!cat)
            return undefined;
        if (typeof cat.resolve === "function") {
            return Boolean(cat.resolve(address));
        }
        if (typeof cat.get === "function") {
            return Boolean(cat.get(capabilityId));
        }
        return undefined;
    };
    async function executeGenerateNode(node, ctx, runId, workflowId, signal, onEvent, runCtx) {
        const action = prepareGenerateAction({
            node,
            ctx,
            strictPin: Boolean(engineOpts.strictPin),
            enabledCapabilityIds: runCtx?.enabledCapabilityIds,
            checkCatalogAvailability,
            onEvent,
        });
        if (action.kind === "error") {
            return {
                status: "failed",
                address: action.address,
                error: action.error,
            };
        }
        const pinFallback = action.kind === "dynamic" ? action.pinFallback : undefined;
        let runResult;
        if (action.kind === "pinned") {
            runResult = await engineOpts.router.replay(action.address, action.input, {
                ...(node.waitTimeoutMs ? { waitTimeoutMs: node.waitTimeoutMs } : {}),
                ...(runCtx?.executionScope ? { executionScope: runCtx.executionScope } : {}),
                signal,
                onEvent: (event) => {
                    onEvent?.({ type: "router_event", nodeId: node.id, event });
                },
            });
        }
        else {
            runResult = await engineOpts.router.run({
                ...action.request,
                ...(runCtx?.executionScope ? { executionScope: runCtx.executionScope } : {}),
                ...(runCtx?.enabledCapabilityIds ? { enabledCapabilityIds: runCtx.enabledCapabilityIds } : {}),
                ...(runCtx?.llm ? { llm: runCtx.llm } : {}),
                signal,
                onEvent: (event) => {
                    onEvent?.({ type: "router_event", nodeId: node.id, event });
                },
            });
        }
        if (runResult.status === "unknown") {
            return {
                status: "unknown",
                address: runResult.address,
                taskId: runResult.taskId,
                compiledInput: runResult.input,
                ...(pinFallback ? { pinFallback } : {}),
                routerTrace: runResult.trace,
                error: {
                    code: runResult.error?.code ?? "EXECUTION_UNKNOWN",
                    message: runResult.error?.message ??
                        "上游执行状态不明（可能已扣费），已熔断工作流并保留 taskId，禁止自动重提交",
                },
            };
        }
        if (runResult.status === "need_input") {
            const questions = runResult.needInput?.missing.map((m) => m.question).join("；") || "缺少必要参数";
            return {
                status: "failed",
                address: runResult.address,
                ...(pinFallback ? { pinFallback } : {}),
                routerTrace: runResult.trace,
                error: {
                    code: "NODE_NEED_INPUT",
                    message: `节点「${node.title}」缺少必要输入：${questions}`,
                },
            };
        }
        if (runResult.status !== "succeeded") {
            const errIssues = runResult.error && "issues" in runResult.error && Array.isArray(runResult.error.issues)
                ? runResult.error.issues
                : undefined;
            return {
                status: "failed",
                address: runResult.address,
                taskId: runResult.taskId,
                ...(pinFallback ? { pinFallback } : {}),
                routerTrace: runResult.trace,
                error: {
                    code: runResult.error?.code ?? "GENERATE_FAILED",
                    message: runResult.error?.message ?? `节点「${node.title}」生成失败`,
                    ...(errIssues ? { issues: errIssues } : {}),
                },
            };
        }
        const capId = runResult.address?.split("#")[0];
        const extracted = extractors.extract(runResult.task?.result, node.outputKind, capId);
        const persisted = [];
        for (let i = 0; i < extracted.length; i++) {
            const stored = await assetStore.persist(extracted[i], {
                runId,
                workflowId,
                nodeId: node.id,
                index: i,
            });
            persisted.push(stored);
        }
        return {
            status: "succeeded",
            address: runResult.address,
            taskId: runResult.taskId,
            compiledInput: runResult.input,
            ...(pinFallback ? { pinFallback } : {}),
            routerTrace: runResult.trace,
            output: {
                assets: persisted,
                raw: runResult.task?.result,
            },
        };
    }
    async function runWorkflow(specOrId, opts = {}) {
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
        // 多租户缓存硬隔离：禁止租户 B 通过 resumeFrom 复用租户 A 的私有节点产物缓存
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
        // 安全红线：如果存在未确认的 unknown / submissionUncertain 节点，绝不静默重跑！
        for (const [nodeId, prevState] of Object.entries(reconciled)) {
            if ((prevState.status === "unknown" || prevState.submissionUncertain) && !ackUnknown.has(nodeId)) {
                const now = Date.now();
                const blockedSnapshot = {
                    runId: opts.runId ?? previousSnapshot?.runId ?? makeRunId(),
                    workflowId: spec.meta.id,
                    workflowVersion: spec.meta.version,
                    graphHash: computeGraphHash(spec),
                    status: "unknown",
                    ...(effectiveScope ? { executionScope: effectiveScope } : {}),
                    resolvedSlots,
                    nodes: reconciled,
                    outputs: {},
                    createdAt: previousSnapshot?.createdAt ?? now,
                    updatedAt: now,
                    error: {
                        code: "UNKNOWN_SUBMISSION_GUARD",
                        nodeId,
                        message: `节点「${nodeId}」上一次提交结果不明（taskId=${prevState.taskId ?? "unknown"}），为防止重复扣费已拦截自动重试。请核实上游状态后再决定是否传 acknowledgeUnknownNodeIds 放行。`,
                    },
                };
                await runStore.saveRun(blockedSnapshot);
                opts.onEvent?.({ type: "run_done", snapshot: blockedSnapshot });
                return { status: "unknown", snapshot: blockedSnapshot };
            }
            if (ackUnknown.has(nodeId) && (prevState.status === "unknown" || prevState.submissionUncertain)) {
                delete reconciled[nodeId];
            }
        }
        // 确定本次要执行的节点子集（支持 onlyNodeId 单步调试）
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
        const snapshot = {
            runId,
            workflowId: spec.meta.id,
            workflowVersion: spec.meta.version,
            graphHash: computeGraphHash(spec),
            status: "running",
            ...(effectiveScope ? { executionScope: effectiveScope } : {}),
            resolvedSlots,
            nodes: {},
            outputs: {},
            createdAt: now,
            updatedAt: now,
        };
        const nodeOutputs = new Map();
        const constantsByName = new Map((spec.constants ?? []).map((c) => [c.name, c]));
        // 初始化各节点状态与缓存复用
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
                if (prev.output)
                    nodeOutputs.set(nodeId, prev.output);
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
        const persist = async () => {
            snapshot.updatedAt = Date.now();
            await runStore.saveRun(snapshot);
        };
        opts.onEvent?.({ type: "run_start", runId, workflowId: spec.meta.id, order: graph.order });
        await persist();
        const internalAbort = new AbortController();
        const onExternalAbort = () => internalAbort.abort(opts.signal?.reason ?? new Error("工作流已取消"));
        if (opts.signal?.aborted) {
            onExternalAbort();
        }
        else {
            opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
        }
        const ctx = {
            spec,
            resolvedSlots,
            constantsByName,
            nodeOutputs,
            nodesById: graph.nodes,
        };
        const maxConc = Math.max(1, opts.maxConcurrency ?? defaultMaxConcurrency);
        const inFlight = new Set();
        let haltStatus = null;
        let haltError;
        const markEndOutputs = () => {
            snapshot.outputs = computeWorkflowOutputs(spec, ctx);
        };
        const runNode = async (node) => {
            const t0 = Date.now();
            const state = snapshot.nodes[node.id];
            state.status = "running";
            state.startedAt = t0;
            const title = "title" in node ? node.title : node.id;
            opts.onEvent?.({ type: "node_start", nodeId: node.id, nodeType: node.type, title });
            await persist();
            try {
                if (internalAbort.signal.aborted) {
                    state.status = "paused";
                    state.finishedAt = Date.now();
                    state.durationMs = state.finishedAt - t0;
                    await persist();
                    return;
                }
                if (node.type === "start") {
                    const allSlotAssets = Object.values(resolvedSlots).flatMap((s) => s.assets ?? []);
                    const startOut = { assets: allSlotAssets };
                    nodeOutputs.set(node.id, startOut);
                    state.output = startOut;
                    state.status = "succeeded";
                    state.finishedAt = Date.now();
                    state.durationMs = state.finishedAt - t0;
                    opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(state) });
                    await persist();
                    await safeAfterNode(hooks, {
                        runId,
                        workflowId: spec.meta.id,
                        node,
                        state: structuredClone(state),
                        ...(effectiveScope ? { executionScope: effectiveScope } : {}),
                    });
                    return;
                }
                if (node.type === "end") {
                    markEndOutputs();
                    const allOutAssets = Object.values(snapshot.outputs).flatMap((o) => o.assets ?? []);
                    const endOut = { assets: allOutAssets };
                    nodeOutputs.set(node.id, endOut);
                    state.output = endOut;
                    state.status = "succeeded";
                    state.finishedAt = Date.now();
                    state.durationMs = state.finishedAt - t0;
                    opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(state) });
                    await persist();
                    await safeAfterNode(hooks, {
                        runId,
                        workflowId: spec.meta.id,
                        node,
                        state: structuredClone(state),
                        ...(effectiveScope ? { executionScope: effectiveScope } : {}),
                    });
                    return;
                }
                let nodeExecScope = effectiveScope;
                let nodeLlm = opts.llm;
                if (hooks.beforeNode) {
                    const dec = await hooks.beforeNode({
                        runId,
                        workflowId: spec.meta.id,
                        node,
                        ...(effectiveScope ? { executionScope: effectiveScope } : {}),
                        resolvedSlots,
                        snapshot: structuredClone(snapshot),
                    });
                    if (dec?.abort) {
                        state.status = "failed";
                        state.finishedAt = Date.now();
                        state.durationMs = state.finishedAt - t0;
                        state.error = { code: dec.abort.code, message: dec.abort.message };
                        if (!haltStatus) {
                            haltStatus = "failed";
                            haltError = { code: dec.abort.code, message: dec.abort.message, nodeId: node.id };
                        }
                        opts.onEvent?.({ type: "node_failed", nodeId: node.id, state: structuredClone(state) });
                        internalAbort.abort(new Error(dec.abort.message));
                        await persist();
                        await safeAfterNode(hooks, {
                            runId,
                            workflowId: spec.meta.id,
                            node,
                            state: structuredClone(state),
                            ...(effectiveScope ? { executionScope: effectiveScope } : {}),
                        });
                        return;
                    }
                    if (dec?.skipWithOutput) {
                        nodeOutputs.set(node.id, dec.skipWithOutput);
                        state.output = dec.skipWithOutput;
                        state.status = "succeeded";
                        state.finishedAt = Date.now();
                        state.durationMs = state.finishedAt - t0;
                        opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(state) });
                        await persist();
                        await safeAfterNode(hooks, {
                            runId,
                            workflowId: spec.meta.id,
                            node,
                            state: structuredClone(state),
                            ...(effectiveScope ? { executionScope: effectiveScope } : {}),
                        });
                        return;
                    }
                    if (dec?.executionScopePatch) {
                        nodeExecScope = { ...(effectiveScope ?? {}), ...dec.executionScopePatch };
                    }
                    if (dec?.llm) {
                        nodeLlm = dec.llm;
                    }
                }
                if (node.type === "llm") {
                    const res = await executeLlmNode(node, ctx, internalAbort.signal, nodeLlm);
                    nodeOutputs.set(node.id, res.output);
                    state.output = res.output;
                    state.llmUsage = res.usage;
                    state.status = "succeeded";
                    state.finishedAt = Date.now();
                    state.durationMs = state.finishedAt - t0;
                    opts.onEvent?.({
                        type: "llm_node_done",
                        nodeId: node.id,
                        usage: res.usage,
                        fields: res.output.fields ? Object.keys(res.output.fields) : undefined,
                    });
                    opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(state) });
                    await persist();
                    await safeAfterNode(hooks, {
                        runId,
                        workflowId: spec.meta.id,
                        node,
                        state: structuredClone(state),
                        ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                    });
                    return;
                }
                // generate node -> aigc-router
                const genRes = await executeGenerateNode(node, ctx, runId, spec.meta.id, internalAbort.signal, opts.onEvent, {
                    ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                    ...(opts.enabledCapabilityIds ? { enabledCapabilityIds: opts.enabledCapabilityIds } : {}),
                    ...(nodeLlm ? { llm: nodeLlm } : {}),
                });
                state.address = genRes.address;
                state.taskId = genRes.taskId;
                state.compiledInput = genRes.compiledInput;
                state.pinFallback = genRes.pinFallback;
                state.routerTrace = genRes.routerTrace;
                state.finishedAt = Date.now();
                state.durationMs = state.finishedAt - t0;
                if (genRes.status === "succeeded" && genRes.output) {
                    nodeOutputs.set(node.id, genRes.output);
                    state.output = genRes.output;
                    state.status = "succeeded";
                    opts.onEvent?.({ type: "node_done", nodeId: node.id, state: structuredClone(state) });
                    await persist();
                    await safeAfterNode(hooks, {
                        runId,
                        workflowId: spec.meta.id,
                        node,
                        state: structuredClone(state),
                        ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                    });
                    return;
                }
                if (genRes.status === "unknown") {
                    state.status = "unknown";
                    state.submissionUncertain = true;
                    state.error = genRes.error;
                    haltStatus = "unknown";
                    haltError = {
                        code: genRes.error?.code ?? "EXECUTION_UNKNOWN",
                        message: genRes.error?.message ?? `节点「${node.title}」执行状态不明`,
                        nodeId: node.id,
                    };
                    opts.onEvent?.({ type: "node_unknown", nodeId: node.id, state: structuredClone(state) });
                    internalAbort.abort(new Error("遇到 unknown 节点，触发防双扣熔断"));
                    await persist();
                    await safeAfterNode(hooks, {
                        runId,
                        workflowId: spec.meta.id,
                        node,
                        state: structuredClone(state),
                        ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                    });
                    return;
                }
                state.status = "failed";
                state.error = genRes.error;
                if (!haltStatus) {
                    haltStatus = "failed";
                    haltError = {
                        code: genRes.error?.code ?? "NODE_FAILED",
                        message: genRes.error?.message ?? `节点「${node.title}」执行失败`,
                        nodeId: node.id,
                    };
                }
                opts.onEvent?.({ type: "node_failed", nodeId: node.id, state: structuredClone(state) });
                internalAbort.abort(new Error(state.error?.message ?? "节点执行失败"));
                await persist();
                await safeAfterNode(hooks, {
                    runId,
                    workflowId: spec.meta.id,
                    node,
                    state: structuredClone(state),
                    ...(nodeExecScope ? { executionScope: nodeExecScope } : {}),
                });
            }
            catch (err) {
                state.finishedAt = Date.now();
                state.durationMs = state.finishedAt - t0;
                if (isAbortError(err) || internalAbort.signal.aborted) {
                    state.status = "paused";
                    if (!haltStatus)
                        haltStatus = "paused";
                    await persist();
                    return;
                }
                state.status = "failed";
                state.error = { code: "NODE_EXCEPTION", message: messageOf(err) };
                if (!haltStatus) {
                    haltStatus = "failed";
                    haltError = { code: "NODE_EXCEPTION", message: messageOf(err), nodeId: node.id };
                }
                opts.onEvent?.({ type: "node_failed", nodeId: node.id, state: structuredClone(state) });
                internalAbort.abort(err);
                await persist();
            }
        };
        try {
            // DAG 拓扑并发调度主循环
            while (true) {
                if (haltStatus || internalAbort.signal.aborted) {
                    if (inFlight.size > 0)
                        await Promise.allSettled([...inFlight]);
                    break;
                }
                const readyNodes = [];
                let hasPending = false;
                for (const nodeId of graph.order) {
                    if (!targetSet.has(nodeId))
                        continue;
                    const st = snapshot.nodes[nodeId].status;
                    if (st === "queued") {
                        hasPending = true;
                        const deps = graph.incoming.get(nodeId) ?? [];
                        const depsDone = deps.every((e) => snapshot.nodes[e.from]?.status === "succeeded");
                        if (depsDone) {
                            readyNodes.push(graph.nodes.get(nodeId));
                        }
                    }
                    else if (st === "running") {
                        hasPending = true;
                    }
                }
                for (const node of readyNodes) {
                    if (inFlight.size >= maxConc)
                        break;
                    // 防止下一次循环重复调度
                    snapshot.nodes[node.id].status = "running";
                    const p = runNode(node).finally(() => {
                        inFlight.delete(p);
                    });
                    inFlight.add(p);
                }
                if (!hasPending && inFlight.size === 0) {
                    break;
                }
                if (inFlight.size === 0) {
                    // 无运行中任务但仍有 queued（通常因上游失败或暂停）
                    break;
                }
                await Promise.race([...inFlight]);
            }
        }
        finally {
            opts.signal?.removeEventListener("abort", onExternalAbort);
        }
        // 收尾状态汇总
        if (haltStatus) {
            snapshot.status = haltStatus;
            if (haltError)
                snapshot.error = haltError;
        }
        else if (opts.signal?.aborted) {
            snapshot.status = "paused";
        }
        else {
            snapshot.status = "succeeded";
            if (opts.onlyNodeId) {
                markEndOutputs();
            }
        }
        for (const nodeId of graph.order) {
            if (snapshot.nodes[nodeId].status === "queued" && snapshot.status !== "succeeded") {
                snapshot.nodes[nodeId].status = snapshot.status === "paused" ? "paused" : "skipped";
            }
        }
        snapshot.finishedAt = Date.now();
        await persist();
        const finalSnap = structuredClone(snapshot);
        opts.onEvent?.({ type: "run_done", snapshot: finalSnap });
        await safeRunFinished(hooks, {
            runId,
            workflowId: spec.meta.id,
            snapshot: finalSnap,
            reason: snapshot.status === "paused" ? "cancel" : "finish",
        });
        return {
            status: snapshot.status,
            snapshot: finalSnap,
        };
    }
    const stateless = createStatelessController({
        engineOpts,
        catalog,
        runStore,
        assetStore,
        extractors,
        hooks,
        defaultMaxConcurrency,
        resolveSpecAsync,
        executeLlmNode,
        checkCatalogAvailability,
    });
    return {
        catalog,
        extractors,
        resolveSpec,
        resolveSpecAsync,
        async plan(opts) {
            return planWorkflow({
                ...opts,
                llm: opts.llm ?? engineOpts.llm,
                capabilityCatalog: opts.capabilityCatalog ?? engineOpts.router.catalog,
            });
        },
        async fillSlots(specOrId, opts) {
            const spec = await resolveSpecAsync(specOrId);
            return fillSlots({
                spec,
                llm: opts.llm ?? engineOpts.llm,
                intent: opts.intent,
                assets: opts.assets,
                existingSlots: opts.existingSlots,
                signal: opts.signal,
                onEvent: opts.onEvent,
            });
        },
        runDag: runWorkflow,
        startRun: stateless.startRun,
        advanceRun: stateless.advanceRun,
        sweepDueRuns: stateless.sweepDueRuns,
        cancelRun: stateless.cancelRun,
        async getRun(runId) {
            return runStore.getRun(runId);
        },
        async listRuns(workflowId, filter) {
            return runStore.listRuns(workflowId, filter);
        },
    };
}
