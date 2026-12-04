import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyAssetUrl,
  inspectBundleDependencies,
  isRelativeAssetPath,
  normalizeRelativeAssetPath,
  reconcilePinnedNodes,
  splitCapabilityAddress,
  type BundleAssetRef,
  type BundleAssetSourceKind,
  type BundlePinnedCapabilityRef,
  type BundleTargetRef,
  type CapabilityAvailabilityInput,
  type DegradedPinnedNode,
  type ReconcilePinnedResult,
  type WorkflowBundleDependencies,
} from "./bundle-core.js";
import type { AssetStore, WorkflowAsset, WorkflowMediaKind, WorkflowSpec } from "./types.js";
import { validateWorkflowSpec } from "./validator.js";

export {
  classifyAssetUrl,
  inspectBundleDependencies,
  isRelativeAssetPath,
  normalizeRelativeAssetPath,
  reconcilePinnedNodes,
  splitCapabilityAddress,
  type BundleAssetRef,
  type BundleAssetSourceKind,
  type BundlePinnedCapabilityRef,
  type BundleTargetRef,
  type CapabilityAvailabilityInput,
  type DegradedPinnedNode,
  type ReconcilePinnedResult,
  type WorkflowBundleDependencies,
};

export const DEFAULT_WORKFLOW_SPEC_FILENAME = "workflow.json" as const;
export const DEFAULT_BUNDLE_ASSETS_DIR = "assets" as const;

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".obj": "model/obj",
  ".usdz": "model/vnd.usdz+zip",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/flac": ".flac",
  "model/gltf-binary": ".glb",
  "model/gltf+json": ".gltf",
  "model/obj": ".obj",
  "model/vnd.usdz+zip": ".usdz",
};

const DEFAULT_EXT_BY_KIND: Record<WorkflowMediaKind, string> = {
  image: ".png",
  video: ".mp4",
  audio: ".mp3",
  model3d: ".glb",
};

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

export type BundleAssetResolver = (
  ctx: BundleAssetResolveContext,
) => Promise<string | WorkflowAsset> | string | WorkflowAsset;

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
  missingFiles: Array<{ location: string; relativePath: string; absolutePath: string }>;
}

function inferMimeType(filePath: string, kind: WorkflowMediaKind, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const ext = path.extname(filePath).toLowerCase();
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  const fallbackExt = DEFAULT_EXT_BY_KIND[kind];
  return EXT_TO_MIME[fallbackExt] ?? "application/octet-stream";
}

function inferExtFromMime(mimeType: string | undefined, kind: WorkflowMediaKind): string {
  if (mimeType) {
    const clean = mimeType.split(";")[0]?.trim().toLowerCase();
    if (clean && MIME_TO_EXT[clean]) return MIME_TO_EXT[clean];
  }
  return DEFAULT_EXT_BY_KIND[kind] ?? ".bin";
}

function sanitizeFileSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "asset").slice(0, 48);
}

function resolveInsideDir(rootDir: string, relativePath: string): {
  normalizedRel: string;
  absolutePath: string;
} {
  const normalizedRel = normalizeRelativeAssetPath(relativePath);
  const absRoot = path.resolve(rootDir);
  const absolutePath = path.resolve(absRoot, normalizedRel);
  const relCheck = path.relative(absRoot, absolutePath);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new Error(`资产路径越界，禁止访问包目录之外的文件：「${relativePath}」`);
  }
  return { normalizedRel, absolutePath };
}

function parseDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
  const match = dataUrl.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i);
  if (!match) return null;
  const mimeType = (match[1] || "application/octet-stream").trim().toLowerCase();
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";
  const buffer = isBase64
    ? Buffer.from(payload, "base64")
    : Buffer.from(decodeURIComponent(payload), "utf8");
  return { mimeType, buffer };
}

async function readAndValidateSpecFile(
  bundleDir: string,
  specFileName: string = DEFAULT_WORKFLOW_SPEC_FILENAME,
): Promise<{ dir: string; specPath: string; spec: WorkflowSpec }> {
  const dir = path.resolve(bundleDir);
  const specPath = path.resolve(dir, specFileName);
  const relCheck = path.relative(dir, specPath);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new Error(`非法的 specFileName：「${specFileName}」`);
  }

  let raw: string;
  try {
    raw = await readFile(specPath, "utf8");
  } catch (err) {
    throw new Error(
      `无法读取工作流包定义文件「${specPath}」：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `工作流包「${specPath}」不是合法的 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const check = validateWorkflowSpec(parsed);
  if (!check.valid) {
    throw new Error(
      `工作流包「${specPath}」静态校验失败：\n- ${check.issues.join("\n- ")}`,
    );
  }

  return { dir, specPath, spec: parsed as WorkflowSpec };
}

interface AssetSlotPointer {
  location: string;
  asset: WorkflowAsset;
  slugHint: string;
  assign: (next: WorkflowAsset) => void;
}

function collectSpecAssetPointers(spec: WorkflowSpec): AssetSlotPointer[] {
  const pointers: AssetSlotPointer[] = [];

  for (const slot of spec.slots) {
    for (const preset of slot.presets ?? []) {
      if (!preset.asset?.url) continue;
      pointers.push({
        location: `slot:${slot.name}.preset:${preset.id}`,
        asset: preset.asset,
        slugHint: `${slot.name}-${preset.id}`,
        assign: (next) => {
          preset.asset = next;
        },
      });
    }
  }

  for (const constant of spec.constants ?? []) {
    if (constant.kind === "text" || !constant.asset?.url) continue;
    pointers.push({
      location: `constant:${constant.name}`,
      asset: constant.asset,
      slugHint: `const-${constant.name}`,
      assign: (next) => {
        constant.asset = next;
      },
    });
  }

  return pointers;
}

/**
 * 静态检查磁盘上的工作流分享包目录（不读取资产大文件字节，不触发任何上传或网络请求）：
 * - 校验 `workflow.json` 合法性；
 * - 扫描所需媒体模态、Vision、`pinned` 能力清单与外部资产清单；
 * - 核对所有本地相对路径资产是否存在于磁盘中。
 */
export async function inspectBundleDir(
  bundleDir: string,
  opts: { specFileName?: string } = {},
): Promise<InspectedBundleDir> {
  const { dir, specPath, spec } = await readAndValidateSpecFile(bundleDir, opts.specFileName);
  const dependencies = inspectBundleDependencies(spec);
  const missingFiles: InspectedBundleDir["missingFiles"] = [];

  for (const assetRef of dependencies.localAssets) {
    const { normalizedRel, absolutePath } = resolveInsideDir(dir, assetRef.url);
    try {
      await access(absolutePath);
    } catch {
      missingFiles.push({
        location: assetRef.location,
        relativePath: normalizedRel,
        absolutePath,
      });
    }
  }

  return {
    dir,
    specPath,
    spec,
    dependencies,
    missingFiles,
  };
}

/**
 * 从本地文件夹加载可分享工作流包（`workflow.json + assets/`）：
 * 1. 读取并校验明文 `WorkflowSpec` v1；
 * 2. 将 `slot.presets` / `constants` 中的相对路径资产（如 `./assets/hero.png`）按 `assetResolver` / `assetStore` / 默认 Data URL 解析为目标环境可执行地址；
 * 3. 若提供了 `availableCapabilities`，自动按 `strictPin` 策略校验或降级 `pinned` 节点。
 */
export async function loadWorkflowBundle(
  bundleDir: string,
  opts: LoadWorkflowBundleOptions = {},
): Promise<LoadedWorkflowBundle> {
  const { dir, specPath, spec: rawSpec } = await readAndValidateSpecFile(
    bundleDir,
    opts.specFileName,
  );
  const dependencies = inspectBundleDependencies(rawSpec);
  const workingSpec = structuredClone(rawSpec);
  const pointers = collectSpecAssetPointers(workingSpec);

  const resolvedAssets: ResolvedBundleAsset[] = [];
  const resolveCache = new Map<string, Promise<WorkflowAsset>>();

  let assetIdx = 0;
  for (const ptr of pointers) {
    if (!isRelativeAssetPath(ptr.asset.url)) continue;

    const { normalizedRel, absolutePath } = resolveInsideDir(dir, ptr.asset.url);
    try {
      await access(absolutePath);
    } catch {
      throw new Error(
        `工作流包「${workingSpec.meta.id}」引用的本地资产不存在：${normalizedRel}（位置：${ptr.location}，路径：${absolutePath}）`,
      );
    }

    const mimeType = inferMimeType(absolutePath, ptr.asset.kind, ptr.asset.mimeType);
    const cacheKey = `${absolutePath}::${ptr.asset.kind}::${mimeType}`;
    const currentIndex = assetIdx++;

    let pending = resolveCache.get(cacheKey);
    if (!pending) {
      pending = (async (): Promise<WorkflowAsset> => {
        let cachedBuf: Buffer | null = null;
        const readBytes = async (): Promise<Buffer> => {
          if (!cachedBuf) cachedBuf = await readFile(absolutePath);
          return cachedBuf;
        };

        if (opts.assetResolver) {
          const out = await opts.assetResolver({
            relativePath: normalizedRel,
            absolutePath,
            fileName: path.basename(absolutePath),
            kind: ptr.asset.kind,
            mimeType,
            location: ptr.location,
            workflowId: workingSpec.meta.id,
            readBytes,
          });
          if (typeof out === "string") {
            return {
              ...ptr.asset,
              url: out,
              mimeType: ptr.asset.mimeType ?? mimeType,
            };
          }
          return {
            ...ptr.asset,
            ...out,
            kind: out.kind ?? ptr.asset.kind,
            mimeType: out.mimeType ?? ptr.asset.mimeType ?? mimeType,
          };
        }

        const bytes = await readBytes();
        const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
        const baseAsset: WorkflowAsset = {
          ...ptr.asset,
          url: dataUrl,
          mimeType,
        };

        if (opts.assetStore) {
          return opts.assetStore.persist(baseAsset, {
            runId: "bundle_load",
            workflowId: workingSpec.meta.id,
            nodeId: ptr.location,
            index: currentIndex,
          });
        }

        return baseAsset;
      })();
      resolveCache.set(cacheKey, pending);
    }

    const resolved = await pending;
    const finalAsset: WorkflowAsset = {
      ...ptr.asset,
      ...resolved,
      ...(ptr.asset.label && !resolved.label ? { label: ptr.asset.label } : {}),
    };
    ptr.assign(finalAsset);
    resolvedAssets.push({
      location: ptr.location,
      relativePath: normalizedRel,
      absolutePath,
      resolvedUrl: finalAsset.url,
      mimeType: finalAsset.mimeType ?? mimeType,
    });
  }

  let finalSpec = workingSpec;
  let degradedPinnedNodes: DegradedPinnedNode[] = [];
  if (opts.availableCapabilities) {
    const reconciled = reconcilePinnedNodes(workingSpec, opts.availableCapabilities, {
      strictPin: opts.strictPin,
    });
    finalSpec = reconciled.spec;
    degradedPinnedNodes = reconciled.degradedNodes;
  }

  return {
    dir,
    specPath,
    spec: finalSpec,
    dependencies,
    resolvedAssets,
    degradedPinnedNodes,
  };
}

/**
 * 将 `WorkflowSpec` 打包为可跨环境分享、明文可读、可二创（Remix）的自包含目录包：
 * ```text
 * <outputDir>/
 * ├── workflow.json
 * └── assets/
 *     └── <slug>-<hash8>.<ext>
 * ```
 */
export async function packWorkflowBundle(
  spec: WorkflowSpec,
  outputDir: string,
  opts: PackWorkflowBundleOptions = {},
): Promise<PackedWorkflowBundle> {
  const check = validateWorkflowSpec(spec);
  if (!check.valid) {
    throw new Error(
      `无法打包非法的工作流「${spec?.meta?.id ?? "unknown"}」：\n- ${check.issues.join("\n- ")}`,
    );
  }

  const dir = path.resolve(outputDir);
  const specFileName = opts.specFileName ?? DEFAULT_WORKFLOW_SPEC_FILENAME;
  const assetsDirName = (opts.assetsDirName ?? DEFAULT_BUNDLE_ASSETS_DIR).replace(/^\/+|\/+$/g, "");
  if (!assetsDirName || assetsDirName.includes("..")) {
    throw new Error(`非法的 assetsDirName：「${assetsDirName}」`);
  }

  const specPath = path.resolve(dir, specFileName);
  const assetsDir = path.resolve(dir, assetsDirName);
  const sourceDir = path.resolve(opts.sourceDir ?? process.cwd());
  const packDataUrls = opts.packDataUrls ?? true;
  const downloadRemoteAssets = opts.downloadRemoteAssets ?? false;
  const fetchFn = opts.fetch ?? globalThis.fetch;

  const packedSpec = structuredClone(spec);
  if (opts.stripPinned) {
    for (const node of packedSpec.nodes) {
      if (node.type === "generate" && node.pinned) {
        delete node.pinned;
      }
    }
  }

  await mkdir(dir, { recursive: true });

  const pointers = collectSpecAssetPointers(packedSpec);
  const packedAssets: PackedBundleAsset[] = [];
  const writtenByHash = new Map<
    string,
    { relativePath: string; absolutePath: string; bytes: number; mimeType: string }
  >();
  let assetsDirCreated = false;

  const writeAssetBuffer = async (
    buf: Buffer,
    slugHint: string,
    ext: string,
    mimeType: string,
  ): Promise<{ relativePath: string; absolutePath: string; bytes: number; mimeType: string }> => {
    const hash = createHash("sha256").update(buf).digest("hex");
    const existing = writtenByHash.get(hash);
    if (existing) return existing;

    if (!assetsDirCreated) {
      await mkdir(assetsDir, { recursive: true });
      assetsDirCreated = true;
    }

    const normalizedExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    const fileName = `${sanitizeFileSlug(slugHint)}-${hash.slice(0, 8)}${normalizedExt}`;
    const relativePath = `./${assetsDirName}/${fileName}`;
    const absolutePath = path.resolve(assetsDir, fileName);
    await writeFile(absolutePath, buf);

    const record = { relativePath, absolutePath, bytes: buf.byteLength, mimeType };
    writtenByHash.set(hash, record);
    return record;
  };

  for (const ptr of pointers) {
    const originalUrl = ptr.asset.url;
    const sourceKind = classifyAssetUrl(originalUrl);

    let buf: Buffer | null = null;
    let ext = "";
    let mimeType = ptr.asset.mimeType ?? "";

    if (sourceKind === "data_url") {
      if (!packDataUrls) continue;
      const parsed = parseDataUrl(originalUrl);
      if (!parsed) {
        throw new Error(`无法解析 Data URL 资产（位置：${ptr.location}）`);
      }
      buf = parsed.buffer;
      mimeType = mimeType || parsed.mimeType;
      ext = inferExtFromMime(mimeType, ptr.asset.kind);
    } else if (sourceKind === "relative") {
      const { absolutePath } = resolveInsideDir(sourceDir, originalUrl);
      buf = await readFile(absolutePath);
      mimeType = inferMimeType(absolutePath, ptr.asset.kind, mimeType);
      ext = path.extname(absolutePath) || inferExtFromMime(mimeType, ptr.asset.kind);
    } else if (sourceKind === "file_url" || sourceKind === "absolute_path") {
      const localPath = sourceKind === "file_url" ? fileURLToPath(originalUrl) : originalUrl;
      buf = await readFile(localPath);
      mimeType = inferMimeType(localPath, ptr.asset.kind, mimeType);
      ext = path.extname(localPath) || inferExtFromMime(mimeType, ptr.asset.kind);
    } else if (sourceKind === "remote") {
      if (!downloadRemoteAssets) continue;
      if (typeof fetchFn !== "function") {
        throw new Error("downloadRemoteAssets=true 需要可用的 fetch 实现");
      }
      const resp = await fetchFn(originalUrl);
      if (!resp.ok) {
        throw new Error(
          `下载远端资产失败（HTTP ${resp.status}，位置：${ptr.location}）：${originalUrl}`,
        );
      }
      buf = Buffer.from(await resp.arrayBuffer());
      const contentType = resp.headers.get("content-type") ?? undefined;
      const urlPath = (() => {
        try {
          return new URL(originalUrl).pathname;
        } catch {
          return "";
        }
      })();
      mimeType = mimeType || contentType?.split(";")[0]?.trim() || inferMimeType(urlPath, ptr.asset.kind);
      ext = path.extname(urlPath) || inferExtFromMime(mimeType, ptr.asset.kind);
    }

    if (!buf) continue;
    const written = await writeAssetBuffer(buf, ptr.slugHint, ext, mimeType);
    ptr.assign({
      ...ptr.asset,
      url: written.relativePath,
      mimeType: written.mimeType,
    });
    packedAssets.push({
      location: ptr.location,
      originalUrl,
      relativePath: written.relativePath,
      absolutePath: written.absolutePath,
      bytes: written.bytes,
      mimeType: written.mimeType,
    });
  }

  await writeFile(specPath, `${JSON.stringify(packedSpec, null, 2)}\n`, "utf8");

  return {
    dir,
    specPath,
    spec: packedSpec,
    dependencies: inspectBundleDependencies(packedSpec),
    packedAssets,
  };
}
