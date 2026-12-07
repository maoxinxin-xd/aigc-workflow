import {
  parseAddress,
  projectScenario,
  validateScenarioInput,
} from "@miragari/aigc-router";
import type { CapabilityDef, JsonSchema } from "@miragari/async-exec/core";
import {
  extractRefsFromUnknown,
  isMediaKind,
  parseRef,
  resolvePinnedTemplate,
  type RuntimeRefContext,
} from "./refs.js";
import type {
  GenerateNode,
  NodeOutput,
  ResolvedSlotValue,
  SlotConstraints,
  SlotKind,
  SlotOption,
  SlotScalarValue,
  WorkflowAsset,
  WorkflowMediaKind,
  WorkflowRunSnapshot,
  WorkflowSlot,
  WorkflowSpec,
} from "./types.js";
import { validateWorkflowSpec } from "./validator.js";

export interface PinFieldCandidate {
  name: string;
  type?: string | string[];
  description?: string;
  required: boolean;
  /** 是否为当前场景的 fixed 常量（async-exec 自动合入，不应出现在 inputTemplate 中） */
  fixedByScenario: boolean;
  fixedValue?: unknown;
  enumValues?: SlotScalarValue[];
  minimum?: number;
  maximum?: number;
  integer?: boolean;
  defaultValue?: unknown;
  currentValue?: unknown;
  /** 若从 snapshot 自动匹配到上游槽位或祖先节点产出，给出推荐模板引用 */
  suggestedRef?: string;
}

export interface PinCandidateReport {
  nodeId: string;
  address: string;
  capabilityId: string;
  scenario?: string;
  fields: PinFieldCandidate[];
}

export interface ExposePinFieldOption {
  /** 能力原生入参字段名，如 "size" / "duration" / "aspect_ratio" */
  field: string;
  /** 暴露到 WorkflowSpec.slots 中的插槽名（默认与 field 同名） */
  slotName?: string;
  label?: string;
  description?: string;
  /** 可仅暴露能力合法枚举的子集；不传时若能力 Schema 有 enum 则自动带出全部合法值 */
  allowedValues?: SlotScalarValue[];
  /** 可选自定义展示文案（优先于默认将值转为字符串） */
  optionLabels?: Record<string, string>;
  defaultValue?: SlotScalarValue;
  required?: boolean;
}

export interface TemplatizePinnedNodeOptions {
  nodeId: string;
  /** 从一次成功运行的快照自动提取 address 与 compiledInput 并反代上游引用 */
  snapshot?: WorkflowRunSnapshot;
  /** 显式指定目标能力地址（优先于 snapshot / node.pinned / node.target） */
  address?: string;
  capabilities: readonly CapabilityDef[];
  /** 显式固定为常量的字段（值为 undefined 表示从 inputTemplate 中删除该字段） */
  fixedValues?: Record<string, unknown>;
  /** 提升为 WorkflowSlot 暴露给下游调用方的字段配置 */
  exposeFields?: ExposePinFieldOption[];
  /** 是否自动将 snapshot 中命中的上游媒体 URL / 槽位文本反代回 `{{...}}` 引用（默认 true） */
  autoBindRefs?: boolean;
}

export interface PinnedValidationIssue {
  nodeId?: string;
  address?: string;
  variant?: string;
  message: string;
}

export interface PinnedWorkflowValidationResult {
  valid: boolean;
  checkedNodes: string[];
  issues: PinnedValidationIssue[];
}

function isScalarValue(v: unknown): v is SlotScalarValue {
  return typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean";
}

function resolveCapabilityByAddress(
  capabilities: readonly CapabilityDef[],
  address: string,
): { def: CapabilityDef; capabilityId: string; scenario?: string } {
  const { id, scenario } = parseAddress(address);
  const def = capabilities.find((c) => c.id === id);
  if (!def) {
    throw new Error(`未在 capabilities 中找到能力「${id}」（address="${address}"）`);
  }
  if (def.scenarios) {
    if (!scenario || !(scenario in def.scenarios)) {
      throw new Error(
        `能力「${id}」缺少有效场景（address="${address}"，可用场景：${Object.keys(def.scenarios).join(" / ")}）`,
      );
    }
  } else if (scenario !== undefined) {
    throw new Error(`能力「${id}」未定义场景，不能使用带 # 的地址「${address}」`);
  }
  return { def, capabilityId: id, scenario };
}

function findGenerateNode(spec: WorkflowSpec, nodeId: string): GenerateNode {
  const node = spec.nodes.find((n) => n.id === nodeId);
  if (!node || node.type !== "generate") {
    throw new Error(`节点「${nodeId}」不是 generate 节点，无法进行模板固化`);
  }
  return node;
}

interface UpstreamRefIndex {
  byUrl: Map<string, string>;
  byUrlArrayKey: Map<string, string>;
  byExactText: Map<string, string>;
  byExactScalar: Map<string, string>;
}

function scalarIndexKey(v: SlotScalarValue): string {
  return `${typeof v}:${String(v)}`;
}

function buildUpstreamRefIndex(
  spec: WorkflowSpec,
  nodeId: string,
  snapshot: WorkflowRunSnapshot | undefined,
): UpstreamRefIndex {
  const byUrl = new Map<string, string>();
  const byUrlArrayKey = new Map<string, string>();
  const byExactText = new Map<string, string>();
  const byExactScalar = new Map<string, string>();
  if (!snapshot) return { byUrl, byUrlArrayKey, byExactText, byExactScalar };

  const validation = validateWorkflowSpec(spec);
  const ancestors = validation.graph?.ancestors.get(nodeId) ?? new Set<string>(["start"]);

  // 1. 优先索引祖先 generate 节点的媒体产出（上游节点产出优先于原始输入，避免误绑）
  for (const ancId of ancestors) {
    if (ancId === "start") continue;
    const st = snapshot.nodes[ancId];
    if (!st || st.status !== "succeeded" || !st.output) continue;
    const assets = st.output.assets ?? [];
    if (assets.length > 0) {
      for (let i = 0; i < assets.length; i++) {
        const url = assets[i]?.url;
        if (url && !byUrl.has(url)) {
          byUrl.set(url, `{{${ancId}.outputs.${i}}}`);
        }
      }
      if (assets.length > 1) {
        const key = JSON.stringify(assets.map((a) => a.url));
        if (!byUrlArrayKey.has(key)) byUrlArrayKey.set(key, `{{${ancId}.outputs.*}}`);
      }
    }
    if (st.output.fields) {
      for (const [fk, fv] of Object.entries(st.output.fields)) {
        if (typeof fv === "string" && fv.trim() && !byExactText.has(fv)) {
          byExactText.set(fv, `{{${ancId}.fields.${fk}}}`);
        } else if (isScalarValue(fv) && !byExactScalar.has(scalarIndexKey(fv))) {
          byExactScalar.set(scalarIndexKey(fv), `{{${ancId}.fields.${fk}}}`);
        }
      }
    }
    if (typeof st.output.text === "string" && st.output.text.trim() && !byExactText.has(st.output.text)) {
      byExactText.set(st.output.text, `{{${ancId}.text}}`);
    }
  }

  // 2. 索引 start.slots（媒体 URL、标量与文本）
  for (const [slotName, slotVal] of Object.entries(snapshot.resolvedSlots ?? {})) {
    if (slotVal.assets?.length) {
      if (slotVal.assets.length === 1 && slotVal.assets[0]?.url && !byUrl.has(slotVal.assets[0].url)) {
        byUrl.set(slotVal.assets[0].url, `{{start.slots.${slotName}}}`);
      } else if (slotVal.assets.length > 1) {
        const key = JSON.stringify(slotVal.assets.map((a) => a.url));
        if (!byUrlArrayKey.has(key)) byUrlArrayKey.set(key, `{{start.slots.${slotName}}}`);
      }
    }
    const scalar = slotVal.value !== undefined ? slotVal.value : slotVal.text;
    if (typeof scalar === "string" && scalar.trim() && !byExactText.has(scalar)) {
      byExactText.set(scalar, `{{start.slots.${slotName}}}`);
    } else if (isScalarValue(scalar) && !byExactScalar.has(scalarIndexKey(scalar))) {
      byExactScalar.set(scalarIndexKey(scalar), `{{start.slots.${slotName}}}`);
    }
  }

  return { byUrl, byUrlArrayKey, byExactText, byExactScalar };
}

function matchSuggestedRef(value: unknown, index: UpstreamRefIndex): string | undefined {
  if (typeof value === "string") {
    return index.byUrl.get(value) ?? index.byExactText.get(value);
  }
  if (isScalarValue(value)) {
    return index.byExactScalar.get(scalarIndexKey(value));
  }
  if (Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === "string")) {
    return index.byUrlArrayKey.get(JSON.stringify(value));
  }
  return undefined;
}

function autoRebindRefs(value: unknown, index: UpstreamRefIndex): unknown {
  const direct = matchSuggestedRef(value, index);
  if (direct) return direct;
  if (Array.isArray(value)) {
    return value.map((item) => autoRebindRefs(item, index));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = autoRebindRefs(v, index);
    }
    return out;
  }
  return value;
}

/**
 * 检查某个 generate 节点对应的目标能力入参 Schema 与当前快照值，
 * 列出所有可固定或可暴露为 WorkflowSlot 的字段、合法枚举、范围约束及推荐上游引用。
 */
export function inspectPinCandidates(
  spec: WorkflowSpec,
  nodeId: string,
  capabilities: readonly CapabilityDef[],
  snapshot?: WorkflowRunSnapshot,
): PinCandidateReport {
  const node = findGenerateNode(spec, nodeId);
  const snapNode = snapshot?.nodes[nodeId];
  const address = snapNode?.address ?? node.pinned?.address ?? node.target;
  if (!address) {
    throw new Error(
      `节点「${nodeId}」尚未确定目标能力地址（请传入成功运行后的 snapshot，或在节点上设置 target / pinned.address）`,
    );
  }

  const { def, capabilityId, scenario } = resolveCapabilityByAddress(capabilities, address);
  const projected = projectScenario(def, scenario);
  const schema = projected.schema as {
    properties?: Record<string, JsonSchema>;
    required?: string[];
  };
  const requiredSet = new Set(schema.required ?? []);
  const props = schema.properties ?? {};
  const currentInput =
    snapNode?.compiledInput ??
    node.pinned?.inputTemplate ??
    {};
  const refIndex = buildUpstreamRefIndex(spec, nodeId, snapshot);

  const fields: PinFieldCandidate[] = [];
  const seen = new Set<string>();

  for (const [name, propSchema] of Object.entries(props)) {
    seen.add(name);
    const p = propSchema as Record<string, unknown>;
    const enumRaw = Array.isArray(p.enum) ? p.enum.filter(isScalarValue) : undefined;
    const typeVal =
      typeof p.type === "string" || Array.isArray(p.type)
        ? (p.type as string | string[])
        : undefined;
    const currentValue = name in currentInput ? structuredClone(currentInput[name]) : undefined;
    const suggestedRef =
      currentValue !== undefined ? matchSuggestedRef(currentValue, refIndex) : undefined;

    fields.push({
      name,
      ...(typeVal !== undefined ? { type: typeVal } : {}),
      ...(typeof p.description === "string" ? { description: p.description } : {}),
      required: requiredSet.has(name),
      fixedByScenario: name in projected.fixed,
      ...(name in projected.fixed ? { fixedValue: structuredClone(projected.fixed[name]) } : {}),
      ...(enumRaw?.length ? { enumValues: enumRaw } : {}),
      ...(typeof p.minimum === "number" ? { minimum: p.minimum } : {}),
      ...(typeof p.maximum === "number" ? { maximum: p.maximum } : {}),
      ...(typeVal === "integer" ? { integer: true } : {}),
      ...(p.default !== undefined ? { defaultValue: structuredClone(p.default) } : {}),
      ...(currentValue !== undefined ? { currentValue } : {}),
      ...(suggestedRef ? { suggestedRef } : {}),
    });
  }

  for (const [name, fixedVal] of Object.entries(projected.fixed)) {
    if (seen.has(name)) continue;
    fields.push({
      name,
      required: false,
      fixedByScenario: true,
      fixedValue: structuredClone(fixedVal),
    });
  }

  return {
    nodeId,
    address,
    capabilityId,
    ...(scenario !== undefined ? { scenario } : {}),
    fields,
  };
}

function buildExposedSlot(
  opt: ExposePinFieldOption,
  propSchema: Record<string, unknown>,
  schemaRequired: boolean,
): WorkflowSlot {
  const slotName = (opt.slotName ?? opt.field).trim();
  if (!slotName) {
    throw new Error(`exposeFields 中字段「${opt.field}」的 slotName 不能为空`);
  }

  const schemaEnum = Array.isArray(propSchema.enum) ? propSchema.enum.filter(isScalarValue) : undefined;
  if (opt.allowedValues?.length && schemaEnum?.length) {
    const allowedSet = new Set(schemaEnum.map((v) => scalarIndexKey(v)));
    for (const v of opt.allowedValues) {
      if (!allowedSet.has(scalarIndexKey(v))) {
        throw new Error(
          `exposeFields 字段「${opt.field}」的 allowedValues 包含能力不支持的值「${String(v)}」（合法枚举：${schemaEnum.map(String).join(" / ")}）`,
        );
      }
    }
  }

  const effectiveEnum = opt.allowedValues?.length ? opt.allowedValues : schemaEnum;
  const rawType = propSchema.type;
  const defaultVal =
    opt.defaultValue !== undefined
      ? opt.defaultValue
      : isScalarValue(propSchema.default)
        ? propSchema.default
        : undefined;

  let kind: SlotKind;
  let options: SlotOption[] | undefined;
  let constraints: SlotConstraints | undefined;

  if (effectiveEnum?.length) {
    kind = "choice";
    options = effectiveEnum.map((v) => ({
      value: v,
      label: opt.optionLabels?.[String(v)] ?? String(v),
    }));
  } else if (rawType === "integer" || rawType === "number") {
    kind = "number";
    const c: SlotConstraints = {};
    if (typeof propSchema.minimum === "number") c.min = propSchema.minimum;
    if (typeof propSchema.maximum === "number") c.max = propSchema.maximum;
    if (rawType === "integer") c.integer = true;
    if (Object.keys(c).length) constraints = c;
  } else if (rawType === "boolean") {
    kind = "boolean";
  } else {
    kind = "text";
    const c: SlotConstraints = {};
    if (typeof propSchema.minLength === "number") c.minLength = propSchema.minLength;
    if (typeof propSchema.maxLength === "number") c.maxLength = propSchema.maxLength;
    if (typeof propSchema.pattern === "string") c.pattern = propSchema.pattern;
    if (Object.keys(c).length) constraints = c;
  }

  const required = opt.required ?? (schemaRequired && defaultVal === undefined);
  const effectiveDefault =
    defaultVal !== undefined &&
    (kind !== "choice" || !options || options.some((o) => scalarIndexKey(o.value) === scalarIndexKey(defaultVal)))
      ? defaultVal
      : undefined;

  return {
    name: slotName,
    ...(opt.label ? { label: opt.label } : {}),
    ...(opt.description
      ? { description: opt.description }
      : typeof propSchema.description === "string"
        ? { description: propSchema.description }
        : {}),
    kind,
    required,
    ...(effectiveDefault !== undefined ? { default: effectiveDefault } : {}),
    ...(options ? { options } : {}),
    ...(constraints ? { constraints } : {}),
  };
}

/**
 * 将某个 generate 节点模板化并固化为 0 LLM 成本的 `pinned` 节点：
 * - 自动从 snapshot 反代上游媒体 URL / 文本为 `{{...}}` 引用；
 * - 自动剔除场景 `fixed` 字段（由 async-exec 自动合入）；
 * - 支持将指定参数固定为常量（`fixedValues`），并将指定参数提升为带合法枚举/约束的 `WorkflowSlot`（`exposeFields`）。
 * 纯函数，返回新的 WorkflowSpec，不修改原对象。
 */
export function templatizePinnedNode(
  spec: WorkflowSpec,
  opts: TemplatizePinnedNodeOptions,
): WorkflowSpec {
  const next = structuredClone(spec);
  const node = findGenerateNode(next, opts.nodeId);
  const snapNode = opts.snapshot?.nodes[opts.nodeId];
  const address = opts.address ?? snapNode?.address ?? node.pinned?.address ?? node.target;
  if (!address) {
    throw new Error(
      `无法确定节点「${opts.nodeId}」的目标能力地址：请传入 address、snapshot，或在节点上设置 target / pinned.address`,
    );
  }

  const { def, scenario } = resolveCapabilityByAddress(opts.capabilities, address);
  const projected = projectScenario(def, scenario);
  const schema = projected.schema as {
    properties?: Record<string, JsonSchema>;
    required?: string[];
  };
  const props = schema.properties ?? {};
  const requiredSet = new Set(schema.required ?? []);

  const baseRaw =
    snapNode?.compiledInput !== undefined
      ? structuredClone(snapNode.compiledInput)
      : node.pinned?.inputTemplate !== undefined
        ? structuredClone(node.pinned.inputTemplate)
        : {};

  // 剔除场景 fixed 字段（async-exec 严格校验会拒绝由调用方传入 fixed 字段）
  for (const fixedKey of Object.keys(projected.fixed)) {
    delete baseRaw[fixedKey];
  }

  const autoBind = opts.autoBindRefs !== false;
  let inputTemplate: Record<string, unknown> =
    autoBind && opts.snapshot
      ? (autoRebindRefs(baseRaw, buildUpstreamRefIndex(next, opts.nodeId, opts.snapshot)) as Record<string, unknown>)
      : baseRaw;

  // 显式固定为常量的字段
  if (opts.fixedValues) {
    for (const [k, v] of Object.entries(opts.fixedValues)) {
      if (k in projected.fixed) {
        throw new Error(`字段「${k}」是场景「${address}」的固定字段（fixed），无需也不能写入 fixedValues`);
      }
      if (v === undefined) delete inputTemplate[k];
      else inputTemplate[k] = structuredClone(v);
    }
  }

  // 提升为 WorkflowSlot 暴露给外部调用方的字段
  for (const exp of opts.exposeFields ?? []) {
    if (exp.field in projected.fixed) {
      throw new Error(`字段「${exp.field}」是场景「${address}」的固定字段（fixed），不能暴露为插槽`);
    }
    const propSchema = props[exp.field] as Record<string, unknown> | undefined;
    if (!propSchema) {
      throw new Error(`能力「${address}」的入参 Schema 中不存在字段「${exp.field}」`);
    }
    const slot = buildExposedSlot(exp, propSchema, requiredSet.has(exp.field));
    const existingIdx = next.slots.findIndex((s) => s.name === slot.name);
    if (existingIdx >= 0) next.slots[existingIdx] = slot;
    else next.slots.push(slot);

    const guaranteed = Boolean(slot.required) || slot.default !== undefined;
    inputTemplate[exp.field] = guaranteed
      ? `{{start.slots.${slot.name}}}`
      : `{{start.slots.${slot.name}?}}`;
  }

  node.pinned = {
    address,
    inputTemplate,
  };
  return next;
}

/**
 * 一键解除节点的 pinned 固化，切回动态 AI 路由态（不破坏原本的 prompt / requirements / target）。
 * 纯函数，返回新的 WorkflowSpec。
 */
export function unpinNode(spec: WorkflowSpec, nodeId: string): WorkflowSpec {
  const next = structuredClone(spec);
  const node = findGenerateNode(next, nodeId);
  delete node.pinned;
  return next;
}

function makeSyntheticAsset(kind: WorkflowMediaKind, label: string): WorkflowAsset {
  const ext = kind === "video" ? "mp4" : kind === "audio" ? "mp3" : kind === "model3d" ? "glb" : "png";
  return {
    kind,
    url: `https://synthetic.example.com/${encodeURIComponent(label)}.${ext}`,
    label,
  };
}

function buildSyntheticSlotValue(slot: WorkflowSlot): ResolvedSlotValue | undefined {
  if (isMediaKind(slot.kind)) {
    const mediaKind = slot.kind as WorkflowMediaKind;
    if (slot.presets?.length) {
      return { name: slot.name, kind: slot.kind, assets: [slot.presets[0].asset], presetId: slot.presets[0].id };
    }
    return { name: slot.name, kind: slot.kind, assets: [makeSyntheticAsset(mediaKind, slot.name)] };
  }
  if (slot.default !== undefined) {
    return { name: slot.name, kind: slot.kind, value: slot.default, text: String(slot.default) };
  }
  if (slot.options?.length) {
    const v = slot.options[0].value;
    return { name: slot.name, kind: slot.kind, value: v, text: String(v) };
  }
  if (!slot.required) {
    return undefined;
  }
  if (slot.kind === "number") {
    const num = slot.constraints?.min ?? 1;
    return { name: slot.name, kind: "number", value: num, text: String(num) };
  }
  if (slot.kind === "boolean") {
    return { name: slot.name, kind: "boolean", value: true, text: "true" };
  }
  return { name: slot.name, kind: slot.kind, value: `sample_${slot.name}`, text: `sample_${slot.name}` };
}

function buildSyntheticRuntimeCtx(
  spec: WorkflowSpec,
  slotOverrides: Record<string, ResolvedSlotValue | undefined> = {},
): RuntimeRefContext {
  const resolvedSlots: Record<string, ResolvedSlotValue> = {};
  for (const slot of spec.slots) {
    const v = slot.name in slotOverrides ? slotOverrides[slot.name] : buildSyntheticSlotValue(slot);
    if (v !== undefined) resolvedSlots[slot.name] = v;
  }

  const nodeOutputs = new Map<string, NodeOutput>();
  const nodesById = new Map(spec.nodes.map((n) => [n.id, n]));
  for (const node of spec.nodes) {
    if (node.type === "llm") {
      const fields: Record<string, unknown> = {};
      for (const f of node.outputFields ?? []) {
        fields[f.name] = `sample_${f.name}`;
      }
      nodeOutputs.set(node.id, {
        text: `sample_${node.id}`,
        ...(Object.keys(fields).length ? { fields } : {}),
        assets: [],
      });
    } else if (node.type === "generate") {
      nodeOutputs.set(node.id, {
        assets: [makeSyntheticAsset(node.outputKind, node.id)],
      });
    }
  }

  return {
    spec,
    resolvedSlots,
    constantsByName: new Map((spec.constants ?? []).map((c) => [c.name, c])),
    nodeOutputs,
    nodesById,
  };
}

/**
 * 发布前静态体检：对工作流中全部 pinned 节点，用每个槽位的默认值、全部枚举选项及可选省略边界
 * 跑一遍本地零成本的 async-exec 严格 Schema 校验，确保上线后任意选项组合均不会报参数校验错。
 */
export function validatePinnedWorkflow(
  spec: WorkflowSpec,
  capabilities: readonly CapabilityDef[],
): PinnedWorkflowValidationResult {
  const issues: PinnedValidationIssue[] = [];
  const checkedNodes: string[] = [];

  const graphCheck = validateWorkflowSpec(spec);
  if (!graphCheck.valid) {
    for (const msg of graphCheck.issues) {
      issues.push({ message: msg });
    }
    return { valid: false, checkedNodes, issues };
  }

  const slotsByName = new Map(spec.slots.map((s) => [s.name, s]));

  for (const node of spec.nodes) {
    if (node.type !== "generate" || !node.pinned) continue;
    checkedNodes.push(node.id);

    let resolvedCap: { def: CapabilityDef; capabilityId: string; scenario?: string };
    try {
      resolvedCap = resolveCapabilityByAddress(capabilities, node.pinned.address);
    } catch (err) {
      issues.push({
        nodeId: node.id,
        address: node.pinned.address,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const runVariant = (variantLabel: string, overrides: Record<string, ResolvedSlotValue | undefined> = {}) => {
      const ctx = buildSyntheticRuntimeCtx(spec, overrides);
      let resolvedInput: unknown;
      try {
        resolvedInput = resolvePinnedTemplate(node.pinned!.inputTemplate, ctx);
      } catch (err) {
        issues.push({
          nodeId: node.id,
          address: node.pinned!.address,
          variant: variantLabel,
          message: `模板解析失败：${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      const check = validateScenarioInput(resolvedCap.def, resolvedCap.scenario, resolvedInput);
      if (!check.ok) {
        issues.push({
          nodeId: node.id,
          address: node.pinned!.address,
          variant: variantLabel,
          message: `入参校验失败：${check.issues.join("; ")}`,
        });
      }
    };

    // 1. 基准默认组合
    runVariant("default");

    // 2. 遍历该节点引用的每个插槽的所有枚举选项 + 可选省略边界
    const refs = extractRefsFromUnknown(node.pinned.inputTemplate);
    const touchedSlots = new Set<string>();
    for (const raw of refs) {
      const parsed = parseRef(raw);
      if (parsed?.kind === "slots") touchedSlots.add(parsed.key);
    }

    for (const slotName of touchedSlots) {
      const slot = slotsByName.get(slotName);
      if (!slot) continue;
      if (slot.options?.length) {
        for (const opt of slot.options) {
          runVariant(`slot:${slotName}=${String(opt.value)}`, {
            [slotName]: { name: slotName, kind: slot.kind, value: opt.value, text: String(opt.value) },
          });
        }
      }
      if (!slot.required && slot.default === undefined) {
        runVariant(`slot:${slotName}=<omitted>`, { [slotName]: undefined });
      }
    }
  }

  return {
    valid: issues.length === 0,
    checkedNodes,
    issues,
  };
}
