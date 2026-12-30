import type { MissingSlotPrompt, ResolvedSlotValue, SlotInputValue, WorkflowEdge, WorkflowNode, WorkflowSpec } from "./types.js";
export interface ValidatedGraph {
    nodes: Map<string, WorkflowNode>;
    incoming: Map<string, WorkflowEdge[]>;
    outgoing: Map<string, WorkflowEdge[]>;
    ancestors: Map<string, Set<string>>;
    order: string[];
    startId: string;
    endId: string;
}
export interface WorkflowValidationResult {
    valid: boolean;
    issues: string[];
    graph?: ValidatedGraph;
}
export declare function validateWorkflowSpec(spec: unknown): WorkflowValidationResult;
export interface SlotResolutionResult {
    valid: boolean;
    resolved: Record<string, ResolvedSlotValue>;
    missing: MissingSlotPrompt[];
    errors: string[];
}
/**
 * 校验并标准化外部传入的插槽值（支持默认值、preset:<id> 展开、受限 options 检查、未知字段拒绝）。
 */
export declare function resolveSlotInputs(spec: WorkflowSpec, inputs?: Record<string, SlotInputValue | undefined>): SlotResolutionResult;
