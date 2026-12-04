import type { CapabilityCatalog } from "@miragari/aigc-router";
import type { CapabilityCard } from "@miragari/async-exec/core";
import { extractRefs, parseRef } from "./refs.js";
import type { WorkflowMediaKind, WorkflowSpec } from "./types.js";

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;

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

export type CapabilityAvailabilityInput =
  | Pick<CapabilityCatalog, "resolve" | "get">
  | { describe(address: string): CapabilityCard | undefined }
  | { listCapabilities(): CapabilityCard[] }
  | Iterable<string>
  | ((address: string, capabilityId: string) => boolean);

/** 拆解 `capabilityId#scenario` 地址 */
export function splitCapabilityAddress(address: string): {
  capabilityId: string;
  scenario?: string;
} {
  const idx = address.indexOf("#");
  if (idx < 0) return { capabilityId: address.trim() };
  return {
    capabilityId: address.slice(0, idx).trim(),
    scenario: address.slice(idx + 1).trim() || undefined,
  };
}

export function classifyAssetUrl(url: string): BundleAssetSourceKind {
  const trimmed = url.trim();
  if (/^data:/i.test(trimmed)) return "data_url";
  if (/^https?:\/\//i.test(trimmed)) return "remote";
  if (/^file:\/\//i.test(trimmed)) return "file_url";
  if (trimmed.startsWith("/") || WINDOWS_ABS_RE.test(trimmed)) return "absolute_path";
  if (SCHEME_RE.test(trimmed)) return "remote";
  return "relative";
}

/** 判断一个资产 URL 是否为工作流包内的相对路径（如 `./assets/hero.png` 或 `assets/hero.png`） */
export function isRelativeAssetPath(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  return classifyAssetUrl(trimmed) === "relative";
}

/**
 * 规范化包内相对路径并防路径穿越（禁止绝对路径与 `..` 逃逸）。
 * 返回统一 POSIX 风格 `./...` 路径。
 */
export function normalizeRelativeAssetPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) {
    throw new Error("资产相对路径不能为空");
  }
  if (trimmed.startsWith("/") || WINDOWS_ABS_RE.test(trimmed) || SCHEME_RE.test(trimmed)) {
    throw new Error(`资产路径必须是相对路径，不能是绝对路径或 URI：「${rawPath}」`);
  }
  const segments: string[] = [];
  for (const part of trimmed.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      throw new Error(`检测到非法路径穿越（禁止包含 ".."）：「${rawPath}」`);
    }
    segments.push(part);
  }
  if (segments.length === 0) {
    throw new Error(`无效的资产相对路径：「${rawPath}」`);
  }
  return `./${segments.join("/")}`;
}

/**
 * 静态扫描 `WorkflowSpec` 的外部依赖摘要：
 * - 所需媒体模态（`image` / `video` / `audio` / `model3d`）
 * - 是否依赖多模态 Vision
 * - `pinned` 能力清单与 `target` 能力清单
 * - `slot.presets` / `constants` 中全部本地相对资产、远端 URL 与 Data URL 清单
 */
export function inspectBundleDependencies(spec: WorkflowSpec): WorkflowBundleDependencies {
  const mediaKindSet = new Set<WorkflowMediaKind>();
  const pinnedCapabilities: BundlePinnedCapabilityRef[] = [];
  const targets: BundleTargetRef[] = [];
  const assets: BundleAssetRef[] = [];

  const mediaSlotNames = new Set(
    spec.slots
      .filter((s) => s.kind !== "text" && s.kind !== "choice")
      .map((s) => s.name),
  );
  const mediaConstNames = new Set(
    (spec.constants ?? []).filter((c) => c.kind !== "text").map((c) => c.name),
  );
  const generateNodeIds = new Set(
    spec.nodes.filter((n) => n.type === "generate").map((n) => n.id),
  );

  let requiresVision = false;

  for (const node of spec.nodes) {
    if (node.type === "generate") {
      mediaKindSet.add(node.outputKind);
      if (node.pinned?.address) {
        const { capabilityId, scenario } = splitCapabilityAddress(node.pinned.address);
        pinnedCapabilities.push({
          nodeId: node.id,
          nodeTitle: node.title,
          address: node.pinned.address,
          capabilityId,
          ...(scenario ? { scenario } : {}),
        });
      }
      if (node.target) {
        const { capabilityId, scenario } = splitCapabilityAddress(node.target);
        targets.push({
          nodeId: node.id,
          nodeTitle: node.title,
          target: node.target,
          capabilityId,
          ...(scenario ? { scenario } : {}),
        });
      }
    } else if (node.type === "llm") {
      if (node.requireVision) {
        requiresVision = true;
      } else {
        const refs = [...extractRefs(node.system), ...extractRefs(node.prompt)];
        for (const r of refs) {
          const parsed = parseRef(r);
          if (!parsed) continue;
          if (parsed.kind === "slots" && mediaSlotNames.has(parsed.key)) {
            requiresVision = true;
            break;
          }
          if (parsed.kind === "constants" && mediaConstNames.has(parsed.key)) {
            requiresVision = true;
            break;
          }
          if (parsed.kind === "outputs" && generateNodeIds.has(parsed.nodeId)) {
            requiresVision = true;
            break;
          }
        }
      }
    }
  }

  const pushAsset = (entry: Omit<BundleAssetRef, "sourceKind" | "relativePath">): void => {
    const sourceKind = classifyAssetUrl(entry.url);
    let relativePath: string | undefined;
    if (sourceKind === "relative") {
      try {
        relativePath = normalizeRelativeAssetPath(entry.url);
      } catch {
        relativePath = entry.url.trim();
      }
    }
    assets.push({
      ...entry,
      sourceKind,
      ...(relativePath ? { relativePath } : {}),
    });
  };

  for (const slot of spec.slots) {
    for (const preset of slot.presets ?? []) {
      if (!preset.asset?.url) continue;
      pushAsset({
        location: `slot:${slot.name}.preset:${preset.id}`,
        sourceType: "slot_preset",
        slotName: slot.name,
        presetId: preset.id,
        kind: preset.asset.kind,
        url: preset.asset.url,
        ...(preset.asset.label ? { label: preset.asset.label } : {}),
        ...(preset.asset.mimeType ? { mimeType: preset.asset.mimeType } : {}),
      });
    }
  }

  for (const constant of spec.constants ?? []) {
    if (constant.kind === "text" || !constant.asset?.url) continue;
    pushAsset({
      location: `constant:${constant.name}`,
      sourceType: "constant",
      constantName: constant.name,
      kind: constant.asset.kind,
      url: constant.asset.url,
      ...(constant.asset.label ? { label: constant.asset.label } : {}),
      ...(constant.asset.mimeType ? { mimeType: constant.asset.mimeType } : {}),
    });
  }

  const mediaOrder: WorkflowMediaKind[] = ["image", "video", "audio", "model3d"];
  const mediaKinds = mediaOrder.filter((k) => mediaKindSet.has(k));

  return {
    workflowId: spec.meta.id,
    workflowName: spec.meta.name,
    ...(spec.meta.version ? { version: spec.meta.version } : {}),
    mediaKinds,
    requiresVision,
    pinnedCapabilities,
    targets,
    assets,
    localAssets: assets.filter((a) => a.sourceKind === "relative"),
    remoteAssets: assets.filter((a) => a.sourceKind === "remote"),
    dataUrlAssets: assets.filter((a) => a.sourceKind === "data_url"),
  };
}

/** 将各种可用能力来源归一化为 `(address, capabilityId) => boolean` 判定器 */
export function buildCapabilityAvailabilityChecker(
  available: CapabilityAvailabilityInput,
): (address: string, capabilityId: string) => boolean {
  if (typeof available === "function") {
    return available;
  }
  if (Symbol.iterator in available) {
    const items = new Set<string>();
    const capIds = new Set<string>();
    for (const raw of available as Iterable<string>) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      items.add(trimmed);
      capIds.add(splitCapabilityAddress(trimmed).capabilityId);
    }
    return (address, capabilityId) => {
      if (items.has(address)) return true;
      // 若调用方传入的是纯 capabilityId 集合（不含 #scenario），匹配其 capabilityId
      if (items.has(capabilityId) && !address.includes("#")) return true;
      if (items.has(capabilityId) && [...items].every((x) => !x.includes("#"))) return true;
      return false;
    };
  }
  if ("resolve" in available && typeof available.resolve === "function") {
    return (address, capabilityId) => {
      if (available.resolve(address)) return true;
      if ("get" in available && typeof available.get === "function" && !address.includes("#")) {
        return Boolean(available.get(capabilityId));
      }
      return false;
    };
  }
  if ("describe" in available && typeof available.describe === "function") {
    return (address) => Boolean(available.describe(address));
  }
  if ("listCapabilities" in available && typeof available.listCapabilities === "function") {
    const cards = available.listCapabilities();
    const addresses = new Set(cards.map((c) => c.address));
    const capIds = new Set(cards.map((c) => c.id));
    return (address, capabilityId) =>
      addresses.has(address) || (!address.includes("#") && capIds.has(capabilityId));
  }
  return () => true;
}

/**
 * 静态对账工作流中的 `pinned` 节点与目标宿主已注册能力的兼容性：
 * - 默认（`strictPin: false`）：剥离目标环境缺失的 `pinned` 配置，回退为语义 `prompt` 动态选型，并返回降级清单；
 * - 严格模式（`strictPin: true`）：发现任何缺失的 `pinned` 能力时直接抛出包含缺失清单的错误。
 */
export function reconcilePinnedNodes(
  spec: WorkflowSpec,
  available: CapabilityAvailabilityInput,
  opts: { strictPin?: boolean } = {},
): ReconcilePinnedResult {
  const isAvailable = buildCapabilityAvailabilityChecker(available);
  const next = structuredClone(spec);
  const degradedNodes: DegradedPinnedNode[] = [];
  const missingCapSet = new Set<string>();

  for (const node of next.nodes) {
    if (node.type !== "generate" || !node.pinned?.address) continue;
    const pinnedAddress = node.pinned.address;
    const { capabilityId } = splitCapabilityAddress(pinnedAddress);
    if (isAvailable(pinnedAddress, capabilityId)) continue;

    missingCapSet.add(capabilityId);
    const reason = `目标环境未注册 pinned 能力「${pinnedAddress}」（capabilityId=${capabilityId}）`;
    degradedNodes.push({
      nodeId: node.id,
      nodeTitle: node.title,
      pinnedAddress,
      capabilityId,
      reason,
    });

    if (!opts.strictPin) {
      if (!node.prompt || !node.prompt.trim()) {
        throw new Error(
          `节点「${node.id}」的 pinned 能力「${pinnedAddress}」在当前环境不可用，且节点缺少语义 prompt，无法自动降级。`,
        );
      }
      delete node.pinned;
      if (node.target) {
        const tCap = splitCapabilityAddress(node.target).capabilityId;
        if (!isAvailable(node.target, tCap)) {
          delete node.target;
        }
      }
    }
  }

  const missingCapabilityIds = [...missingCapSet];
  if (opts.strictPin && degradedNodes.length > 0) {
    const detail = degradedNodes
      .map((d) => `${d.nodeId} -> ${d.pinnedAddress}`)
      .join("；");
    throw new Error(
      `严格 pin 模式校验失败：工作流「${spec.meta.id}」依赖的以下 pinned 能力在当前环境未注册：[${missingCapabilityIds.join(", ")}]（${detail}）`,
    );
  }

  return {
    spec: next,
    degradedNodes,
    missingCapabilityIds,
  };
}
