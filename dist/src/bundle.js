import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyAssetUrl, inspectBundleDependencies, isRelativeAssetPath, normalizeRelativeAssetPath, reconcilePinnedNodes, splitCapabilityAddress, } from "./bundle-core.js";
import { validateWorkflowSpec } from "./validator.js";
export { classifyAssetUrl, inspectBundleDependencies, isRelativeAssetPath, normalizeRelativeAssetPath, reconcilePinnedNodes, splitCapabilityAddress, };
export const DEFAULT_WORKFLOW_SPEC_FILENAME = "workflow.json";
export const DEFAULT_BUNDLE_ASSETS_DIR = "assets";
const EXT_TO_MIME = {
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
const MIME_TO_EXT = {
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
const DEFAULT_EXT_BY_KIND = {
    image: ".png",
    video: ".mp4",
    audio: ".mp3",
    model3d: ".glb",
};
function inferMimeType(filePath, kind, explicit) {
    if (explicit && explicit.trim())
        return explicit.trim();
    const ext = path.extname(filePath).toLowerCase();
    if (ext && EXT_TO_MIME[ext])
        return EXT_TO_MIME[ext];
    const fallbackExt = DEFAULT_EXT_BY_KIND[kind];
    return EXT_TO_MIME[fallbackExt] ?? "application/octet-stream";
}
function inferExtFromMime(mimeType, kind) {
    if (mimeType) {
        const clean = mimeType.split(";")[0]?.trim().toLowerCase();
        if (clean && MIME_TO_EXT[clean])
            return MIME_TO_EXT[clean];
    }
    return DEFAULT_EXT_BY_KIND[kind] ?? ".bin";
}
function sanitizeFileSlug(raw) {
    const cleaned = raw
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "");
    return (cleaned || "asset").slice(0, 48);
}
function resolveInsideDir(rootDir, relativePath) {
    const normalizedRel = normalizeRelativeAssetPath(relativePath);
    const absRoot = path.resolve(rootDir);
    const absolutePath = path.resolve(absRoot, normalizedRel);
    const relCheck = path.relative(absRoot, absolutePath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        throw new Error(`资产路径越界，禁止访问包目录之外的文件：「${relativePath}」`);
    }
    return { normalizedRel, absolutePath };
}
function parseDataUrl(dataUrl) {
    const match = dataUrl.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i);
    if (!match)
        return null;
    const mimeType = (match[1] || "application/octet-stream").trim().toLowerCase();
    const isBase64 = Boolean(match[2]);
    const payload = match[3] ?? "";
    const buffer = isBase64
        ? Buffer.from(payload, "base64")
        : Buffer.from(decodeURIComponent(payload), "utf8");
    return { mimeType, buffer };
}
async function readAndValidateSpecFile(bundleDir, specFileName = DEFAULT_WORKFLOW_SPEC_FILENAME) {
    const dir = path.resolve(bundleDir);
    const specPath = path.resolve(dir, specFileName);
    const relCheck = path.relative(dir, specPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        throw new Error(`非法的 specFileName：「${specFileName}」`);
    }
    let raw;
    try {
        raw = await readFile(specPath, "utf8");
    }
    catch (err) {
        throw new Error(`无法读取工作流包定义文件「${specPath}」：${err instanceof Error ? err.message : String(err)}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (err) {
        throw new Error(`工作流包「${specPath}」不是合法的 JSON：${err instanceof Error ? err.message : String(err)}`);
    }
    const check = validateWorkflowSpec(parsed);
    if (!check.valid) {
        throw new Error(`工作流包「${specPath}」静态校验失败：\n- ${check.issues.join("\n- ")}`);
    }
    return { dir, specPath, spec: parsed };
}
function collectSpecAssetPointers(spec) {
    const pointers = [];
    for (const slot of spec.slots) {
        for (const preset of slot.presets ?? []) {
            if (!preset.asset?.url)
                continue;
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
        if (constant.kind === "text" || !constant.asset?.url)
            continue;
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
export async function inspectBundleDir(bundleDir, opts = {}) {
    const { dir, specPath, spec } = await readAndValidateSpecFile(bundleDir, opts.specFileName);
    const dependencies = inspectBundleDependencies(spec);
    const missingFiles = [];
    for (const assetRef of dependencies.localAssets) {
        const { normalizedRel, absolutePath } = resolveInsideDir(dir, assetRef.url);
        try {
            await access(absolutePath);
        }
        catch {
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
export async function loadWorkflowBundle(bundleDir, opts = {}) {
    const { dir, specPath, spec: rawSpec } = await readAndValidateSpecFile(bundleDir, opts.specFileName);
    const dependencies = inspectBundleDependencies(rawSpec);
    const workingSpec = structuredClone(rawSpec);
    const pointers = collectSpecAssetPointers(workingSpec);
    const resolvedAssets = [];
    const resolveCache = new Map();
    let assetIdx = 0;
    for (const ptr of pointers) {
        if (!isRelativeAssetPath(ptr.asset.url))
            continue;
        const { normalizedRel, absolutePath } = resolveInsideDir(dir, ptr.asset.url);
        try {
            await access(absolutePath);
        }
        catch {
            throw new Error(`工作流包「${workingSpec.meta.id}」引用的本地资产不存在：${normalizedRel}（位置：${ptr.location}，路径：${absolutePath}）`);
        }
        const mimeType = inferMimeType(absolutePath, ptr.asset.kind, ptr.asset.mimeType);
        const cacheKey = `${absolutePath}::${ptr.asset.kind}::${mimeType}`;
        const currentIndex = assetIdx++;
        let pending = resolveCache.get(cacheKey);
        if (!pending) {
            pending = (async () => {
                let cachedBuf = null;
                const readBytes = async () => {
                    if (!cachedBuf)
                        cachedBuf = await readFile(absolutePath);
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
                const baseAsset = {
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
        const finalAsset = {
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
    let degradedPinnedNodes = [];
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
export async function packWorkflowBundle(spec, outputDir, opts = {}) {
    const check = validateWorkflowSpec(spec);
    if (!check.valid) {
        throw new Error(`无法打包非法的工作流「${spec?.meta?.id ?? "unknown"}」：\n- ${check.issues.join("\n- ")}`);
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
    const packedAssets = [];
    const writtenByHash = new Map();
    let assetsDirCreated = false;
    const writeAssetBuffer = async (buf, slugHint, ext, mimeType) => {
        const hash = createHash("sha256").update(buf).digest("hex");
        const existing = writtenByHash.get(hash);
        if (existing)
            return existing;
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
        let buf = null;
        let ext = "";
        let mimeType = ptr.asset.mimeType ?? "";
        if (sourceKind === "data_url") {
            if (!packDataUrls)
                continue;
            const parsed = parseDataUrl(originalUrl);
            if (!parsed) {
                throw new Error(`无法解析 Data URL 资产（位置：${ptr.location}）`);
            }
            buf = parsed.buffer;
            mimeType = mimeType || parsed.mimeType;
            ext = inferExtFromMime(mimeType, ptr.asset.kind);
        }
        else if (sourceKind === "relative") {
            const { absolutePath } = resolveInsideDir(sourceDir, originalUrl);
            buf = await readFile(absolutePath);
            mimeType = inferMimeType(absolutePath, ptr.asset.kind, mimeType);
            ext = path.extname(absolutePath) || inferExtFromMime(mimeType, ptr.asset.kind);
        }
        else if (sourceKind === "file_url" || sourceKind === "absolute_path") {
            const localPath = sourceKind === "file_url" ? fileURLToPath(originalUrl) : originalUrl;
            buf = await readFile(localPath);
            mimeType = inferMimeType(localPath, ptr.asset.kind, mimeType);
            ext = path.extname(localPath) || inferExtFromMime(mimeType, ptr.asset.kind);
        }
        else if (sourceKind === "remote") {
            if (!downloadRemoteAssets)
                continue;
            if (typeof fetchFn !== "function") {
                throw new Error("downloadRemoteAssets=true 需要可用的 fetch 实现");
            }
            const resp = await fetchFn(originalUrl);
            if (!resp.ok) {
                throw new Error(`下载远端资产失败（HTTP ${resp.status}，位置：${ptr.location}）：${originalUrl}`);
            }
            buf = Buffer.from(await resp.arrayBuffer());
            const contentType = resp.headers.get("content-type") ?? undefined;
            const urlPath = (() => {
                try {
                    return new URL(originalUrl).pathname;
                }
                catch {
                    return "";
                }
            })();
            mimeType = mimeType || contentType?.split(";")[0]?.trim() || inferMimeType(urlPath, ptr.asset.kind);
            ext = path.extname(urlPath) || inferExtFromMime(mimeType, ptr.asset.kind);
        }
        if (!buf)
            continue;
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
