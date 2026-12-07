import { createVault, extractJsonObject, type InputAsset } from "@miragari/aigc-router";
import type {
  MissingSlotPrompt,
  ResolvedSlotValue,
  SlotConstraints,
  SlotInputValue,
  SlotScalarValue,
  WorkflowAsset,
  WorkflowEvent,
  WorkflowLlmAdapter,
  WorkflowMediaKind,
  WorkflowSlot,
  WorkflowSpec,
} from "./types.js";
import { resolveSlotInputs, validateWorkflowSpec } from "./validator.js";

export interface WorkflowCatalogSummary {
  id: string;
  name: string;
  version?: string;
  summary: string;
  whenToUse?: string[];
  whenNotToUse?: string[];
  tags?: string[];
  nodeCount: number;
  slots: Array<{
    name: string;
    label: string;
    kind: WorkflowSlot["kind"];
    required: boolean;
    hasOptions: boolean;
    hasPresets: boolean;
    allowUpload?: boolean;
  }>;
  outputs: Array<{ name: string; kind: string; description?: string }>;
}

/**
 * 面向插件 / Agent 的工作流目录：
 * - 注册时强制执行静态图校验；
 * - 提供渐进式披露目录（listSummaries / buildCatalogPrompt），不撑爆上下文。
 */
export class WorkflowCatalog {
  private readonly items = new Map<string, WorkflowSpec>();

  constructor(initial?: WorkflowSpec[]) {
    if (initial) {
      for (const spec of initial) this.register(spec);
    }
  }

  register(spec: WorkflowSpec): void {
    const check = validateWorkflowSpec(spec);
    if (!check.valid) {
      throw new Error(
        `注册工作流「${spec?.meta?.id ?? "unknown"}」失败：\n- ${check.issues.join("\n- ")}`,
      );
    }
    this.items.set(spec.meta.id, structuredClone(spec));
  }

  unregister(workflowId: string): boolean {
    return this.items.delete(workflowId);
  }

  get(workflowId: string): WorkflowSpec | undefined {
    const found = this.items.get(workflowId);
    return found ? structuredClone(found) : undefined;
  }

  list(): WorkflowSpec[] {
    return [...this.items.values()].map((s) => structuredClone(s));
  }

  listSummaries(): WorkflowCatalogSummary[] {
    return [...this.items.values()].map((spec) => ({
      id: spec.meta.id,
      name: spec.meta.name,
      ...(spec.meta.version ? { version: spec.meta.version } : {}),
      summary: spec.meta.summary,
      ...(spec.meta.whenToUse ? { whenToUse: spec.meta.whenToUse } : {}),
      ...(spec.meta.whenNotToUse ? { whenNotToUse: spec.meta.whenNotToUse } : {}),
      ...(spec.meta.tags ? { tags: spec.meta.tags } : {}),
      nodeCount: spec.nodes.filter((n) => n.type === "llm" || n.type === "generate").length,
      slots: spec.slots.map((s) => ({
        name: s.name,
        label: s.label ?? s.name,
        kind: s.kind,
        required: Boolean(s.required),
        hasOptions: Boolean(s.options?.length),
        hasPresets: Boolean(s.presets?.length),
        ...(s.allowUpload !== undefined ? { allowUpload: s.allowUpload } : {}),
      })),
      outputs: spec.outputs.map((o) => ({
        name: o.name,
        kind: o.kind,
        ...(o.description ? { description: o.description } : {}),
      })),
    }));
  }

  inspect(workflowId: string): {
    meta: WorkflowSpec["meta"];
    slots: WorkflowSlot[];
    outputs: WorkflowSpec["outputs"];
    tool: WorkflowToolDefinition;
  } | undefined {
    const spec = this.items.get(workflowId);
    if (!spec) return undefined;
    return {
      meta: structuredClone(spec.meta),
      slots: structuredClone(spec.slots),
      outputs: structuredClone(spec.outputs),
      tool: workflowToTool(spec),
    };
  }

  /** 生成给主 Agent / 插件路由使用的极简工作流目录文本 */
  buildCatalogPrompt(): string {
    const summaries = this.listSummaries();
    if (summaries.length === 0) return "（当前暂无已注册的固化工作流）";
    return summaries
      .map((s) => {
        const slotDesc = s.slots
          .map((sl) => `${sl.name}:${sl.kind}${sl.required ? "*" : ""}`)
          .join(", ");
        const lines = [
          `- [${s.id}] ${s.name}: ${s.summary}`,
          `  插槽: ${slotDesc || "无"} | 步骤数: ${s.nodeCount} | 产出: ${s.outputs.map((o) => `${o.name}(${o.kind})`).join(", ")}`,
        ];
        if (s.whenToUse?.length) lines.push(`  适用: ${s.whenToUse.join("；")}`);
        if (s.whenNotToUse?.length) lines.push(`  不适用: ${s.whenNotToUse.join("；")}`);
        return lines.join("\n");
      })
      .join("\n");
  }
}

export interface WorkflowToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: false;
  };
}

function sanitizeToolName(id: string): string {
  return `workflow_${id.replace(/[^a-zA-Z0-9_]/g, "_").replace(/_+/g, "_")}`;
}

/**
 * 将任意 WorkflowSpec 直接转换为标准 Function Calling / MCP Tool 定义，
 * 外部 Agent / Cindy 插件零胶水代码即可挂载调用。
 */
export function workflowToTool(spec: WorkflowSpec): WorkflowToolDefinition {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];

  for (const slot of spec.slots) {
    const descParts: string[] = [];
    if (slot.label && slot.label !== slot.name) descParts.push(`名称：${slot.label}`);
    if (slot.description) descParts.push(slot.description);

    if (slot.kind === "number") {
      const prop: Record<string, unknown> = {
        type: slot.constraints?.integer ? "integer" : "number",
      };
      if (slot.constraints?.min !== undefined) prop.minimum = slot.constraints.min;
      if (slot.constraints?.max !== undefined) prop.maximum = slot.constraints.max;
      if (slot.options?.length && !slot.allowCustom) {
        prop.enum = slot.options.map((o) => o.value);
      }
      if (slot.default !== undefined) prop.default = slot.default;
      prop.description = descParts.join("。");
      properties[slot.name] = prop;
    } else if (slot.kind === "boolean") {
      const prop: Record<string, unknown> = { type: "boolean" };
      if (slot.default !== undefined) prop.default = slot.default;
      prop.description = descParts.join("。");
      properties[slot.name] = prop;
    } else if (slot.kind === "choice" || slot.kind === "text") {
      const optVals = slot.options?.map((o) => o.value) ?? [];
      const inferredType =
        slot.kind === "choice" && optVals.length > 0
          ? optVals.every((v) => typeof v === "number")
            ? optVals.every((v) => Number.isInteger(v))
              ? "integer"
              : "number"
            : optVals.every((v) => typeof v === "boolean")
              ? "boolean"
              : optVals.every((v) => typeof v === "string")
                ? "string"
                : undefined
          : "string";
      const prop: Record<string, unknown> = inferredType ? { type: inferredType } : {};
      if (slot.options?.length) {
        const optText = slot.options
          .map((o) => `${String(o.value)}(${o.label}${o.description ? `: ${o.description}` : ""})`)
          .join("；");
        descParts.push(`可选值：${optText}`);
        if (slot.kind === "choice" && !slot.allowCustom) {
          prop.enum = optVals;
        }
      }
      if (slot.default !== undefined) prop.default = slot.default;
      if (slot.constraints?.minLength !== undefined) prop.minLength = slot.constraints.minLength;
      if (slot.constraints?.maxLength !== undefined) prop.maxLength = slot.constraints.maxLength;
      if (slot.constraints?.pattern) prop.pattern = slot.constraints.pattern;
      prop.description = descParts.join("。");
      properties[slot.name] = prop;
    } else {
      // 媒体槽位：支持 URL 或 preset:<id>
      const itemSchema: Record<string, unknown> = { type: "string" };
      if (slot.presets?.length) {
        const presetList = slot.presets
          .map((p) => `"preset:${p.id}"(${p.label}${p.description ? `: ${p.description}` : ""})`)
          .join("；");
        descParts.push(`预设素材：${presetList}`);
        if (slot.allowUpload === false) {
          descParts.push("严格仅限选择上述预设，不支持自定义 URL");
          itemSchema.enum = slot.presets.map((p) => `preset:${p.id}`);
        } else {
          descParts.push("支持传入上述 preset:<id> 或任意可访问的媒体 URL");
        }
      } else {
        descParts.push(`请传入 ${slot.kind} 类型的媒体 URL`);
      }

      if (slot.multiple) {
        properties[slot.name] = {
          type: "array",
          items: itemSchema,
          ...(slot.constraints?.maxItems ? { maxItems: slot.constraints.maxItems } : {}),
          description: descParts.join("。"),
        };
      } else {
        properties[slot.name] = {
          ...itemSchema,
          ...(slot.default !== undefined ? { default: slot.default } : {}),
          description: descParts.join("。"),
        };
      }
    }

    if (slot.required && slot.default === undefined) {
      required.push(slot.name);
    }
  }

  const descLines = [spec.meta.name, spec.meta.summary];
  if (spec.meta.whenToUse?.length) {
    descLines.push(`适用场景：${spec.meta.whenToUse.join("；")}`);
  }
  if (spec.meta.whenNotToUse?.length) {
    descLines.push(`不适用场景：${spec.meta.whenNotToUse.join("；")}`);
  }
  if (spec.outputs.length) {
    descLines.push(
      `产出：${spec.outputs.map((o) => `${o.name}(${o.kind}${o.description ? `: ${o.description}` : ""})`).join("、")}`,
    );
  }

  return {
    name: sanitizeToolName(spec.meta.id),
    description: descLines.join("\n"),
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export interface WorkflowUiSlotField {
  name: string;
  label: string;
  description?: string;
  kind: WorkflowSlot["kind"];
  widget: "textarea" | "select" | "number" | "toggle" | "preset-picker" | "media-upload";
  required: boolean;
  default?: SlotScalarValue;
  allowCustom?: boolean;
  allowUpload?: boolean;
  multiple?: boolean;
  options?: WorkflowSlot["options"];
  presets?: WorkflowSlot["presets"];
  constraints?: SlotConstraints;
}

export interface WorkflowUiSchema {
  workflowId: string;
  name: string;
  summary: string;
  fields: WorkflowUiSlotField[];
  outputs: WorkflowSpec["outputs"];
}

/**
 * 将 WorkflowSpec 转换为前端无字段映射的插槽表单 Schema（自动识别下拉/数字/开关/预设卡片/上传控件）。
 */
export function workflowToUiSchema(spec: WorkflowSpec): WorkflowUiSchema {
  const fields: WorkflowUiSlotField[] = spec.slots.map((slot) => {
    let widget: WorkflowUiSlotField["widget"] = "textarea";
    if (slot.kind === "choice") {
      widget = "select";
    } else if (slot.kind === "number") {
      widget = "number";
    } else if (slot.kind === "boolean") {
      widget = "toggle";
    } else if (slot.kind === "text") {
      widget = "textarea";
    } else if (slot.presets?.length) {
      widget = "preset-picker";
    } else {
      widget = "media-upload";
    }
    return {
      name: slot.name,
      label: slot.label ?? slot.name,
      ...(slot.description ? { description: slot.description } : {}),
      kind: slot.kind,
      widget,
      required: Boolean(slot.required),
      ...(slot.default !== undefined ? { default: slot.default } : {}),
      ...(slot.allowCustom !== undefined ? { allowCustom: slot.allowCustom } : {}),
      ...(slot.allowUpload !== undefined ? { allowUpload: slot.allowUpload } : {}),
      ...(slot.multiple !== undefined ? { multiple: slot.multiple } : {}),
      ...(slot.options ? { options: slot.options } : {}),
      ...(slot.presets ? { presets: slot.presets } : {}),
      ...(slot.constraints ? { constraints: slot.constraints } : {}),
    };
  });

  return {
    workflowId: spec.meta.id,
    name: spec.meta.name,
    summary: spec.meta.summary,
    fields,
    outputs: spec.outputs,
  };
}

export interface FillSlotsOptions {
  spec: WorkflowSpec;
  llm: WorkflowLlmAdapter;
  intent: string;
  assets?: WorkflowAsset[];
  /** 可选预先填好的部分插槽（AI 只补全其余插槽） */
  existingSlots?: Record<string, SlotInputValue | undefined>;
  signal?: AbortSignal;
  onEvent?: (event: WorkflowEvent) => void;
}

export type FillSlotsResult =
  | {
      status: "ready";
      slots: Record<string, SlotInputValue>;
      resolved: Record<string, ResolvedSlotValue>;
      summary: string;
    }
  | {
      status: "need_input";
      missing: MissingSlotPrompt[];
      partialSlots: Record<string, SlotInputValue>;
      summary: string;
    }
  | {
      status: "failed";
      message: string;
      issues: string[];
    };

function toRouterAssetKind(kind: WorkflowMediaKind): "image" | "video" | "audio" {
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  return "image";
}

/**
 * AI-First 自动填槽：
 * 传入一句自然语言 + 附件，由 LLM 自动把意图映射到工作流的 slots 与 presets，
 * 用 Vault 隔离真实 URL，缺必填项时 0 生图费返回结构化 need_input。
 */
export async function fillSlots(opts: FillSlotsOptions): Promise<FillSlotsResult> {
  opts.onEvent?.({ type: "fill_slots_start" });

  // 使用 aigc-router 的 Vault 保护真实素材 URL，不暴露给 LLM
  const inputAssets: InputAsset[] = (opts.assets ?? []).map((a) => ({
    kind: toRouterAssetKind(a.kind),
    url: a.url,
    ...(a.label ? { roleHint: a.label } : {}),
    ...(a.width ? { width: a.width } : {}),
    ...(a.height ? { height: a.height } : {}),
  }));
  const vault = createVault({ assets: inputAssets, lockPrompt: false });
  const assetByRef = new Map<string, WorkflowAsset>();
  vault.assets.forEach((va, idx) => {
    const orig = opts.assets?.[idx];
    if (orig) assetByRef.set(va.ref, orig);
  });

  const slotSpecsForLlm = opts.spec.slots.map((s) => ({
    name: s.name,
    label: s.label ?? s.name,
    kind: s.kind,
    required: Boolean(s.required),
    default: s.default,
    description: s.description,
    options: s.options,
    allowCustom: s.allowCustom,
    presets: s.presets?.map((p) => ({
      value: `preset:${p.id}`,
      label: p.label,
      description: p.description,
    })),
    allowUpload: s.allowUpload,
    multiple: s.multiple,
  }));

  const system = [
    "你是 AI-First 工作流插槽解析器。",
    "你的任务是根据用户的自然语言需求和已提供的附件占位符，填写目标工作流的 slots。",
    "规则：",
    "1. 只返回严格 JSON 对象，不要 markdown 代码块外多余解释。",
    "2. 返回格式：{ \"slots\": { \"<slotName>\": <value> }, \"summary\": \"一句话说明本次参数理解\" }。",
    "3. 媒体插槽的值：优先匹配合适的预设（填 \"preset:<id>\"）；若用户附带了素材，必须原样填写占位符（如 \"$IMG_1\"），绝对不要编造 URL！",
    "4. choice 插槽若 allowCustom !== true，值必须严格匹配 options[].value。",
    "5. 若用户没有提及某可选插槽，省略该字段（不要乱猜），系统会自动使用默认值。",
    "6. 若用户没有提供某必填插槽且也没有可用附件或默认值，省略该字段，系统会自动生成追问。",
  ].join("\n");

  const userLines = [
    `工作流：${opts.spec.meta.name} (${opts.spec.meta.id})`,
    `说明：${opts.spec.meta.summary}`,
    `插槽定义：\n${JSON.stringify(slotSpecsForLlm, null, 2)}`,
    opts.spec.meta.examples?.length
      ? `参考示例：\n${JSON.stringify(opts.spec.meta.examples, null, 2)}`
      : "",
    vault.assets.length
      ? `用户随本次请求附带的素材（填写媒体插槽时只能引用这些占位符）：\n${vault.assets
          .map((a) => `- ${a.ref} (${a.kind}${a.roleHint ? ` · ${a.roleHint}` : ""})`)
          .join("\n")}`
      : "用户本次未附带外部素材文件。",
    opts.existingSlots && Object.keys(opts.existingSlots).length
      ? `已预先填入的插槽：${JSON.stringify(Object.keys(opts.existingSlots))}`
      : "",
    `用户需求：\n${opts.intent}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let parsed: Record<string, unknown>;
  try {
    const resp = await opts.llm.complete({
      system,
      messages: [{ role: "user", content: userLines }],
      jsonMode: true,
      temperature: 0.1,
      signal: opts.signal,
      task: {
        kind: "fill_slots",
        workflowId: opts.spec.meta.id,
        slotNames: opts.spec.slots.map((s) => s.name),
      },
    });
    const extracted = extractJsonObject(resp.text);
    if (!extracted.ok) {
      const message = `AI 填槽返回内容不是有效 JSON 对象：${extracted.error}`;
      opts.onEvent?.({ type: "fill_slots_done", status: "failed", summary: message });
      return { status: "failed", message, issues: [message] };
    }
    parsed = extracted.value;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    opts.onEvent?.({ type: "fill_slots_done", status: "failed", summary: message });
    return { status: "failed", message, issues: [message] };
  }

  const rawSlots =
    parsed.slots && typeof parsed.slots === "object" && !Array.isArray(parsed.slots)
      ? (parsed.slots as Record<string, unknown>)
      : {};
  const summary = typeof parsed.summary === "string" ? parsed.summary : "已完成意图到插槽的解析";

  // 合并已有插槽 + 还原 Vault 占位符为真实 WorkflowAsset
  const merged: Record<string, SlotInputValue> = {};
  for (const [k, v] of Object.entries(opts.existingSlots ?? {})) {
    if (v !== undefined) merged[k] = v;
  }

  const hydrateValue = (val: unknown): SlotInputValue | undefined => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) return undefined;
      const fromVault = assetByRef.get(trimmed);
      if (fromVault) return fromVault;
      return trimmed;
    }
    if (Array.isArray(val)) {
      const items: Array<string | WorkflowAsset> = [];
      for (const item of val) {
        if (typeof item === "string") {
          const fromVault = assetByRef.get(item.trim());
          items.push(fromVault ?? item.trim());
        }
      }
      if (!items.length) return undefined;
      if (items.every((i) => typeof i === "string")) return items as string[];
      return items.map((i) =>
        typeof i === "string" ? { kind: "image", url: i } : i,
      ) as WorkflowAsset[];
    }
    return undefined;
  };

  for (const slot of opts.spec.slots) {
    if (merged[slot.name] !== undefined) continue;
    const raw = rawSlots[slot.name];
    if (raw === undefined || raw === null) continue;
    const hydrated = hydrateValue(raw);
    if (hydrated !== undefined) merged[slot.name] = hydrated;
  }

  const check = resolveSlotInputs(opts.spec, merged);
  if (check.errors.length > 0) {
    opts.onEvent?.({ type: "fill_slots_done", status: "failed", summary: check.errors[0] });
    return {
      status: "failed",
      message: check.errors.join("；"),
      issues: check.errors,
    };
  }
  if (check.missing.length > 0) {
    opts.onEvent?.({ type: "fill_slots_done", status: "need_input", summary });
    return {
      status: "need_input",
      missing: check.missing,
      partialSlots: merged,
      summary,
    };
  }

  opts.onEvent?.({ type: "fill_slots_done", status: "ready", summary });
  return {
    status: "ready",
    slots: merged,
    resolved: check.resolved,
    summary,
  };
}
