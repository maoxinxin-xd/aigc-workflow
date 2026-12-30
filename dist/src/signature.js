function stableStringify(value) {
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(",")}]`;
    }
    if (value && typeof value === "object") {
        return `{${Object.entries(value)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}
function fastHash(input) {
    let h1 = 2166136261;
    let h2 = 5381;
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 16777619);
        h2 = Math.imul(h2, 33) ^ code;
    }
    return `${(h1 >>> 0).toString(16).padStart(8, "0")}-${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}
/** 剥离纯展示字段（title / ui / description），只保留影响执行结果的实质字段 */
function executionProjection(node) {
    if (node.type === "start") {
        return { id: node.id, type: "start" };
    }
    if (node.type === "end") {
        return { id: node.id, type: "end" };
    }
    if (node.type === "llm") {
        return {
            id: node.id,
            type: "llm",
            system: node.system,
            prompt: node.prompt,
            mode: node.mode,
            outputFields: node.outputFields?.map((f) => ({ name: f.name, description: f.description })),
            temperature: node.temperature,
            maxTokens: node.maxTokens,
            requireVision: node.requireVision,
        };
    }
    return {
        id: node.id,
        type: "generate",
        outputKind: node.outputKind,
        prompt: node.prompt,
        requirements: node.requirements,
        assetBindings: node.assetBindings,
        target: node.target,
        routeHints: node.routeHints,
        compileHints: node.compileHints,
        allowPromptRewrite: node.allowPromptRewrite,
        allowFallback: node.allowFallback,
        pinned: node.pinned,
    };
}
/** 计算整张图（不含 ui / 展示标题）的稳定哈希 */
export function computeGraphHash(spec) {
    const payload = {
        constants: (spec.constants ?? []).map((c) => ({
            name: c.name,
            kind: c.kind,
            value: c.value,
            assetUrl: c.asset?.url,
        })),
        nodes: spec.nodes.map(executionProjection).sort((a, b) => String(a.id).localeCompare(String(b.id))),
        edges: [...spec.edges].sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`)),
        outputs: spec.outputs.map((o) => ({ name: o.name, kind: o.kind, source: o.source })),
    };
    return fastHash(stableStringify(payload));
}
/**
 * 计算每个节点的内容签名：
 * - 依赖 start 节点的 resolvedSlots + constants + 全部上游节点签名 + 当前节点实质执行配置；
 * - 拖动 UI 坐标、改节点 title、改 meta.summary 不会导致任何节点签名失效！
 */
export function computeNodeSignatures(spec, resolvedSlots) {
    const signatures = {};
    const pending = new Map(spec.nodes.map((n) => [n.id, n]));
    const slotDigest = Object.fromEntries(Object.entries(resolvedSlots).map(([k, v]) => [
        k,
        {
            kind: v.kind,
            text: v.text,
            assets: v.assets?.map((a) => ({ kind: a.kind, url: a.url })),
        },
    ]));
    const constantsDigest = (spec.constants ?? []).map((c) => ({
        name: c.name,
        kind: c.kind,
        value: c.value,
        asset: c.asset ? { kind: c.asset.kind, url: c.asset.url } : undefined,
    }));
    while (pending.size > 0) {
        let progressed = false;
        for (const [id, node] of pending) {
            const incoming = spec.edges.filter((e) => e.to === id);
            if (incoming.some((e) => !signatures[e.from]))
                continue;
            const deps = incoming
                .map((e) => ({ from: e.from, signature: signatures[e.from] }))
                .sort((a, b) => a.from.localeCompare(b.from));
            const extra = node.type === "start"
                ? { slots: slotDigest, constants: constantsDigest }
                : node.type === "end"
                    ? { outputs: spec.outputs.map((o) => ({ name: o.name, kind: o.kind, source: o.source })) }
                    : {};
            signatures[id] = fastHash(stableStringify({
                node: executionProjection(node),
                deps,
                ...extra,
            }));
            pending.delete(id);
            progressed = true;
        }
        if (!progressed)
            break;
    }
    return signatures;
}
/**
 * 将历史运行快照与当前工作流/入参对账：
 * - 签名完全一致且已成功的节点直接保留（跳过重跑、省厂商费用）；
 * - 若某节点处于 submissionUncertain/unknown 且图发生了改动，保留警示状态绝不静默重提交。
 */
export function reconcileRunSnapshot(spec, resolvedSlots, previous) {
    const signatures = computeNodeSignatures(spec, resolvedSlots);
    const reconciled = {};
    if (!previous)
        return reconciled;
    for (const [nodeId, prevState] of Object.entries(previous.nodes)) {
        const nextSig = signatures[nodeId];
        if (!nextSig)
            continue;
        if (prevState.signature === nextSig) {
            if (prevState.status === "succeeded") {
                reconciled[nodeId] = { ...structuredClone(prevState), cached: true };
            }
            else if (prevState.status === "unknown" || prevState.submissionUncertain) {
                reconciled[nodeId] = structuredClone(prevState);
            }
            continue;
        }
        // 签名变了，但之前有结果不明的提交（可能已扣费），必须保留告警标记！
        if ((prevState.submissionUncertain || prevState.status === "unknown") &&
            prevState.taskId) {
            reconciled[nodeId] = {
                ...structuredClone(prevState),
                signature: nextSig,
                status: "unknown",
                output: undefined,
                invalidatedSubmission: true,
            };
        }
    }
    return reconciled;
}
