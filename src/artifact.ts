import type {
  ArtifactExtractorFn,
  AssetPersistContext,
  AssetStore,
  WorkflowAsset,
  WorkflowMediaKind,
} from "./types.js";

function parseSizeString(size: unknown): { width?: number; height?: number } {
  if (typeof size !== "string") return {};
  const m = size.match(/^(\d+)\s*[xX*×]\s*(\d+)$/);
  if (!m) return {};
  return { width: Number(m[1]), height: Number(m[2]) };
}

function asDataUrl(b64: string, mime = "image/png"): string {
  return b64.startsWith("data:") ? b64 : `data:${mime};base64,${b64}`;
}

function guessMime(kind: WorkflowMediaKind, format?: unknown): string {
  const fmt = typeof format === "string" ? format.toLowerCase() : "";
  if (kind === "image") {
    if (fmt === "jpg" || fmt === "jpeg") return "image/jpeg";
    if (fmt === "webp") return "image/webp";
    return "image/png";
  }
  if (kind === "video") return "video/mp4";
  if (kind === "audio") return fmt === "wav" ? "audio/wav" : "audio/mpeg";
  return "model/gltf-binary";
}

function extractFromRecord(
  obj: Record<string, unknown>,
  fallbackKind: WorkflowMediaKind,
): WorkflowAsset | null {
  const size = parseSizeString(obj.size);
  const width = typeof obj.width === "number" ? obj.width : size.width;
  const height = typeof obj.height === "number" ? obj.height : size.height;
  const durationSec =
    typeof obj.duration === "number"
      ? obj.duration
      : typeof obj.duration_sec === "number"
        ? obj.duration_sec
        : undefined;

  // 语义标签（例如 Seedream 5.5 图层拆分自带 name + z_index + description）
  const labelParts: string[] = [];
  if (typeof obj.name === "string" && obj.name.trim()) labelParts.push(obj.name.trim());
  if (typeof obj.z_index === "number") labelParts.push(`z=${obj.z_index}`);
  if (typeof obj.title === "string" && obj.title.trim() && !labelParts.length) {
    labelParts.push(obj.title.trim());
  }
  const label = labelParts.length > 0 ? labelParts.join(" · ") : undefined;

  const meta: Record<string, unknown> = {};
  for (const key of ["z_index", "bounding_box", "description", "background", "text_recognition", "output_format"]) {
    if (obj[key] !== undefined) meta[key] = obj[key];
  }

  const urlFields: Array<{ key: string; kind: WorkflowMediaKind }> = [
    { key: "video_url", kind: "video" },
    { key: "audio_url", kind: "audio" },
    { key: "model_url", kind: "model3d" },
    { key: "pbr_model", kind: "model3d" },
    { key: "image_url", kind: "image" },
    { key: "downloadUrl", kind: fallbackKind },
    { key: "download_url", kind: fallbackKind },
    { key: "file_url", kind: fallbackKind },
    { key: "url", kind: fallbackKind },
  ];

  for (const { key, kind } of urlFields) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return {
        kind,
        url: val.trim(),
        ...(label ? { label } : {}),
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(durationSec ? { durationSec } : {}),
        ...(Object.keys(meta).length ? { meta } : {}),
      };
    }
  }

  // Base64 字段（OpenAI / Seedream / ElevenLabs）
  const b64 =
    typeof obj.b64_json === "string"
      ? obj.b64_json
      : typeof obj.audio_base64 === "string"
        ? obj.audio_base64
        : typeof obj.base64 === "string"
          ? obj.base64
          : undefined;
  if (b64 && b64.trim()) {
    const mime =
      typeof obj.mimeType === "string"
        ? obj.mimeType
        : typeof obj.mime_type === "string"
          ? obj.mime_type
          : guessMime(fallbackKind, obj.output_format);
    return {
      kind: fallbackKind,
      url: asDataUrl(b64.trim(), mime),
      mimeType: mime,
      ...(label ? { label } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(Object.keys(meta).length ? { meta } : {}),
    };
  }

  // Gemini inlineData / inline_data
  const inline = (obj.inlineData ?? obj.inline_data) as Record<string, unknown> | undefined;
  if (inline && typeof inline.data === "string" && inline.data.trim()) {
    const mime =
      typeof inline.mimeType === "string"
        ? inline.mimeType
        : typeof inline.mime_type === "string"
          ? inline.mime_type
          : guessMime(fallbackKind);
    return {
      kind: mime.startsWith("video/")
        ? "video"
        : mime.startsWith("audio/")
          ? "audio"
          : fallbackKind,
      url: asDataUrl(inline.data.trim(), mime),
      mimeType: mime,
      ...(label ? { label } : {}),
    };
  }

  return null;
}

/**
 * 默认多厂商产物提取器：
 * 自动兼容 Seedream / OpenAI / Gemini / Kling / Seedance / MiniMax / Wan / Suno / ElevenLabs / Tripo 等常见输出结构。
 */
export function defaultExtractArtifacts(
  output: unknown,
  fallbackKind: WorkflowMediaKind,
): WorkflowAsset[] {
  const assets: WorkflowAsset[] = [];
  const seen = new Set<string>();

  const push = (asset: WorkflowAsset | null): void => {
    if (!asset || !asset.url) return;
    const key = `${asset.kind}:${asset.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    assets.push(asset);
  };

  if (typeof output === "string" && /^https?:\/\/|^data:/.test(output.trim())) {
    push({ kind: fallbackKind, url: output.trim() });
    return assets;
  }

  const CONTAINER_KIND_HINTS: Record<string, WorkflowMediaKind | undefined> = {
    images: "image",
    videos: "video",
    audios: "audio",
    models: "model3d",
    modelFiles: "model3d",
    model_files: "model3d",
  };

  const walk = (node: unknown, depth: number, currentKind: WorkflowMediaKind): void => {
    if (!node || depth > 6) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (/^https?:\/\/|^data:/i.test(trimmed)) {
        push({ kind: currentKind, url: trimmed });
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1, currentKind);
      return;
    }
    if (typeof node !== "object") return;
    const rec = node as Record<string, unknown>;

    const direct = extractFromRecord(rec, currentKind);
    if (direct) {
      push(direct);
    }

    // 遍历常见嵌套容器（包括对象数组、纯 URL 字符串数组、以及嵌套工作流 outputs）
    for (const containerKey of [
      "data",
      "images",
      "videos",
      "audios",
      "models",
      "modelFiles",
      "model_files",
      "results",
      "output",
      "outputs",
      "artifacts",
      "candidates",
      "content",
      "parts",
      "clips",
      "tracks",
    ]) {
      if (rec[containerKey] !== undefined) {
        const nextKind = CONTAINER_KIND_HINTS[containerKey] ?? currentKind;
        walk(rec[containerKey], depth + 1, nextKind);
      }
    }
  };

  walk(output, 0, fallbackKind);
  return assets;
}

export class ArtifactExtractorRegistry {
  private readonly byCapability = new Map<string, ArtifactExtractorFn>();

  constructor(initial?: Record<string, ArtifactExtractorFn>) {
    if (initial) {
      for (const [capId, fn] of Object.entries(initial)) {
        this.byCapability.set(capId, fn);
      }
    }
  }

  register(capabilityId: string, fn: ArtifactExtractorFn): void {
    this.byCapability.set(capabilityId, fn);
  }

  extract(
    output: unknown,
    fallbackKind: WorkflowMediaKind,
    capabilityId?: string,
  ): WorkflowAsset[] {
    if (capabilityId) {
      const custom = this.byCapability.get(capabilityId);
      if (custom) return custom(output, fallbackKind);
    }
    return defaultExtractArtifacts(output, fallbackKind);
  }
}

export class PassthroughAssetStore implements AssetStore {
  async persist(asset: WorkflowAsset, _context: AssetPersistContext): Promise<WorkflowAsset> {
    return asset;
  }
}
