import type {
  NodeOutput,
  ResolvedSlotValue,
  WorkflowAsset,
  WorkflowConstant,
  WorkflowNode,
  WorkflowSpec,
} from "./types.js";

export type ParsedRef =
  | { raw: string; nodeId: "start"; kind: "slots"; key: string; optional?: boolean }
  | { raw: string; nodeId: "start"; kind: "constants"; key: string; optional?: boolean }
  | { raw: string; nodeId: string; kind: "text"; optional?: boolean }
  | { raw: string; nodeId: string; kind: "fields"; key: string; optional?: boolean }
  | { raw: string; nodeId: string; kind: "outputs"; index: number | "*"; optional?: boolean };

const REF_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

export function extractRefs(text: unknown): string[] {
  if (typeof text !== "string" || !text) return [];
  const results: string[] = [];
  for (const match of text.matchAll(REF_PATTERN)) {
    const expr = match[1]?.trim();
    if (expr) results.push(expr);
  }
  return results;
}

export function extractRefsFromUnknown(value: unknown): string[] {
  const refs: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      refs.push(...extractRefs(node));
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item);
    } else if (node && typeof node === "object") {
      for (const item of Object.values(node as Record<string, unknown>)) visit(item);
    }
  };
  visit(value);
  return refs;
}

export function parseRef(raw: string): ParsedRef | null {
  const trimmed = raw.trim();
  const optional = trimmed.endsWith("?");
  const body = optional ? trimmed.slice(0, -1).trim() : trimmed;
  if (!body) return null;
  const parts = body.split(".");
  if (parts.length < 2) return null;
  const [nodeId, kind, ...rest] = parts;
  if (!nodeId || !kind) return null;
  const optFlag = optional ? { optional: true as const } : {};

  if (kind === "slots") {
    if (nodeId !== "start" || rest.length === 0) return null;
    return { raw: trimmed, nodeId: "start", kind: "slots", key: rest.join("."), ...optFlag };
  }
  if (kind === "constants") {
    if (nodeId !== "start" || rest.length === 0) return null;
    return { raw: trimmed, nodeId: "start", kind: "constants", key: rest.join("."), ...optFlag };
  }
  if (kind === "text") {
    if (rest.length !== 0) return null;
    return { raw: trimmed, nodeId, kind: "text", ...optFlag };
  }
  if (kind === "fields") {
    if (rest.length === 0) return null;
    return { raw: trimmed, nodeId, kind: "fields", key: rest.join("."), ...optFlag };
  }
  if (kind === "outputs") {
    if (rest.length !== 1) return null;
    if (rest[0] === "*") {
      return { raw: trimmed, nodeId, kind: "outputs", index: "*", ...optFlag };
    }
    if (/^(0|[1-9]\d*)$/.test(rest[0])) {
      return { raw: trimmed, nodeId, kind: "outputs", index: Number(rest[0]), ...optFlag };
    }
    return null;
  }
  return null;
}

export function isMediaKind(kind: string): boolean {
  return kind === "image" || kind === "video" || kind === "audio" || kind === "model3d";
}

export interface RuntimeRefContext {
  spec: WorkflowSpec;
  resolvedSlots: Record<string, ResolvedSlotValue>;
  constantsByName: Map<string, WorkflowConstant>;
  nodeOutputs: Map<string, NodeOutput>;
  nodesById: Map<string, WorkflowNode>;
}

export interface ResolvedRefValue {
  kind: "text" | "assets";
  text?: string;
  /** 保留原始强类型值（number / boolean / string / JSON 对象），供 pinned 模板零损还原 */
  value?: unknown;
  assets?: WorkflowAsset[];
  sourceLabel: string;
}

class MissingOptionalRefError extends Error {}

export function resolveParsedRef(parsed: ParsedRef, ctx: RuntimeRefContext): ResolvedRefValue {
  if (parsed.kind === "slots") {
    const slot = ctx.resolvedSlots[parsed.key];
    if (!slot) {
      if (parsed.optional) throw new MissingOptionalRefError(parsed.raw);
      throw new Error(`引用 {{${parsed.raw}}} 的插槽「${parsed.key}」未提供值`);
    }
    if (isMediaKind(slot.kind)) {
      const assets = slot.assets ?? [];
      if (!assets.length) {
        if (parsed.optional) throw new MissingOptionalRefError(parsed.raw);
        throw new Error(`引用 {{${parsed.raw}}} 的媒体插槽「${parsed.key}」为空`);
      }
      return {
        kind: "assets",
        assets: assets.map((a) => ({ ...a, label: a.label ?? `插槽「${parsed.key}」` })),
        sourceLabel: `插槽「${parsed.key}」`,
      };
    }
    const val = slot.value !== undefined ? slot.value : (slot.text ?? "");
    return {
      kind: "text",
      text: slot.text ?? String(val),
      value: val,
      sourceLabel: `插槽「${parsed.key}」`,
    };
  }

  if (parsed.kind === "constants") {
    const constant = ctx.constantsByName.get(parsed.key);
    if (!constant) {
      throw new Error(`引用 {{${parsed.raw}}} 的常量「${parsed.key}」不存在`);
    }
    if (isMediaKind(constant.kind)) {
      if (!constant.asset) {
        throw new Error(`引用 {{${parsed.raw}}} 的媒体常量「${parsed.key}」缺少 asset`);
      }
      return {
        kind: "assets",
        assets: [{ ...constant.asset, label: constant.asset.label ?? `常量「${parsed.key}」` }],
        sourceLabel: `常量「${parsed.key}」`,
      };
    }
    return {
      kind: "text",
      text: constant.value ?? "",
      sourceLabel: `常量「${parsed.key}」`,
    };
  }

  const out = ctx.nodeOutputs.get(parsed.nodeId);
  const node = ctx.nodesById.get(parsed.nodeId);
  const nodeTitle = node && "title" in node && node.title ? node.title : parsed.nodeId;
  if (!out) {
    throw new Error(`引用 {{${parsed.raw}}} 的上游节点「${nodeTitle}」尚未产出结果`);
  }

  if (parsed.kind === "text") {
    const text =
      typeof out.text === "string"
        ? out.text
        : out.fields
          ? JSON.stringify(out.fields, null, 2)
          : "";
    return { kind: "text", text, sourceLabel: `节点「${nodeTitle}」文本` };
  }

  if (parsed.kind === "fields") {
    const val = out.fields?.[parsed.key];
    if (val === undefined) {
      if (parsed.optional) throw new MissingOptionalRefError(parsed.raw);
      throw new Error(`引用 {{${parsed.raw}}} 的字段「${parsed.key}」在节点「${nodeTitle}」输出中不存在`);
    }
    const text =
      typeof val === "string"
        ? val
        : typeof val === "number" || typeof val === "boolean"
          ? String(val)
          : JSON.stringify(val);
    return { kind: "text", text, value: val, sourceLabel: `节点「${nodeTitle}」字段 ${parsed.key}` };
  }

  // outputs
  const assets = out.assets ?? [];
  if (parsed.index === "*") {
    if (!assets.length) {
      if (parsed.optional) throw new MissingOptionalRefError(parsed.raw);
      throw new Error(`引用 {{${parsed.raw}}} 的上游节点「${nodeTitle}」没有媒体产出`);
    }
    return {
      kind: "assets",
      assets: assets.map((a, idx) => ({
        ...a,
        label: a.label ?? `${nodeTitle} 产出 #${idx + 1}`,
      })),
      sourceLabel: `节点「${nodeTitle}」全部产出`,
    };
  }

  const picked = assets[parsed.index];
  if (!picked) {
    if (parsed.optional) throw new MissingOptionalRefError(parsed.raw);
    throw new Error(
      `引用 {{${parsed.raw}}} 越界：节点「${nodeTitle}」实际仅有 ${assets.length} 项媒体产出`,
    );
  }
  return {
    kind: "assets",
    assets: [
      {
        ...picked,
        label: picked.label ?? `${nodeTitle} 产出 #${parsed.index + 1}`,
      },
    ],
    sourceLabel: `节点「${nodeTitle}」产出 #${parsed.index + 1}`,
  };
}

export interface InterpolatedResult {
  text: string;
  collectedAssets: Array<{ asset: WorkflowAsset; roleHint: string }>;
}

/**
 * 将模板字符串中的 `{{...}}` 插值：
 * - 文本引用直接替换为文本内容；
 * - 媒体引用收集到 collectedAssets，并在正文中替换为简洁可读的语义指代（不泄露原始 URL）。
 */
export function interpolateTemplate(
  template: string | undefined,
  ctx: RuntimeRefContext,
): InterpolatedResult {
  if (!template) return { text: "", collectedAssets: [] };
  const collectedAssets: Array<{ asset: WorkflowAsset; roleHint: string }> = [];
  const seenUrls = new Map<string, number>();

  const registerAsset = (asset: WorkflowAsset, roleHint: string): string => {
    const key = `${asset.kind}:${asset.url}`;
    const existing = seenUrls.get(key);
    if (existing !== undefined) {
      return `参考素材#${existing + 1}${asset.label ? `(${asset.label})` : ""}`;
    }
    const idx = collectedAssets.length;
    seenUrls.set(key, idx);
    collectedAssets.push({ asset, roleHint });
    return `参考素材#${idx + 1}${asset.label ? `(${asset.label})` : ""}`;
  };

  const text = template.replace(REF_PATTERN, (_, rawExpr: string) => {
    const parsed = parseRef(rawExpr);
    if (!parsed) {
      throw new Error(`无效的引用语法：{{${rawExpr}}}`);
    }
    let resolved: ResolvedRefValue;
    try {
      resolved = resolveParsedRef(parsed, ctx);
    } catch (err) {
      if (err instanceof MissingOptionalRefError) return "";
      throw err;
    }
    if (resolved.kind === "text") {
      return resolved.text ?? "";
    }
    const tags = (resolved.assets ?? []).map((asset) =>
      registerAsset(asset, asset.label || resolved.sourceLabel),
    );
    return tags.join("、");
  });

  return { text, collectedAssets };
}

const PINNED_OMIT = Symbol("pinned_omit");

function resolvePinnedInner(template: unknown, ctx: RuntimeRefContext): unknown {
  if (typeof template === "string") {
    const exactMatch = template.trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
    if (exactMatch) {
      const parsed = parseRef(exactMatch[1]);
      if (!parsed) throw new Error(`pinned 模板中的引用无效：{{${exactMatch[1]}}}`);
      let resolved: ResolvedRefValue;
      try {
        resolved = resolveParsedRef(parsed, ctx);
      } catch (err) {
        if (err instanceof MissingOptionalRefError) return PINNED_OMIT;
        throw err;
      }
      if (resolved.kind === "text") {
        return resolved.value !== undefined ? resolved.value : (resolved.text ?? "");
      }
      const assets = resolved.assets ?? [];
      if (parsed.kind === "outputs" && parsed.index === "*") {
        return assets.map((a) => a.url);
      }
      return assets.length === 1 ? assets[0].url : assets.map((a) => a.url);
    }
    return template.replace(REF_PATTERN, (_, rawExpr: string) => {
      const parsed = parseRef(rawExpr);
      if (!parsed) throw new Error(`pinned 模板中的引用无效：{{${rawExpr}}}`);
      let resolved: ResolvedRefValue;
      try {
        resolved = resolveParsedRef(parsed, ctx);
      } catch (err) {
        if (err instanceof MissingOptionalRefError) return "";
        throw err;
      }
      if (resolved.kind === "text") return resolved.text ?? "";
      return resolved.assets?.[0]?.url ?? "";
    });
  }
  if (Array.isArray(template)) {
    const out: unknown[] = [];
    for (const item of template) {
      const r = resolvePinnedInner(item, ctx);
      if (r !== PINNED_OMIT) out.push(r);
    }
    return out;
  }
  if (template && typeof template === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template as Record<string, unknown>)) {
      const r = resolvePinnedInner(v, ctx);
      if (r !== PINNED_OMIT) out[k] = r;
    }
    return out;
  }
  return template;
}

/**
 * 用于 pinned 节点（确定性 replay）的模板替换：
 * - 整串单引用 `{{...}}` 保留原始类型（number / boolean / string / 媒体 URL 或数组）；
 * - 末尾带 `?` 的可选引用（如 `{{start.slots.seed?}}`）在值缺失时自动从父对象/数组中省略（插值中为空串）；
 * - 否则按普通文本插值。
 */
export function resolvePinnedTemplate(
  template: unknown,
  ctx: RuntimeRefContext,
): unknown {
  const res = resolvePinnedInner(template, ctx);
  return res === PINNED_OMIT ? undefined : res;
}
