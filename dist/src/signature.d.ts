import type { NodeRunState, ResolvedSlotValue, WorkflowRunSnapshot, WorkflowSpec } from "./types.js";
/** 计算整张图（不含 ui / 展示标题）的稳定哈希 */
export declare function computeGraphHash(spec: WorkflowSpec): string;
/**
 * 计算每个节点的内容签名：
 * - 依赖 start 节点的 resolvedSlots + constants + 全部上游节点签名 + 当前节点实质执行配置；
 * - 拖动 UI 坐标、改节点 title、改 meta.summary 不会导致任何节点签名失效！
 */
export declare function computeNodeSignatures(spec: WorkflowSpec, resolvedSlots: Record<string, ResolvedSlotValue>): Record<string, string>;
/**
 * 将历史运行快照与当前工作流/入参对账：
 * - 签名完全一致且已成功的节点直接保留（跳过重跑、省厂商费用）；
 * - 若某节点处于 submissionUncertain/unknown 且图发生了改动，保留警示状态绝不静默重提交。
 */
export declare function reconcileRunSnapshot(spec: WorkflowSpec, resolvedSlots: Record<string, ResolvedSlotValue>, previous?: WorkflowRunSnapshot): Record<string, NodeRunState>;
