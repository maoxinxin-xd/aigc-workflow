import type { ArtifactExtractorFn, AssetPersistContext, AssetStore, WorkflowAsset, WorkflowMediaKind } from "./types.js";
/**
 * 默认多厂商产物提取器：
 * 自动兼容 Seedream / OpenAI / Gemini / Kling / Seedance / MiniMax / Wan / Suno / ElevenLabs / Tripo 等常见输出结构。
 */
export declare function defaultExtractArtifacts(output: unknown, fallbackKind: WorkflowMediaKind): WorkflowAsset[];
export declare class ArtifactExtractorRegistry {
    private readonly byCapability;
    constructor(initial?: Record<string, ArtifactExtractorFn>);
    register(capabilityId: string, fn: ArtifactExtractorFn): void;
    extract(output: unknown, fallbackKind: WorkflowMediaKind, capabilityId?: string): WorkflowAsset[];
}
export declare class PassthroughAssetStore implements AssetStore {
    persist(asset: WorkflowAsset, _context: AssetPersistContext): Promise<WorkflowAsset>;
}
