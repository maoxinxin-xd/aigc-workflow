import { classifyAssetUrl, inspectBundleDependencies, isRelativeAssetPath, normalizeRelativeAssetPath, reconcilePinnedNodes, splitCapabilityAddress, type BundleAssetRef, type BundleAssetSourceKind, type BundlePinnedCapabilityRef, type BundleTargetRef, type CapabilityAvailabilityInput, type DegradedPinnedNode, type ReconcilePinnedResult, type WorkflowBundleDependencies } from "./bundle-core.js";
import type { AssetStore, WorkflowAsset, WorkflowMediaKind, WorkflowSpec } from "./types.js";
export { classifyAssetUrl, inspectBundleDependencies, isRelativeAssetPath, normalizeRelativeAssetPath, reconcilePinnedNodes, splitCapabilityAddress, type BundleAssetRef, type BundleAssetSourceKind, type BundlePinnedCapabilityRef, type BundleTargetRef, type CapabilityAvailabilityInput, type DegradedPinnedNode, type ReconcilePinnedResult, type WorkflowBundleDependencies, };
export declare const DEFAULT_WORKFLOW_SPEC_FILENAME: "workflow.json";
export declare const DEFAULT_BUNDLE_ASSETS_DIR: "assets";
export interface BundleAssetResolveContext {
    /** 规范化后的包内相对路径（如 `./assets/hero.png`） */
    relativePath: string;
    /** 磁盘上的绝对文件路径（已做防路径穿越校验） */
    absolutePath: string;
    /** 文件名（如 `hero.png`） */
    fileName: string;
    /** 媒体类型（image / video / audio / model3d） */
    kind: WorkflowMediaKind;
    /** 按资产声明或扩展名推断出的 MIME 类型 */
    mimeType: string;
    /** 引用位置（如 `slot:character.preset:hero` 或 `constant:brand_logo`） */
    location: string;
    /** 所属工作流 ID */
    workflowId: string;
    /** 按需读取文件字节（内部缓存，避免重复读盘） */
    readBytes: () => Promise<Buffer>;
}
export type BundleAssetResolver = (ctx: BundleAssetResolveContext) => Promise<string | WorkflowAsset> | string | WorkflowAsset;
export interface ResolvedBundleAsset {
    location: string;
    relativePath: string;
    absolutePath: string;
    resolvedUrl: string;
    mimeType: string;
}
export interface LoadWorkflowBundleOptions {
    /** Spec 文件名（默认 `workflow.json`） */
    specFileName?: string;
    /**
     * 自定义包内相对路径资产解析器（例如上传到 OSS/S3/COS 或转为静态服务 URL）。
     * 未提供时：若传入 `assetStore` 则经 `assetStore.persist` 转存；否则默认编码为 Data URL 开箱运行。
     */
    assetResolver?: BundleAssetResolver;
    /** 可选复用核心 `AssetStore` 接口对包内资产转存 */
    assetStore?: AssetStore;
    /** 可选提供当前宿主已注册的能力列表/Catalog/Executor，用于加载期检查 `pinned` 节点兼容性 */
    availableCapabilities?: CapabilityAvailabilityInput;
    /**
     * 配合 `availableCapabilities` 使用的 `pinned` 兼容策略（默认 false）：
     * - false（默认）：自动剥离不可用的 `pinned` 配置，回退为语义动态路由，并在 `degradedPinnedNodes` 返回明细；
     * - true：发现任何缺失的 `pinned` 能力时直接抛出包含缺失清单的错误。
     */
    strictPin?: boolean;
}
export interface LoadedWorkflowBundle {
    dir: string;
    specPath: string;
    /** 已完成相对路径资产解析（及可选 pin 兼容处理）的可执行 WorkflowSpec */
    spec: WorkflowSpec;
    /** 基于原始包内容扫描得到的依赖摘要 */
    dependencies: WorkflowBundleDependencies;
    /** 已解析的本地相对资产映射记录 */
    resolvedAssets: ResolvedBundleAsset[];
    /** 若加载期自动降级了不可用的 pinned 节点，这里记录全部降级明细 */
    degradedPinnedNodes: DegradedPinnedNode[];
}
export interface PackWorkflowBundleOptions {
    /** Spec 文件名（默认 `workflow.json`） */
    specFileName?: string;
    /** 资产子目录名（默认 `assets`） */
    assetsDirName?: string;
    /** 当源 `spec` 中包含相对路径资产时，用于查找源文件的基准目录（默认 `process.cwd()`） */
    sourceDir?: string;
    /** 是否将内联 `data:...;base64,...` 资产解码落盘进 `assets/`（默认 true） */
    packDataUrls?: boolean;
    /** 是否下载远端 `http(s)://` 资产进 `assets/` 以生成完全离线自包含包（默认 false） */
    downloadRemoteAssets?: boolean;
    /** 自定义 fetch（配合 `downloadRemoteAssets: true` 使用） */
    fetch?: typeof fetch;
    /** 打包分享时是否剥离节点上的 `pinned` 配置（默认 false） */
    stripPinned?: boolean;
}
export interface PackedBundleAsset {
    location: string;
    originalUrl: string;
    relativePath: string;
    absolutePath: string;
    bytes: number;
    mimeType: string;
}
export interface PackedWorkflowBundle {
    dir: string;
    specPath: string;
    spec: WorkflowSpec;
    dependencies: WorkflowBundleDependencies;
    packedAssets: PackedBundleAsset[];
}
export interface InspectedBundleDir {
    dir: string;
    specPath: string;
    spec: WorkflowSpec;
    dependencies: WorkflowBundleDependencies;
    /** 声明了相对路径但在磁盘上缺失的文件清单 */
    missingFiles: Array<{
        location: string;
        relativePath: string;
        absolutePath: string;
    }>;
}
/**
 * 静态检查磁盘上的工作流分享包目录（不读取资产大文件字节，不触发任何上传或网络请求）：
 * - 校验 `workflow.json` 合法性；
 * - 扫描所需媒体模态、Vision、`pinned` 能力清单与外部资产清单；
 * - 核对所有本地相对路径资产是否存在于磁盘中。
 */
export declare function inspectBundleDir(bundleDir: string, opts?: {
    specFileName?: string;
}): Promise<InspectedBundleDir>;
/**
 * 从本地文件夹加载可分享工作流包（`workflow.json + assets/`）：
 * 1. 读取并校验明文 `WorkflowSpec` v1；
 * 2. 将 `slot.presets` / `constants` 中的相对路径资产（如 `./assets/hero.png`）按 `assetResolver` / `assetStore` / 默认 Data URL 解析为目标环境可执行地址；
 * 3. 若提供了 `availableCapabilities`，自动按 `strictPin` 策略校验或降级 `pinned` 节点。
 */
export declare function loadWorkflowBundle(bundleDir: string, opts?: LoadWorkflowBundleOptions): Promise<LoadedWorkflowBundle>;
/**
 * 将 `WorkflowSpec` 打包为可跨环境分享、明文可读、可二创（Remix）的自包含目录包：
 * ```text
 * <outputDir>/
 * ├── workflow.json
 * └── assets/
 *     └── <slug>-<hash8>.<ext>
 * ```
 */
export declare function packWorkflowBundle(spec: WorkflowSpec, outputDir: string, opts?: PackWorkflowBundleOptions): Promise<PackedWorkflowBundle>;
