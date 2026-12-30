import type { CapabilityCatalog } from "@miragari/aigc-router";
import type { CapabilityCard } from "@miragari/async-exec/core";
import type { WorkflowMediaKind, WorkflowSpec } from "./types.js";
export interface BundlePinnedCapabilityRef {
    nodeId: string;
    nodeTitle: string;
    address: string;
    capabilityId: string;
    scenario?: string;
}
export interface BundleTargetRef {
    nodeId: string;
    nodeTitle: string;
    target: string;
    capabilityId: string;
    scenario?: string;
}
export type BundleAssetSourceKind = "relative" | "remote" | "data_url" | "file_url" | "absolute_path";
export interface BundleAssetRef {
    /** 引用位置描述（如 `slot:character.preset:hero` 或 `constant:brand_logo`） */
    location: string;
    sourceType: "slot_preset" | "constant";
    slotName?: string;
    presetId?: string;
    constantName?: string;
    kind: WorkflowMediaKind;
    url: string;
    sourceKind: BundleAssetSourceKind;
    /** 当 sourceKind === "relative" 时为规范化后的相对路径（如 `./assets/hero.png`） */
    relativePath?: string;
    label?: string;
    mimeType?: string;
}
export interface WorkflowBundleDependencies {
    workflowId: string;
    workflowName: string;
    version?: string;
    /** 工作流中 generate 节点所需的媒体产出模态（去重排序） */
    mediaKinds: WorkflowMediaKind[];
    /** 是否存在显式 requireVision=true 或引用了媒体槽位/产物的 llm 节点 */
    requiresVision: boolean;
    /** 所有 pinned 节点引用的底层能力清单 */
    pinnedCapabilities: BundlePinnedCapabilityRef[];
    /** 所有声明了 generate.target 的节点能力清单 */
    targets: BundleTargetRef[];
    /** slot.presets 与 constants 中的全部媒体资产引用 */
    assets: BundleAssetRef[];
    /** 本地相对路径资产（如 `./assets/xxx.png`） */
    localAssets: BundleAssetRef[];
    /** 远端 HTTP(S) 资产 */
    remoteAssets: BundleAssetRef[];
    /** 内联 Data URL 资产 */
    dataUrlAssets: BundleAssetRef[];
}
export interface DegradedPinnedNode {
    nodeId: string;
    nodeTitle: string;
    pinnedAddress: string;
    capabilityId: string;
    reason: string;
}
export interface ReconcilePinnedResult {
    spec: WorkflowSpec;
    degradedNodes: DegradedPinnedNode[];
    missingCapabilityIds: string[];
}
export type CapabilityAvailabilityInput = Pick<CapabilityCatalog, "resolve" | "get"> | {
    describe(address: string): CapabilityCard | undefined;
} | {
    listCapabilities(): CapabilityCard[];
} | Iterable<string> | ((address: string, capabilityId: string) => boolean);
/** 拆解 `capabilityId#scenario` 地址 */
export declare function splitCapabilityAddress(address: string): {
    capabilityId: string;
    scenario?: string;
};
export declare function classifyAssetUrl(url: string): BundleAssetSourceKind;
/** 判断一个资产 URL 是否为工作流包内的相对路径（如 `./assets/hero.png` 或 `assets/hero.png`） */
export declare function isRelativeAssetPath(url: string): boolean;
/**
 * 规范化包内相对路径并防路径穿越（禁止绝对路径与 `..` 逃逸）。
 * 返回统一 POSIX 风格 `./...` 路径。
 */
export declare function normalizeRelativeAssetPath(rawPath: string): string;
/**
 * 静态扫描 `WorkflowSpec` 的外部依赖摘要：
 * - 所需媒体模态（`image` / `video` / `audio` / `model3d`）
 * - 是否依赖多模态 Vision
 * - `pinned` 能力清单与 `target` 能力清单
 * - `slot.presets` / `constants` 中全部本地相对资产、远端 URL 与 Data URL 清单
 */
export declare function inspectBundleDependencies(spec: WorkflowSpec): WorkflowBundleDependencies;
/** 将各种可用能力来源归一化为 `(address, capabilityId) => boolean` 判定器 */
export declare function buildCapabilityAvailabilityChecker(available: CapabilityAvailabilityInput): (address: string, capabilityId: string) => boolean;
/**
 * 静态对账工作流中的 `pinned` 节点与目标宿主已注册能力的兼容性：
 * - 默认（`strictPin: false`）：剥离目标环境缺失的 `pinned` 配置，回退为语义 `prompt` 动态选型，并返回降级清单；
 * - 严格模式（`strictPin: true`）：发现任何缺失的 `pinned` 能力时直接抛出包含缺失清单的错误。
 */
export declare function reconcilePinnedNodes(spec: WorkflowSpec, available: CapabilityAvailabilityInput, opts?: {
    strictPin?: boolean;
}): ReconcilePinnedResult;
