import type { NodeOutput, ResolvedSlotValue, WorkflowAsset, WorkflowConstant, WorkflowNode, WorkflowSpec } from "./types.js";
export type ParsedRef = {
    raw: string;
    nodeId: "start";
    kind: "slots";
    key: string;
    optional?: boolean;
} | {
    raw: string;
    nodeId: "start";
    kind: "constants";
    key: string;
    optional?: boolean;
} | {
    raw: string;
    nodeId: string;
    kind: "text";
    optional?: boolean;
} | {
    raw: string;
    nodeId: string;
    kind: "fields";
    key: string;
    optional?: boolean;
} | {
    raw: string;
    nodeId: string;
    kind: "outputs";
    index: number | "*";
    optional?: boolean;
};
export declare function extractRefs(text: unknown): string[];
export declare function extractRefsFromUnknown(value: unknown): string[];
export declare function parseRef(raw: string): ParsedRef | null;
export declare function isMediaKind(kind: string): boolean;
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
export declare function resolveParsedRef(parsed: ParsedRef, ctx: RuntimeRefContext): ResolvedRefValue;
export interface InterpolatedResult {
    text: string;
    collectedAssets: Array<{
        asset: WorkflowAsset;
        roleHint: string;
    }>;
}
/**
 * 将模板字符串中的 `{{...}}` 插值：
 * - 文本引用直接替换为文本内容；
 * - 媒体引用收集到 collectedAssets，并在正文中替换为简洁可读的语义指代（不泄露原始 URL）。
 */
export declare function interpolateTemplate(template: string | undefined, ctx: RuntimeRefContext): InterpolatedResult;
/**
 * 用于 pinned 节点（确定性 replay）的模板替换：
 * - 整串单引用 `{{...}}` 保留原始类型（number / boolean / string / 媒体 URL 或数组）；
 * - 末尾带 `?` 的可选引用（如 `{{start.slots.seed?}}`）在值缺失时自动从父对象/数组中省略（插值中为空串）；
 * - 否则按普通文本插值。
 */
export declare function resolvePinnedTemplate(template: unknown, ctx: RuntimeRefContext): unknown;
