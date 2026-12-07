import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { AigcRouter, CapabilityCatalog, RunResult } from "@miragari/aigc-router";
import {
  inspectBundleDir,
  inspectBundleDependencies,
  loadWorkflowBundle,
  normalizeRelativeAssetPath,
  packWorkflowBundle,
  reconcilePinnedNodes,
} from "../src/bundle.js";
import {
  createWorkflowEngine,
  createWorkflowLlmClient,
  type WorkflowEvent,
  type WorkflowSpec,
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

function makeShareableSpec(): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: {
      id: "share.poster-kit",
      name: "可分享品牌海报包",
      version: "1.0.0",
      summary: "自带角色与品牌水印参考图，支持跨环境分享与二创",
      tags: ["poster", "bundle"],
    },
    slots: [
      {
        name: "hero",
        label: "主角立绘",
        kind: "image",
        required: true,
        default: "preset:mascot",
        presets: [
          {
            id: "mascot",
            label: "吉祥物",
            asset: {
              kind: "image",
              url: TINY_PNG_DATA_URL,
              label: "品牌吉祥物",
            },
          },
          {
            id: "remote_ref",
            label: "远端参考",
            asset: {
              kind: "image",
              url: "https://cdn.example/ref-style.png",
              label: "远端参考图",
            },
          },
        ],
      },
      {
        name: "topic",
        label: "主题",
        kind: "text",
        required: true,
      },
    ],
    constants: [
      {
        name: "brand_logo",
        kind: "image",
        // 故意与 preset:mascot 使用相同字节内容，验证内容哈希去重
        asset: {
          kind: "image",
          url: TINY_PNG_DATA_URL,
          label: "品牌 Logo",
        },
      },
    ],
    nodes: [
      { id: "start", type: "start" },
      {
        id: "analyze",
        type: "llm",
        title: "视觉分析",
        mode: "json",
        prompt: "分析主角 {{start.slots.hero}} 与主题 {{start.slots.topic}}",
        outputFields: [{ name: "poster_prompt", description: "海报提示词" }],
      },
      {
        id: "gen_poster",
        type: "generate",
        title: "生成海报",
        outputKind: "image",
        target: "image.vendor-a#generate",
        prompt: "{{analyze.fields.poster_prompt}}，融入 {{start.constants.brand_logo}}",
        pinned: {
          address: "image.vendor-a#generate",
          inputTemplate: {
            prompt: "{{analyze.fields.poster_prompt}}",
            size: "2K",
          },
        },
      },
      {
        id: "gen_motion",
        type: "generate",
        title: "生成动态视频",
        outputKind: "video",
        prompt: "让 {{gen_poster.outputs.0}} 呈现微风动画",
      },
      { id: "end", type: "end" },
    ],
    edges: [
      { from: "start", to: "analyze" },
      { from: "analyze", to: "gen_poster" },
      { from: "gen_poster", to: "gen_motion" },
      { from: "gen_motion", to: "end" },
    ],
    outputs: [
      { name: "poster", kind: "image", source: "{{gen_poster.outputs.0}}" },
      { name: "motion", kind: "video", source: "{{gen_motion.outputs.0}}" },
    ],
  };
}

function makeFakeRouterWithCatalog(opts: {
  registeredAddresses: string[];
  onRun?: (req: Parameters<AigcRouter["run"]>[0]) => Promise<RunResult>;
  onReplay?: (address: string, input: Record<string, unknown>) => Promise<RunResult>;
}): AigcRouter {
  const addrSet = new Set(opts.registeredAddresses);
  const capIdSet = new Set(opts.registeredAddresses.map((a) => a.split("#")[0]));
  const fakeCatalog = {
    buildTocPrompt: () => opts.registeredAddresses.map((a) => `- [${a}]`).join("\n"),
    resolve: (addr: string) =>
      addrSet.has(addr) ? { def: { id: addr.split("#")[0] }, canonicalAddress: addr } : undefined,
    get: (id: string) => (capIdSet.has(id) ? { id } : undefined),
    allAddresses: () => [...addrSet],
  } as unknown as CapabilityCatalog;

  return {
    catalog: fakeCatalog,
    uiCards: () => [],
    plan: async () => {
      throw new Error("not used");
    },
    dispatch: async () => {
      throw new Error("not used");
    },
    dispatchReplay: async () => {
      throw new Error("not used");
    },
    pollTask: async () => undefined,
    cancelTask: async () => undefined,
    run: async (req) => {
      if (opts.onRun) return opts.onRun(req);
      return {
        status: "succeeded",
        address: "image.vendor-b#generate",
        input: { prompt: req.prompt },
        taskId: "t-dyn-1",
        task: {
          id: "t-dyn-1",
          capabilityId: "image.vendor-b",
          capabilityVersion: "1.0.0",
          status: "succeeded",
          input: {},
          result: { data: [{ url: "https://cdn.example/dynamic-out.png" }] },
          submitting: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        trace: {
          totalDurationMs: 1,
          vaultSummary: { promptLocked: false, assets: [] },
          compileAttempts: [],
          executionAttempts: [],
        },
      };
    },
    replay: async (address, input) => {
      if (opts.onReplay) return opts.onReplay(address, input);
      return {
        status: "succeeded",
        address,
        input,
        taskId: "t-replay-1",
        task: {
          id: "t-replay-1",
          capabilityId: address.split("#")[0],
          capabilityVersion: "1.0.0",
          status: "succeeded",
          input: {},
          result: { data: [{ url: "https://cdn.example/replay-out.png" }] },
          submitting: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        trace: {
          totalDurationMs: 1,
          vaultSummary: { promptLocked: false, assets: [] },
          compileAttempts: [],
          executionAttempts: [],
        },
      };
    },
  };
}

describe("@miragari/aigc-workflow/bundle & cross-env pinned compatibility", () => {
  it("packs, deduplicates, inspects, and loads workflow bundles with custom assetResolver and default Data URL", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wf-bundle-test-"));
    try {
      const spec = makeShareableSpec();
      const outDir = path.join(tmpRoot, "poster-kit");

      // 1. 打包：Data URL 自动落盘并按 SHA-256 去重，默认保留远端 HTTP URL
      const packed = await packWorkflowBundle(spec, outDir);
      assert.equal(packed.packedAssets.length, 2, "mascot 和 brand_logo 两个引用都应被重写为相对路径");
      assert.equal(
        packed.packedAssets[0].relativePath,
        packed.packedAssets[1].relativePath,
        "相同内容的资产在 assets/ 中应自动去重为同一文件",
      );
      const assetFiles = await readdir(path.join(outDir, "assets"));
      assert.equal(assetFiles.length, 1);

      // 2. 静态依赖扫描与目录核验
      const inspected = await inspectBundleDir(outDir);
      assert.deepEqual(inspected.missingFiles, []);
      assert.deepEqual(inspected.dependencies.mediaKinds, ["image", "video"]);
      assert.equal(inspected.dependencies.requiresVision, true);
      assert.equal(inspected.dependencies.pinnedCapabilities.length, 1);
      assert.equal(inspected.dependencies.pinnedCapabilities[0].capabilityId, "image.vendor-a");
      assert.equal(inspected.dependencies.localAssets.length, 2);
      assert.equal(inspected.dependencies.remoteAssets.length, 1);

      // 3. 默认零配置加载：相对路径自动还原为 Data URL
      const loadedDefault = await loadWorkflowBundle(outDir);
      const mascotUrl = loadedDefault.spec.slots[0].presets?.[0].asset.url;
      assert.equal(mascotUrl, TINY_PNG_DATA_URL);
      assert.equal(loadedDefault.spec.constants?.[0].asset?.url, TINY_PNG_DATA_URL);
      assert.equal(loadedDefault.spec.slots[0].presets?.[1].asset.url, "https://cdn.example/ref-style.png");

      // 4. 自定义 assetResolver（例如上传到 OSS/CDN）：同一本地文件只调用 1 次 resolver
      let uploadCalls = 0;
      const loadedCustom = await loadWorkflowBundle(outDir, {
        assetResolver: async (ctx) => {
          uploadCalls++;
          const buf = await ctx.readBytes();
          assert.ok(buf.byteLength > 0);
          return `https://oss.example/bundles/${ctx.workflowId}/${ctx.fileName}`;
        },
      });
      assert.equal(uploadCalls, 1, "同一物理文件在加载期应去重只上传一次");
      assert.ok(
        loadedCustom.spec.slots[0].presets?.[0].asset.url.startsWith("https://oss.example/bundles/share.poster-kit/"),
      );
      assert.equal(
        loadedCustom.spec.slots[0].presets?.[0].asset.url,
        loadedCustom.spec.constants?.[0].asset?.url,
      );

      // 5. downloadRemoteAssets: true 支持全离线打包
      const offlineDir = path.join(tmpRoot, "poster-kit-offline");
      const packedOffline = await packWorkflowBundle(spec, offlineDir, {
        downloadRemoteAssets: true,
        stripPinned: true,
        fetch: (async () =>
          new Response(Buffer.from("fake-remote-webp-bytes"), {
            status: 200,
            headers: { "content-type": "image/webp" },
          })) as unknown as typeof fetch,
      });
      assert.equal(packedOffline.dependencies.remoteAssets.length, 0);
      assert.equal(packedOffline.dependencies.localAssets.length, 3);
      assert.equal(packedOffline.dependencies.pinnedCapabilities.length, 0);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("blocks path traversal and reports missing local bundle assets", async () => {
    assert.throws(() => normalizeRelativeAssetPath("../etc/passwd"), /路径穿越/);
    assert.throws(() => normalizeRelativeAssetPath("/abs/path.png"), /必须是相对路径/);
    assert.equal(normalizeRelativeAssetPath("assets\\hero.png"), "./assets/hero.png");

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wf-bundle-err-"));
    try {
      const badDir = path.join(tmpRoot, "missing-asset");
      const spec = makeShareableSpec();
      spec.slots[0].presets![0].asset.url = "./assets/does-not-exist.png";
      spec.constants![0].asset!.url = "https://cdn.example/logo.png";

      const packedDir = await packWorkflowBundle(
        {
          ...spec,
          slots: [
            {
              ...spec.slots[0],
              presets: [{ id: "mascot", label: "吉祥物", asset: { kind: "image", url: "https://cdn.example/m.png" } }],
            },
            spec.slots[1],
          ],
        },
        badDir,
      );
      // 篡改 workflow.json 指向缺失文件
      const edited = structuredClone(packedDir.spec);
      edited.slots[0].presets![0].asset.url = "./assets/missing.png";
      await writeFile(packedDir.specPath, JSON.stringify(edited, null, 2), "utf8");

      const inspected = await inspectBundleDir(badDir);
      assert.equal(inspected.missingFiles.length, 1);
      assert.equal(inspected.missingFiles[0].relativePath, "./assets/missing.png");
      await assert.rejects(() => loadWorkflowBundle(badDir), /引用的本地资产不存在/);

      // 篡改 workflow.json 注入路径穿越
      edited.slots[0].presets![0].asset.url = "../../secret.png";
      await writeFile(packedDir.specPath, JSON.stringify(edited, null, 2), "utf8");
      await assert.rejects(() => loadWorkflowBundle(badDir), /路径穿越/);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("supports load-time and runtime pinned capability fallback & strictPin mode", async () => {
    const spec = makeShareableSpec();
    // 简化成单生成节点以便专注验证 pinned 兼容行为
    spec.nodes = spec.nodes.filter((n) => n.id !== "gen_motion");
    spec.edges = [
      { from: "start", to: "analyze" },
      { from: "analyze", to: "gen_poster" },
      { from: "gen_poster", to: "end" },
    ];
    spec.outputs = [{ name: "poster", kind: "image", source: "{{gen_poster.outputs.0}}" }];

    // 1. 静态依赖与加载期 reconcilePinnedNodes：目标环境只有 vendor-b，没有 vendor-a
    const deps = inspectBundleDependencies(spec);
    assert.equal(deps.pinnedCapabilities[0].capabilityId, "image.vendor-a");

    const degraded = reconcilePinnedNodes(spec, ["image.vendor-b#generate"]);
    assert.equal(degraded.degradedNodes.length, 1);
    assert.equal(degraded.degradedNodes[0].nodeId, "gen_poster");
    assert.deepEqual(degraded.missingCapabilityIds, ["image.vendor-a"]);
    const genNodeAfter = degraded.spec.nodes.find((n) => n.id === "gen_poster")!;
    assert.equal(genNodeAfter.type === "generate" ? genNodeAfter.pinned : "bad", undefined);
    assert.equal(genNodeAfter.type === "generate" ? genNodeAfter.target : "bad", undefined);

    assert.throws(
      () => reconcilePinnedNodes(spec, ["image.vendor-b#generate"], { strictPin: true }),
      /严格 pin 模式校验失败[\s\S]*image\.vendor-a/,
    );

    // 2. 运行期默认自动降级（strictPin: false）：不调用 replay，自动回退 router.run 并发出 node_pin_fallback 事件
    const llm = createWorkflowLlmClient("mock", () => ({ poster_prompt: "星际品牌海报" }));
    let replayCalls = 0;
    let dynamicRunCalls = 0;
    const routerWithoutVendorA = makeFakeRouterWithCatalog({
      registeredAddresses: ["image.vendor-b#generate"],
      onReplay: async () => {
        replayCalls++;
        throw new Error("should not call replay when pinned capability is missing");
      },
      onRun: async (req) => {
        dynamicRunCalls++;
        assert.equal(req.target, undefined, "失效的 target 也应一并剥离让 router 自由选型");
        return {
          status: "succeeded",
          address: "image.vendor-b#generate",
          input: { prompt: req.prompt },
          taskId: "t-fallback-ok",
          task: {
            id: "t-fallback-ok",
            capabilityId: "image.vendor-b",
            capabilityVersion: "1.0.0",
            status: "succeeded",
            input: {},
            result: { data: [{ url: "https://cdn.example/fallback-vendor-b.png" }] },
            submitting: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          trace: {
            totalDurationMs: 2,
            vaultSummary: { promptLocked: false, assets: [] },
            compileAttempts: [],
            executionAttempts: [],
          },
        };
      },
    });

    const fallbackEvents: WorkflowEvent[] = [];
    const fallbackEngine = createWorkflowEngine({
      router: routerWithoutVendorA,
      llm,
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });
    const sub1 = await fallbackEngine.submit(spec, {
      slots: { hero: "preset:mascot", topic: "秋季新品" },
      onEvent: (ev) => {
        if (ev.type === "node_pin_fallback") fallbackEvents.push(ev);
      },
    });
    const view1 = await fallbackEngine.waitTask(sub1.taskId);
    assert.equal(view1?.task.status, "succeeded");
    assert.equal(replayCalls, 0);
    assert.equal(dynamicRunCalls, 1);
    assert.equal(fallbackEvents.length, 1);
    assert.equal(view1?.snapshot?.nodes.gen_poster.pinFallback?.pinnedAddress, "image.vendor-a#generate");
    assert.equal(view1?.snapshot?.outputs.poster?.asset?.url, "https://cdn.example/fallback-vendor-b.png");
    fallbackEngine.stop();

    // 3. 运行期严格模式（strictPin: true）：直接失败并报 PINNED_CAPABILITY_MISSING
    const strictEngine = createWorkflowEngine({
      router: routerWithoutVendorA,
      llm,
      strictPin: true,
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });
    const sub2 = await strictEngine.submit(spec, {
      slots: { hero: "preset:mascot", topic: "秋季新品" },
    });
    const view2 = await strictEngine.waitTask(sub2.taskId);
    assert.equal(view2?.task.status, "failed");
    assert.equal(view2?.snapshot?.status, "failed");
    assert.equal(view2?.snapshot?.nodes.gen_poster.error?.code, "PINNED_CAPABILITY_MISSING");
    assert.equal(dynamicRunCalls, 1, "严格模式不应触发动态路由调用");
    strictEngine.stop();
  });
});
