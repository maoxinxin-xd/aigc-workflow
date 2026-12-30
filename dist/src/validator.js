import { extractRefs, extractRefsFromUnknown, isMediaKind, parseRef } from "./refs.js";
const VALID_NODE_TYPES = new Set(["start", "llm", "generate", "end"]);
const VALID_MEDIA_KINDS = new Set(["image", "video", "audio", "model3d"]);
const VALID_SLOT_KINDS = new Set(["text", "choice", "number", "boolean", "image", "video", "audio", "model3d"]);
const VALID_OUTPUT_KINDS = new Set(["text", "image", "video", "audio", "model3d"]);
function isScalarSlotValue(v) {
    return typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean";
}
function scalarKey(v) {
    return `${typeof v}:${String(v)}`;
}
export function validateWorkflowSpec(spec) {
    const issues = [];
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
        return { valid: false, issues: ["工作流定义必须是 JSON 对象"] };
    }
    const wf = spec;
    if (wf.format !== "aigc-workflow") {
        issues.push(`format 必须为 "aigc-workflow"（当前为 ${JSON.stringify(wf.format)}）`);
    }
    if (wf.version !== 1) {
        issues.push(`version 必须为 1（当前为 ${JSON.stringify(wf.version)}）`);
    }
    // meta
    if (!wf.meta || typeof wf.meta !== "object") {
        issues.push("缺少 meta 字段");
    }
    else {
        if (!wf.meta.id || typeof wf.meta.id !== "string" || !wf.meta.id.trim()) {
            issues.push("meta.id 不能为空");
        }
        if (!wf.meta.name || typeof wf.meta.name !== "string" || !wf.meta.name.trim()) {
            issues.push("meta.name 不能为空");
        }
        if (!wf.meta.summary || typeof wf.meta.summary !== "string" || !wf.meta.summary.trim()) {
            issues.push("meta.summary 不能为空（AI-First 工作流必须提供一句用途摘要）");
        }
    }
    // slots
    const slotsByName = new Map();
    if (!Array.isArray(wf.slots)) {
        issues.push("slots 必须是数组");
    }
    else {
        for (const slot of wf.slots) {
            if (!slot || typeof slot !== "object") {
                issues.push("slots 中存在无效项");
                continue;
            }
            const name = typeof slot.name === "string" ? slot.name.trim() : "";
            if (!name) {
                issues.push("存在名称为空的 slot");
                continue;
            }
            if (slotsByName.has(name)) {
                issues.push(`slot 名称重复：「${name}」`);
                continue;
            }
            if (!VALID_SLOT_KINDS.has(slot.kind)) {
                issues.push(`slot「${name}」的 kind 无效：${String(slot.kind)}（允许值：text / choice / number / boolean / image / video / audio / model3d）`);
                continue;
            }
            slotsByName.set(name, slot);
            if (slot.kind === "choice") {
                if (!Array.isArray(slot.options) || slot.options.length === 0) {
                    issues.push(`choice 类型 slot「${name}」必须至少包含一个 option`);
                }
                else {
                    const vals = new Set();
                    for (const opt of slot.options) {
                        if (!opt || !isScalarSlotValue(opt.value) || (typeof opt.value === "string" && !opt.value)) {
                            issues.push(`slot「${name}」存在缺少或无效 value 的 option`);
                        }
                        else if (vals.has(scalarKey(opt.value))) {
                            issues.push(`slot「${name}」存在重复 option value：「${String(opt.value)}」`);
                        }
                        else {
                            vals.add(scalarKey(opt.value));
                        }
                    }
                    if (slot.default !== undefined && !slot.allowCustom) {
                        if (!isScalarSlotValue(slot.default) || !vals.has(scalarKey(slot.default))) {
                            issues.push(`slot「${name}」的 default「${String(slot.default)}」不在 options 范围内`);
                        }
                    }
                }
            }
            else if (slot.kind === "number") {
                if (slot.default !== undefined && (typeof slot.default !== "number" || !Number.isFinite(slot.default))) {
                    issues.push(`number 类型 slot「${name}」的 default 必须是有限数字`);
                }
                if (slot.constraints?.min !== undefined && slot.constraints?.max !== undefined && slot.constraints.min > slot.constraints.max) {
                    issues.push(`number 类型 slot「${name}」的 constraints.min 不能大于 constraints.max`);
                }
            }
            else if (slot.kind === "boolean") {
                if (slot.default !== undefined && typeof slot.default !== "boolean") {
                    issues.push(`boolean 类型 slot「${name}」的 default 必须是布尔值`);
                }
            }
            if (isMediaKind(slot.kind)) {
                const presetIds = new Set();
                if (slot.presets) {
                    for (const preset of slot.presets) {
                        if (!preset?.id || typeof preset.id !== "string") {
                            issues.push(`slot「${name}」存在缺少 id 的 preset`);
                            continue;
                        }
                        if (presetIds.has(preset.id)) {
                            issues.push(`slot「${name}」存在重复 preset id：「${preset.id}」`);
                            continue;
                        }
                        if (!preset.asset?.url || preset.asset.kind !== slot.kind) {
                            issues.push(`slot「${name}」的 preset「${preset.id}」资产缺失或 kind(${preset.asset?.kind}) 与 slot.kind(${slot.kind}) 不一致`);
                        }
                        presetIds.add(preset.id);
                    }
                }
                if (slot.allowUpload === false && presetIds.size === 0) {
                    issues.push(`媒体 slot「${name}」设置了 allowUpload=false 但未提供任何 presets`);
                }
                if (typeof slot.default === "string" && slot.default.startsWith("preset:")) {
                    const pid = slot.default.slice("preset:".length);
                    if (!presetIds.has(pid)) {
                        issues.push(`slot「${name}」的默认预设「${slot.default}」不存在于 presets 中`);
                    }
                }
            }
        }
    }
    // constants
    const constantsByName = new Map();
    if (wf.constants !== undefined) {
        if (!Array.isArray(wf.constants)) {
            issues.push("constants 必须是数组");
        }
        else {
            for (const constant of wf.constants) {
                if (!constant || typeof constant !== "object") {
                    issues.push("constants 中存在无效项");
                    continue;
                }
                const name = typeof constant.name === "string" ? constant.name.trim() : "";
                if (!name) {
                    issues.push("存在名称为空的 constant");
                    continue;
                }
                if (constantsByName.has(name)) {
                    issues.push(`constant 名称重复：「${name}」`);
                    continue;
                }
                if (!VALID_OUTPUT_KINDS.has(constant.kind)) {
                    issues.push(`constant「${name}」的 kind 无效：${String(constant.kind)}（允许值：text / image / video / audio / model3d）`);
                    continue;
                }
                if (constant.kind === "text") {
                    if (typeof constant.value !== "string" || !constant.value.trim()) {
                        issues.push(`文本常量「${name}」必须提供非空 value`);
                    }
                }
                else if (!constant.asset?.url || constant.asset.kind !== constant.kind) {
                    issues.push(`媒体常量「${name}」必须提供匹配 kind(${constant.kind}) 的 asset.url`);
                }
                constantsByName.set(name, { kind: constant.kind });
            }
        }
    }
    // nodes
    const nodes = new Map();
    let startNode;
    let endNode;
    let startCount = 0;
    let endCount = 0;
    if (!Array.isArray(wf.nodes) || wf.nodes.length === 0) {
        issues.push("nodes 必须是非空数组");
    }
    else {
        for (const node of wf.nodes) {
            if (!node || typeof node !== "object") {
                issues.push("nodes 中存在无效节点");
                continue;
            }
            if (!node.id || typeof node.id !== "string" || !node.id.trim()) {
                issues.push("存在缺少 id 的节点");
                continue;
            }
            if (nodes.has(node.id)) {
                issues.push(`节点 ID 重复：「${node.id}」`);
                continue;
            }
            if (!VALID_NODE_TYPES.has(node.type)) {
                issues.push(`节点「${node.id}」类型无效：${String(node.type)}（仅支持 start / llm / generate / end）`);
                continue;
            }
            if (node.type === "start") {
                startCount++;
                startNode = node;
                if (node.id !== "start") {
                    issues.push(`start 节点的 id 必须为 "start"（当前为 "${node.id}"），以便 {{start.slots.x}} 引用一致`);
                }
            }
            else if (node.type === "end") {
                endCount++;
                endNode = node;
            }
            else if (node.type === "llm") {
                if (!node.prompt || typeof node.prompt !== "string" || !node.prompt.trim()) {
                    issues.push(`llm 节点「${node.id}」缺少 prompt`);
                }
                if (node.mode !== "text" && node.mode !== "json") {
                    issues.push(`llm 节点「${node.id}」的 mode 必须为 "text" 或 "json"`);
                }
                if (node.mode === "json" && node.outputFields) {
                    const fNames = new Set();
                    for (const f of node.outputFields) {
                        if (!f?.name || !f.name.trim()) {
                            issues.push(`llm 节点「${node.id}」存在空的 outputFields.name`);
                        }
                        else if (fNames.has(f.name)) {
                            issues.push(`llm 节点「${node.id}」存在重复 outputFields.name：「${f.name}」`);
                        }
                        else {
                            fNames.add(f.name);
                        }
                    }
                }
            }
            else if (node.type === "generate") {
                if (!VALID_MEDIA_KINDS.has(node.outputKind)) {
                    issues.push(`generate 节点「${node.id}」的 outputKind 无效：${String(node.outputKind)}（允许值：image / video / audio / model3d）`);
                }
                if (!node.pinned && (!node.prompt || typeof node.prompt !== "string" || !node.prompt.trim())) {
                    issues.push(`generate 节点「${node.id}」缺少字符串类型的 prompt`);
                }
                if (node.requirements !== undefined && typeof node.requirements !== "string") {
                    issues.push(`generate 节点「${node.id}」的 requirements 必须是自然语言字符串`);
                }
                if (node.pinned) {
                    if (!node.pinned.address || typeof node.pinned.address !== "string") {
                        issues.push(`generate 节点「${node.id}」的 pinned.address 不能为空`);
                    }
                    if (!node.pinned.inputTemplate || typeof node.pinned.inputTemplate !== "object" || Array.isArray(node.pinned.inputTemplate)) {
                        issues.push(`generate 节点「${node.id}」的 pinned.inputTemplate 必须是对象`);
                    }
                }
            }
            nodes.set(node.id, node);
        }
    }
    if (startCount !== 1) {
        issues.push(`工作流必须有且仅有 1 个 start 节点（当前有 ${startCount} 个）`);
    }
    if (endCount !== 1) {
        issues.push(`工作流必须有且仅有 1 个 end 节点（当前有 ${endCount} 个）`);
    }
    // edges & DAG topology
    const incoming = new Map([...nodes.keys()].map((id) => [id, []]));
    const outgoing = new Map([...nodes.keys()].map((id) => [id, []]));
    const seenEdges = new Set();
    if (!Array.isArray(wf.edges)) {
        issues.push("edges 必须是数组");
    }
    else {
        for (const edge of wf.edges) {
            if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") {
                issues.push("edges 中存在缺少 from/to 的边");
                continue;
            }
            const source = nodes.get(edge.from);
            const target = nodes.get(edge.to);
            if (!source || !target) {
                issues.push(`边 ${edge.from} -> ${edge.to} 指向了不存在的节点`);
                continue;
            }
            if (edge.from === edge.to) {
                issues.push(`节点「${edge.from}」不能自环`);
                continue;
            }
            if (source.type === "end") {
                issues.push(`end 节点「${source.id}」不能有出边`);
                continue;
            }
            if (target.type === "start") {
                issues.push(`start 节点「${target.id}」不能有入边`);
                continue;
            }
            const key = `${edge.from}->${edge.to}`;
            if (seenEdges.has(key)) {
                issues.push(`重复连线：${key}`);
                continue;
            }
            seenEdges.add(key);
            incoming.get(target.id).push(edge);
            outgoing.get(source.id).push(edge);
        }
    }
    // topological sort (Kahn)
    const inDegree = new Map([...incoming].map(([id, list]) => [id, list.length]));
    const queue = [...inDegree].filter(([, deg]) => deg === 0).map(([id]) => id);
    const order = [];
    while (queue.length > 0) {
        const id = queue.shift();
        order.push(id);
        for (const edge of outgoing.get(id) ?? []) {
            const nextDeg = (inDegree.get(edge.to) ?? 1) - 1;
            inDegree.set(edge.to, nextDeg);
            if (nextDeg === 0)
                queue.push(edge.to);
        }
    }
    const hasCycle = order.length !== nodes.size;
    if (hasCycle) {
        issues.push("工作流存在循环依赖（Cycle），请确保 edges 构成有向无环图（DAG）");
    }
    // ancestors & reachability
    const ancestors = new Map();
    if (!hasCycle && startNode && endNode) {
        for (const id of order) {
            const set = new Set();
            for (const edge of incoming.get(id) ?? []) {
                set.add(edge.from);
                for (const anc of ancestors.get(edge.from) ?? [])
                    set.add(anc);
            }
            ancestors.set(id, set);
            if (id !== startNode.id && !set.has(startNode.id)) {
                issues.push(`节点「${id}」未连接到 start 节点（孤立节点）`);
            }
        }
        const endAncestors = ancestors.get(endNode.id) ?? new Set();
        for (const id of order) {
            if (id !== endNode.id && !endAncestors.has(id)) {
                issues.push(`节点「${id}」无法到达 end 节点（死分支）`);
            }
        }
    }
    // validate {{ref}} expressions against ancestor graph & declarations
    const checkRef = (ownerLabel, rawRef, allowedAncestors) => {
        const parsed = parseRef(rawRef);
        if (!parsed) {
            issues.push(`${ownerLabel} 的引用 {{${rawRef}}} 语法无效（支持 start.slots.<name> / start.constants.<name> / <llmId>.text / <llmId>.fields.<key> / <genId>.outputs.<0|*>）`);
            return;
        }
        if (!allowedAncestors.has(parsed.nodeId)) {
            issues.push(`${ownerLabel} 引用了 {{${rawRef}}}，但节点「${parsed.nodeId}」不是其上游祖先节点（请在 edges 中补充连线）`);
            return;
        }
        if (parsed.kind === "slots") {
            if (!slotsByName.has(parsed.key)) {
                issues.push(`${ownerLabel} 引用的插槽「${parsed.key}」未在 slots 中声明`);
            }
            return;
        }
        if (parsed.kind === "constants") {
            if (!constantsByName.has(parsed.key)) {
                issues.push(`${ownerLabel} 引用的常量「${parsed.key}」未在 constants 中声明`);
            }
            return;
        }
        const refNode = nodes.get(parsed.nodeId);
        if (!refNode) {
            issues.push(`${ownerLabel} 引用的节点「${parsed.nodeId}」不存在`);
            return;
        }
        if (parsed.kind === "text") {
            if (refNode.type !== "llm") {
                issues.push(`${ownerLabel} 的引用 {{${rawRef}}} 只能指向 llm 节点（${parsed.nodeId} 是 ${refNode.type}）`);
            }
            return;
        }
        if (parsed.kind === "fields") {
            if (refNode.type !== "llm") {
                issues.push(`${ownerLabel} 的引用 {{${rawRef}}} 只能指向 llm 节点`);
                return;
            }
            if (refNode.mode !== "json") {
                issues.push(`${ownerLabel} 引用了 {{${rawRef}}}，但 llm 节点「${refNode.id}」的 mode 不是 "json"`);
                return;
            }
            if (refNode.outputFields &&
                refNode.outputFields.length > 0 &&
                !refNode.outputFields.some((f) => f.name === parsed.key)) {
                issues.push(`${ownerLabel} 引用了 {{${rawRef}}}，但「${parsed.key}」未在 llm 节点「${refNode.id}」的 outputFields 中声明`);
            }
            return;
        }
        if (parsed.kind === "outputs") {
            if (refNode.type !== "generate") {
                issues.push(`${ownerLabel} 的引用 {{${rawRef}}} 只能指向 generate 节点`);
            }
        }
    };
    if (!hasCycle && startNode && endNode) {
        for (const node of nodes.values()) {
            const anc = ancestors.get(node.id) ?? new Set();
            if (node.type === "llm") {
                for (const r of [...extractRefs(node.system), ...extractRefs(node.prompt)]) {
                    checkRef(`llm 节点「${node.id}」`, r, anc);
                }
            }
            else if (node.type === "generate") {
                const refs = [
                    ...extractRefs(node.prompt),
                    ...extractRefs(node.requirements),
                    ...(node.assetBindings ?? []).flatMap((b) => extractRefs(b.source)),
                    ...(node.pinned ? extractRefsFromUnknown(node.pinned.inputTemplate) : []),
                ];
                for (const r of refs) {
                    checkRef(`generate 节点「${node.id}」`, r, anc);
                }
            }
        }
        // outputs
        if (!Array.isArray(wf.outputs) || wf.outputs.length === 0) {
            issues.push("outputs 必须至少声明一项最终产出");
        }
        else {
            const outNames = new Set();
            const endAnc = ancestors.get(endNode.id) ?? new Set();
            for (const out of wf.outputs) {
                if (!out || typeof out.name !== "string" || !out.name.trim()) {
                    issues.push("outputs 中存在名称为空的项");
                    continue;
                }
                if (outNames.has(out.name)) {
                    issues.push(`outputs 名称重复：「${out.name}」`);
                    continue;
                }
                outNames.add(out.name);
                if (!VALID_OUTPUT_KINDS.has(out.kind)) {
                    issues.push(`output「${out.name}」的 kind 无效：${String(out.kind)}`);
                }
                if (typeof out.source !== "string") {
                    issues.push(`output「${out.name}」的 source 必须是字符串引用表达式，如 "{{gen_1.outputs.0}}"`);
                    continue;
                }
                const refs = extractRefs(out.source);
                if (refs.length !== 1 || !out.source.trim().match(/^\{\{\s*[^{}]+?\s*\}\}$/)) {
                    issues.push(`output「${out.name}」的 source 必须是单个引用表达式，如 "{{gen_1.outputs.0}}"`);
                }
                else {
                    checkRef(`最终产出「${out.name}」`, refs[0], endAnc);
                }
            }
        }
    }
    if (issues.length > 0 || !startNode || !endNode) {
        return { valid: false, issues };
    }
    return {
        valid: true,
        issues: [],
        graph: {
            nodes,
            incoming,
            outgoing,
            ancestors,
            order,
            startId: startNode.id,
            endId: endNode.id,
        },
    };
}
function normalizeMediaInput(slot, raw) {
    const mediaKind = slot.kind;
    const presetsById = new Map((slot.presets ?? []).map((p) => [p.id, p]));
    const resolveSingle = (item) => {
        if (typeof item === "string") {
            const trimmed = item.trim();
            if (!trimmed)
                return { error: `插槽「${slot.name}」的值不能为空` };
            if (trimmed.startsWith("preset:")) {
                const pid = trimmed.slice("preset:".length).trim();
                const preset = presetsById.get(pid);
                if (!preset) {
                    return { error: `插槽「${slot.name}」指定的预设「${pid}」不存在` };
                }
                return {
                    asset: { ...preset.asset, label: preset.asset.label ?? preset.label },
                    presetId: pid,
                };
            }
            // 也允许直接传 preset id 或 preset label 本身（对 Agent 更宽容）
            const matchedPreset = presetsById.get(trimmed) ??
                (slot.presets ?? []).find((p) => p.label.trim() === trimmed);
            if (matchedPreset) {
                return {
                    asset: { ...matchedPreset.asset, label: matchedPreset.asset.label ?? matchedPreset.label },
                    presetId: matchedPreset.id,
                };
            }
            if (slot.allowUpload === false) {
                return {
                    error: `插槽「${slot.name}」已锁定仅允许选择预设（${[...presetsById.keys()].join(" / ")}），不允许传入自定义地址`,
                };
            }
            if (!/^https?:\/\/|^data:/i.test(trimmed)) {
                return {
                    error: `插槽「${slot.name}」的媒体地址无效（需要 http(s)://、data: URI 或有效 preset:<id>）：「${trimmed.slice(0, 60)}」`,
                };
            }
            return {
                asset: { kind: mediaKind, url: trimmed, label: slot.label ?? slot.name },
            };
        }
        if (item && typeof item === "object" && typeof item.url === "string" && item.url.trim()) {
            if (slot.allowUpload === false) {
                // 如果传入的 URL 恰好等于某个预设的 URL，也放行
                const matched = (slot.presets ?? []).find((p) => p.asset.url === item.url);
                if (matched) {
                    return {
                        asset: { ...matched.asset, label: matched.asset.label ?? matched.label },
                        presetId: matched.id,
                    };
                }
                return {
                    error: `插槽「${slot.name}」已锁定仅允许选择预设，不允许自定义上传素材`,
                };
            }
            if (item.kind && item.kind !== mediaKind) {
                return {
                    error: `插槽「${slot.name}」要求 ${mediaKind} 类型素材，实际传入 ${item.kind}`,
                };
            }
            return {
                asset: { ...item, kind: mediaKind, label: item.label ?? slot.label ?? slot.name },
            };
        }
        return { error: `插槽「${slot.name}」的媒体值格式无效` };
    };
    if (Array.isArray(raw)) {
        if (!slot.multiple && raw.length > 1) {
            return { error: `插槽「${slot.name}」不支持多选（multiple=false），但传入了 ${raw.length} 项` };
        }
        if (slot.constraints?.maxItems && raw.length > slot.constraints.maxItems) {
            return {
                error: `插槽「${slot.name}」最多允许 ${slot.constraints.maxItems} 项，当前传入 ${raw.length} 项`,
            };
        }
        const assets = [];
        let firstPresetId;
        for (const item of raw) {
            const r = resolveSingle(item);
            if (r.error)
                return { error: r.error };
            if (r.asset)
                assets.push(r.asset);
            if (!firstPresetId && r.presetId)
                firstPresetId = r.presetId;
        }
        return { assets, presetId: firstPresetId };
    }
    if (typeof raw === "number" || typeof raw === "boolean") {
        return { error: `插槽「${slot.name}」的媒体值格式无效` };
    }
    const single = resolveSingle(raw);
    if (single.error)
        return { error: single.error };
    return {
        assets: single.asset ? [single.asset] : [],
        presetId: single.presetId,
    };
}
/**
 * 校验并标准化外部传入的插槽值（支持默认值、preset:<id> 展开、受限 options 检查、未知字段拒绝）。
 */
export function resolveSlotInputs(spec, inputs = {}) {
    const resolved = {};
    const missing = [];
    const errors = [];
    const knownNames = new Set(spec.slots.map((s) => s.name));
    for (const key of Object.keys(inputs)) {
        if (!knownNames.has(key) && inputs[key] !== undefined) {
            errors.push(`未知的插槽参数：「${key}」（可用插槽：${[...knownNames].join("、") || "无"}）`);
        }
    }
    for (const slot of spec.slots) {
        const raw = inputs[slot.name] !== undefined ? inputs[slot.name] : slot.default;
        const isEmpty = raw === undefined ||
            raw === null ||
            (typeof raw === "string" && raw.trim() === "") ||
            (Array.isArray(raw) && raw.length === 0);
        if (isEmpty) {
            if (slot.required) {
                missing.push({
                    slotName: slot.name,
                    label: slot.label ?? slot.name,
                    kind: slot.kind,
                    question: slot.description
                        ? `请提供「${slot.label ?? slot.name}」：${slot.description}`
                        : `请提供必填插槽「${slot.label ?? slot.name}」`,
                    ...(slot.options ? { options: slot.options } : {}),
                    ...(slot.presets
                        ? {
                            presets: slot.presets.map((p) => ({
                                id: p.id,
                                label: p.label,
                                ...(p.description ? { description: p.description } : {}),
                            })),
                        }
                        : {}),
                    ...(slot.allowCustom !== undefined ? { allowCustom: slot.allowCustom } : {}),
                    ...(slot.allowUpload !== undefined ? { allowUpload: slot.allowUpload } : {}),
                });
            }
            continue;
        }
        if (slot.kind === "number") {
            let num;
            if (typeof raw === "number") {
                num = raw;
            }
            else if (typeof raw === "string" && raw.trim() !== "") {
                num = Number(raw.trim());
            }
            else {
                errors.push(`插槽「${slot.name}」要求数字值`);
                continue;
            }
            if (!Number.isFinite(num)) {
                errors.push(`插槽「${slot.name}」的值「${String(raw)}」不是有效数字`);
                continue;
            }
            if (slot.constraints?.integer && !Number.isInteger(num)) {
                errors.push(`插槽「${slot.name}」要求整数值，当前为 ${num}`);
                continue;
            }
            if (slot.constraints?.min !== undefined && num < slot.constraints.min) {
                errors.push(`插槽「${slot.name}」不能小于 ${slot.constraints.min}（当前 ${num}）`);
                continue;
            }
            if (slot.constraints?.max !== undefined && num > slot.constraints.max) {
                errors.push(`插槽「${slot.name}」不能大于 ${slot.constraints.max}（当前 ${num}）`);
                continue;
            }
            if (slot.options?.length && !slot.allowCustom) {
                const matched = slot.options.find((o) => o.value === num);
                if (!matched) {
                    errors.push(`插槽「${slot.name}」的值 ${num} 不在允许选项中（可选：${slot.options.map((o) => String(o.value)).join(" / ")}）`);
                    continue;
                }
            }
            resolved[slot.name] = { name: slot.name, kind: "number", value: num, text: String(num) };
            continue;
        }
        if (slot.kind === "boolean") {
            let bool;
            if (typeof raw === "boolean") {
                bool = raw;
            }
            else if (typeof raw === "string") {
                const lower = raw.trim().toLowerCase();
                if (lower === "true")
                    bool = true;
                else if (lower === "false")
                    bool = false;
                else {
                    errors.push(`插槽「${slot.name}」要求布尔值（true / false）`);
                    continue;
                }
            }
            else {
                errors.push(`插槽「${slot.name}」要求布尔值`);
                continue;
            }
            resolved[slot.name] = { name: slot.name, kind: "boolean", value: bool, text: String(bool) };
            continue;
        }
        if (slot.kind === "choice") {
            if (!isScalarSlotValue(raw)) {
                errors.push(`插槽「${slot.name}」要求标量值（字符串 / 数字 / 布尔）`);
                continue;
            }
            const normRaw = typeof raw === "string" ? raw.trim() : raw;
            if (slot.options?.length && !slot.allowCustom) {
                const matched = slot.options.find((o) => o.value === normRaw) ??
                    slot.options.find((o) => String(o.value) === String(normRaw) || o.label === String(normRaw));
                if (!matched) {
                    errors.push(`插槽「${slot.name}」的值「${String(normRaw)}」不在允许选项中（可选：${slot.options.map((o) => String(o.value)).join(" / ")}）`);
                    continue;
                }
                resolved[slot.name] = {
                    name: slot.name,
                    kind: "choice",
                    value: matched.value,
                    text: String(matched.value),
                };
                continue;
            }
            resolved[slot.name] = {
                name: slot.name,
                kind: "choice",
                value: normRaw,
                text: String(normRaw),
            };
            continue;
        }
        if (slot.kind === "text") {
            if (typeof raw !== "string") {
                errors.push(`插槽「${slot.name}」要求字符串值`);
                continue;
            }
            const val = raw.trim();
            if (slot.constraints?.minLength !== undefined && val.length < slot.constraints.minLength) {
                errors.push(`插槽「${slot.name}」长度不能少于 ${slot.constraints.minLength} 个字符`);
                continue;
            }
            if (slot.constraints?.maxLength !== undefined && val.length > slot.constraints.maxLength) {
                errors.push(`插槽「${slot.name}」长度不能超过 ${slot.constraints.maxLength} 个字符`);
                continue;
            }
            if (slot.constraints?.pattern) {
                const re = new RegExp(slot.constraints.pattern);
                if (!re.test(val)) {
                    errors.push(`插槽「${slot.name}」不满足格式约束：${slot.constraints.pattern}`);
                    continue;
                }
            }
            resolved[slot.name] = { name: slot.name, kind: "text", text: val, value: val };
            continue;
        }
        // 媒体槽位
        const mediaRes = normalizeMediaInput(slot, raw);
        if (mediaRes.error) {
            errors.push(mediaRes.error);
            continue;
        }
        resolved[slot.name] = {
            name: slot.name,
            kind: slot.kind,
            assets: mediaRes.assets ?? [],
            ...(mediaRes.presetId ? { presetId: mediaRes.presetId } : {}),
        };
    }
    return {
        valid: missing.length === 0 && errors.length === 0,
        resolved,
        missing,
        errors,
    };
}
