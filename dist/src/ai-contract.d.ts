import type { MissingSlotPrompt, ResolvedSlotValue, SlotConstraints, SlotInputValue, SlotScalarValue, WorkflowAsset, WorkflowEvent, WorkflowLlmAdapter, WorkflowSlot, WorkflowSpec } from "./types.js";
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
    outputs: Array<{
        name: string;
        kind: string;
        description?: string;
    }>;
}
/**
 * 面向插件 / Agent 的工作流目录：
 * - 注册时强制执行静态图校验；
 * - 提供渐进式披露目录（listSummaries / buildCatalogPrompt），不撑爆上下文。
 */
export declare class WorkflowCatalog {
    private readonly items;
    constructor(initial?: WorkflowSpec[]);
    register(spec: WorkflowSpec): void;
    unregister(workflowId: string): boolean;
    get(workflowId: string): WorkflowSpec | undefined;
    list(): WorkflowSpec[];
    listSummaries(): WorkflowCatalogSummary[];
    inspect(workflowId: string): {
        meta: WorkflowSpec["meta"];
        slots: WorkflowSlot[];
        outputs: WorkflowSpec["outputs"];
        tool: WorkflowToolDefinition;
    } | undefined;
    /** 生成给主 Agent / 插件路由使用的极简工作流目录文本 */
    buildCatalogPrompt(): string;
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
/**
 * 将任意 WorkflowSpec 直接转换为标准 Function Calling / MCP Tool 定义，
 * 外部 Agent / Cindy 插件零胶水代码即可挂载调用。
 */
export declare function workflowToTool(spec: WorkflowSpec): WorkflowToolDefinition;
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
export declare function workflowToUiSchema(spec: WorkflowSpec): WorkflowUiSchema;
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
export type FillSlotsResult = {
    status: "ready";
    slots: Record<string, SlotInputValue>;
    resolved: Record<string, ResolvedSlotValue>;
    summary: string;
} | {
    status: "need_input";
    missing: MissingSlotPrompt[];
    partialSlots: Record<string, SlotInputValue>;
    summary: string;
} | {
    status: "failed";
    message: string;
    issues: string[];
};
/**
 * AI-First 自动填槽：
 * 传入一句自然语言 + 附件，由 LLM 自动把意图映射到工作流的 slots 与 presets，
 * 用 Vault 隔离真实 URL，缺必填项时 0 生图费返回结构化 need_input。
 */
export declare function fillSlots(opts: FillSlotsOptions): Promise<FillSlotsResult>;
