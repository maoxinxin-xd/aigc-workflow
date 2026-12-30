import type { CapabilityDef } from "@miragari/async-exec/core";
import type { SlotScalarValue, WorkflowRunSnapshot, WorkflowSpec } from "./types.js";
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
/**
 * 检查某个 generate 节点对应的目标能力入参 Schema 与当前快照值，
 * 列出所有可固定或可暴露为 WorkflowSlot 的字段、合法枚举、范围约束及推荐上游引用。
 */
export declare function inspectPinCandidates(spec: WorkflowSpec, nodeId: string, capabilities: readonly CapabilityDef[], snapshot?: WorkflowRunSnapshot): PinCandidateReport;
/**
 * 将某个 generate 节点模板化并固化为 0 LLM 成本的 `pinned` 节点：
 * - 自动从 snapshot 反代上游媒体 URL / 文本为 `{{...}}` 引用；
 * - 自动剔除场景 `fixed` 字段（由 async-exec 自动合入）；
 * - 支持将指定参数固定为常量（`fixedValues`），并将指定参数提升为带合法枚举/约束的 `WorkflowSlot`（`exposeFields`）。
 * 纯函数，返回新的 WorkflowSpec，不修改原对象。
 */
export declare function templatizePinnedNode(spec: WorkflowSpec, opts: TemplatizePinnedNodeOptions): WorkflowSpec;
/**
 * 一键解除节点的 pinned 固化，切回动态 AI 路由态（不破坏原本的 prompt / requirements / target）。
 * 纯函数，返回新的 WorkflowSpec。
 */
export declare function unpinNode(spec: WorkflowSpec, nodeId: string): WorkflowSpec;
/**
 * 发布前静态体检：对工作流中全部 pinned 节点，用每个槽位的默认值、全部枚举选项及可选省略边界
 * 跑一遍本地零成本的 async-exec 严格 Schema 校验，确保上线后任意选项组合均不会报参数校验错。
 */
export declare function validatePinnedWorkflow(spec: WorkflowSpec, capabilities: readonly CapabilityDef[]): PinnedWorkflowValidationResult;
