import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRouter } from "@miragari/aigc-router";
import { createExecutor, defineCapability, MemoryStore, type CapabilityDef } from "@miragari/async-exec/core";
import {
  computeNodeSignatures,
  createWorkflowEngine,
  createWorkflowLlmClient,
  inspectPinCandidates,
  MemoryRunStore,
  resolveSlotInputs,
  templatizePinnedNode,
  unpinNode,
  validatePinnedWorkflow,
  workflowToTool,
  workflowToUiSchema,
  type WorkflowSpec,
} from "../src/index.js";
import { SqliteWorkflowStore } from "../src/sqlite-store.js";

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const imageCap: CapabilityDef = defineCapability({
  id: "demo.img",
  version: "1",
  tags: ["image"],
  config: { BASE_URL: { type: "string", pattern: "^https://" } },
  secrets: { API_KEY: {} },
  input: {
    type: "object",
    required: ["prompt"],
    properties: {
      prompt: { type: "string" },
      size: { type: "string", enum: ["1024x1024", "1920x1080"], default: "1024x1024" },
      watermark: { type: "boolean", default: true },
    },
  },
  http: {
    submit: {
      method: "POST",
      url: "{{config.BASE_URL}}/img",
      headers: { Authorization: "Bearer {{secret.API_KEY}}" },
      body: { prompt: "{{input.prompt}}", size: "{{input.size}}", watermark: "{{input.watermark}}" },
    },
  },
  completion: { mode: "sync", result: "$.data" },
});

const videoCap: CapabilityDef = defineCapability({
  id: "demo.vid",
  version: "1",
  tags: ["video"],
  config: { BASE_URL: { type: "string", pattern: "^https://" } },
  secrets: { API_KEY: {} },
  input: {
    type: "object",
    required: ["prompt", "first_frame"],
    properties: {
      prompt: { type: "string" },
      first_frame: { type: "string" },
      duration: { type: "integer", enum: [5, 10, 15], default: 5 },
      generate_audio: { type: "boolean", default: true },
      seed: { type: "integer", minimum: 0, maximum: 999999 },
      watermark: { type: "boolean", default: true },
    },
  },
  scenarios: {
    i2v: {
      summary: "图生视频",
      fixed: { mode: "i2v" },
      example: { prompt: "cat running", first_frame: "https://example.com/a.png", duration: 5 },
    },
  },
  http: {
    submit: {
      method: "POST",
      url: "{{config.BASE_URL}}/vid",
      headers: { Authorization: "Bearer {{secret.API_KEY}}" },
      body: "{{input}}",
    },
  },
  completion: { mode: "sync", result: "$.data" },
});

function baseWorkflow(): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: {
      id: "wf.poster_video",
      name: "海报转短视频",
      summary: "先生成主体图，再生成短视频",
    },
    slots: [
      { name: "subject", label: "主体", kind: "text", required: true },
    ],
    nodes: [
      { id: "start", type: "start" },
      {
        id: "gen_img",
        type: "generate",
        title: "生成首帧图",
        outputKind: "image",
        target: "demo.img",
        prompt: "{{start.slots.subject}}",
      },
      {
        id: "gen_vid",
        type: "generate",
        title: "生成视频",
        outputKind: "video",
        target: "demo.vid#i2v",
        prompt: "让 {{start.slots.subject}} 动起来",
        assetBindings: [{ source: "{{gen_img.outputs.0}}", roleHint: "首帧" }],
      },
      { id: "end", type: "end" },
    ],
    edges: [
      { from: "start", to: "gen_img" },
      { from: "gen_img", to: "gen_vid" },
      { from: "gen_vid", to: "end" },
    ],
    outputs: [
      { name: "image", kind: "image", source: "{{gen_img.outputs.0}}" },
      { name: "video", kind: "video", source: "{{gen_vid.outputs.0}}" },
    ],
  };
}

describe("aigc-workflow：多租户 BYOK 作用域隔离 + 节点模板固化与 0-LLM 执行闭环", () => {
  it("executionScope 全链路透传至内层 async-exec、支持按 scope 查历史、拦截跨租户 resumeFrom，且不污染节点签名", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const innerExecutor = await createExecutor(
      {
        store: new MemoryStore(),
        configProvider: (_name, ctx) =>
          ctx.scope?.tenantId === "tenant_b"
            ? "https://tenant-b.example.com"
            : "https://tenant-a.example.com",
        secrets: (_name, ctx) =>
          ctx?.scope?.tenantId === "tenant_b" ? "sk-tenant-b" : "sk-tenant-a",
        fetch: async (input, init) => {
          const url = String(input);
          calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
          if (url.endsWith("/img")) {
            return jsonRes(200, { data: { url: "https://cdn.example.com/frame1.png" } });
          }
          return jsonRes(200, { data: { url: "https://cdn.example.com/clip1.mp4" } });
        },
      },
      [imageCap, videoCap],
    );

    let llmCalls = 0;
    const mockInvoke = async (req: { prompt: string }) => {
      llmCalls++;
      if (req.prompt.includes("demo.vid") || req.prompt.includes("first_frame")) {
        return {
          text: JSON.stringify({
            status: "ready",
            input: {
              prompt: "$PROMPT",
              first_frame: "$IMG_1",
              duration: 5,
              generate_audio: true,
              watermark: true,
            },
            summary: "vid",
          }),
        };
      }
      return {
        text: JSON.stringify({
          status: "ready",
          input: { prompt: "$PROMPT", size: "1024x1024", watermark: true },
          summary: "img",
        }),
      };
    };
    const mockLlm = createWorkflowLlmClient("mock-wf", mockInvoke);

    const router = createRouter({ capabilities: [imageCap, videoCap], llm: mockLlm, executor: innerExecutor });
    const sqliteRunStore = new SqliteWorkflowStore(":memory:");
    const engine = createWorkflowEngine({
      router,
      llm: mockLlm,
      runStore: sqliteRunStore,
      poll: { intervalMs: 10, backoff: 1, maxIntervalMs: 20 },
    });

    const wf = baseWorkflow();
    const sig1 = computeNodeSignatures(wf, resolveSlotInputs(wf, { subject: "橘猫" }).resolved);

    // 租户 A 执行工作流
    const subA = await engine.submit(wf, {
      slots: { subject: "橘猫" },
      executionScope: { tenantId: "tenant_a", channelId: "ch_a" },
    });
    const viewA = await engine.waitTask(subA.taskId, { timeoutMs: 5000 });
    assert.equal(viewA?.task.status, "succeeded");
    assert.deepEqual(viewA?.task.scope, { tenantId: "tenant_a", channelId: "ch_a" });
    assert.deepEqual(viewA?.snapshot?.executionScope, { tenantId: "tenant_a", channelId: "ch_a" });
    assert.ok(calls.every((c) => c.url.startsWith("https://tenant-a.example.com") && c.auth === "Bearer sk-tenant-a"));

    // 节点签名不受 executionScope 影响
    const sig2 = computeNodeSignatures(wf, resolveSlotInputs(wf, { subject: "橘猫" }).resolved);
    assert.deepEqual(sig1, sig2);

    // SqliteWorkflowStore 按 scope 过滤
    const runsA = await engine.listRuns(wf.meta.id, { scope: { tenantId: "tenant_a" } });
    const runsB = await engine.listRuns(wf.meta.id, { scope: { tenantId: "tenant_b" } });
    assert.equal(runsA.length, 1);
    assert.equal(runsB.length, 0);

    // 租户 B 试图 resumeFrom 租户 A 的 runId → 必须被硬隔离拒绝！
    const badSub = await engine.submit(wf, {
      slots: { subject: "橘猫" },
      resumeFrom: subA.runId,
      executionScope: { tenantId: "tenant_b" },
    });
    const badView = await engine.waitTask(badSub.taskId, { timeoutMs: 5000 });
    assert.equal(badView?.task.status, "failed");
    assert.match(badView?.task.error?.message ?? "", /跨租户 resumeFrom 被拒绝/);

    // 单次运行覆盖 llm（验证 llm override 生效）
    let overrideCalled = 0;
    const overrideLlm = createWorkflowLlmClient("byok-llm", async (req) => {
      overrideCalled++;
      return mockInvoke(req);
    });
    const subB = await engine.submit(wf, {
      slots: { subject: "蓝猫" },
      executionScope: { tenantId: "tenant_b" },
      llm: overrideLlm,
    });
    const viewB = await engine.waitTask(subB.taskId, { timeoutMs: 5000 });
    assert.equal(viewB?.task.status, "succeeded");
    assert.ok(overrideCalled > 0);
    assert.ok(calls.some((c) => c.url.startsWith("https://tenant-b.example.com") && c.auth === "Bearer sk-tenant-b"));

    engine.stop();
    innerExecutor.stop();
    sqliteRunStore.close();
  });

  it("动态运行 → inspectPinCandidates → templatizePinnedNode → validatePinnedWorkflow → 0 LLM 强类型模板执行 → unpinNode", async () => {
    const receivedBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const innerExecutor = await createExecutor(
      {
        store: new MemoryStore(),
        config: { BASE_URL: "https://api.example.com" },
        secrets: () => "sk-test-key",
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          receivedBodies.push({ path: url.pathname, body });
          if (url.pathname === "/img") {
            return jsonRes(200, { data: { url: "https://cdn.example.com/hero.png" } });
          }
          return jsonRes(200, { data: { url: "https://cdn.example.com/final.mp4" } });
        },
      },
      [imageCap, videoCap],
    );

    const exploreLlm = createWorkflowLlmClient("explore-llm", async (req) => {
      if (req.prompt.includes("first_frame")) {
        return {
          text: JSON.stringify({
            status: "ready",
            input: {
              prompt: "$PROMPT",
              first_frame: "$IMG_1",
              duration: 5,
              generate_audio: true,
              watermark: true,
            },
            summary: "vid",
          }),
        };
      }
      return {
        text: JSON.stringify({
          status: "ready",
          input: { prompt: "$PROMPT", size: "1024x1024", watermark: true },
          summary: "img",
        }),
      };
    });

    const exploreRouter = createRouter({ capabilities: [imageCap, videoCap], llm: exploreLlm, executor: innerExecutor });
    const exploreEngine = createWorkflowEngine({
      router: exploreRouter,
      llm: exploreLlm,
      runStore: new MemoryRunStore(),
      poll: { intervalMs: 10, backoff: 1, maxIntervalMs: 20 },
    });

    const wf = baseWorkflow();
    const exploreSub = await exploreEngine.submit(wf, { slots: { subject: "赛博朋克机械猫" } });
    const exploreView = await exploreEngine.waitTask(exploreSub.taskId, { timeoutMs: 5000 });
    assert.equal(exploreView?.task.status, "succeeded");
    const snap = exploreView!.snapshot!;

    // 1. inspectPinCandidates 检查可固化/暴露参数与上游引用推荐
    const vidCandidates = inspectPinCandidates(wf, "gen_vid", [imageCap, videoCap], snap);
    assert.equal(vidCandidates.address, "demo.vid#i2v");
    const modeField = vidCandidates.fields.find((f) => f.name === "mode");
    assert.equal(modeField?.fixedByScenario, true);
    const frameField = vidCandidates.fields.find((f) => f.name === "first_frame");
    assert.equal(frameField?.suggestedRef, "{{gen_img.outputs.0}}");
    const durField = vidCandidates.fields.find((f) => f.name === "duration");
    assert.deepEqual(durField?.enumValues, [5, 10, 15]);

    // 2. 依次固化两个节点：
    //    - gen_img 固定 watermark=false，暴露 size（保留全部合法枚举）
    //    - gen_vid 自动反代 first_frame={{gen_img.outputs.0}}，固定 watermark=false，
    //      暴露 duration（子集 [5, 10] 数字 choice）、generate_audio（boolean）、可选 seed（number，缺省省略）
    let pinnedWf = templatizePinnedNode(wf, {
      nodeId: "gen_img",
      snapshot: snap,
      capabilities: [imageCap, videoCap],
      fixedValues: { watermark: false },
      exposeFields: [{ field: "size", label: "尺寸", defaultValue: "1024x1024" }],
    });
    pinnedWf = templatizePinnedNode(pinnedWf, {
      nodeId: "gen_vid",
      snapshot: snap,
      capabilities: [imageCap, videoCap],
      fixedValues: { watermark: false },
      exposeFields: [
        { field: "duration", label: "时长(秒)", allowedValues: [5, 10], defaultValue: 5 },
        { field: "generate_audio", label: "开启音效", defaultValue: true },
        { field: "seed", label: "随机种子", required: false },
      ],
    });

    // 验证 scenario fixed 字段 (mode) 已自动剔除、上游 URL 自动反代、可选 seed 带 `?`
    const vidNode = pinnedWf.nodes.find((n) => n.id === "gen_vid")!;
    assert.equal(vidNode.type, "generate");
    if (vidNode.type === "generate") {
      assert.equal("mode" in (vidNode.pinned?.inputTemplate ?? {}), false);
      assert.equal(vidNode.pinned?.inputTemplate.first_frame, "{{gen_img.outputs.0}}");
      assert.equal(vidNode.pinned?.inputTemplate.duration, "{{start.slots.duration}}");
      assert.equal(vidNode.pinned?.inputTemplate.generate_audio, "{{start.slots.generate_audio}}");
      assert.equal(vidNode.pinned?.inputTemplate.seed, "{{start.slots.seed?}}");
      assert.equal(vidNode.pinned?.inputTemplate.watermark, false);
    }

    // 验证 workflowToTool & workflowToUiSchema 正确生成 number / boolean / typed choice
    const tool = workflowToTool(pinnedWf);
    assert.deepEqual(tool.inputSchema.properties.duration?.enum, [5, 10]);
    assert.equal(tool.inputSchema.properties.duration?.type, "integer");
    assert.equal(tool.inputSchema.properties.generate_audio?.type, "boolean");
    assert.equal(tool.inputSchema.properties.seed?.type, "integer");
    const ui = workflowToUiSchema(pinnedWf);
    assert.equal(ui.fields.find((f) => f.name === "generate_audio")?.widget, "toggle");
    assert.equal(ui.fields.find((f) => f.name === "seed")?.widget, "number");

    // 3. 发布前静态体检：全部选项边界通过
    const checkOk = validatePinnedWorkflow(pinnedWf, [imageCap, videoCap]);
    assert.equal(checkOk.valid, true, JSON.stringify(checkOk.issues));
    assert.deepEqual(checkOk.checkedNodes, ["gen_img", "gen_vid"]);

    // 篡改一个非法枚举选项 → 静态体检立即拦截
    const brokenWf = structuredClone(pinnedWf);
    const durSlot = brokenWf.slots.find((s) => s.name === "duration")!;
    durSlot.options = [{ value: 5, label: "5s" }, { value: 99, label: "99s" }];
    const checkBad = validatePinnedWorkflow(brokenWf, [imageCap, videoCap]);
    assert.equal(checkBad.valid, false);
    assert.ok(checkBad.issues.some((i) => i.variant === "slot:duration=99"));

    // 4. 用“一旦被调用就抛错的 LLM”执行固化工作流 → 证明严格 0 LLM 成本 + 强类型还原 + 可选字段省略！
    receivedBodies.length = 0;
    const forbiddenLlm = createWorkflowLlmClient("zero-llm-guard", async () => {
      throw new Error("Pinned workflow must NOT invoke LLM!");
    });
    const prodRouter = createRouter({ capabilities: [imageCap, videoCap], llm: forbiddenLlm, executor: innerExecutor });
    const prodEngine = createWorkflowEngine({
      router: prodRouter,
      llm: forbiddenLlm,
      poll: { intervalMs: 10, backoff: 1, maxIntervalMs: 20 },
    });
    prodEngine.registerWorkflow(pinnedWf);

    const prodSub = await prodEngine.submit(pinnedWf.meta.id, {
      slots: {
        subject: "复古蒸汽朋克飞艇",
        size: "1920x1080",
        duration: 10,
        generate_audio: false,
        // 故意不传 seed，验证 {{start.slots.seed?}} 自动省略 key
      },
    });
    const prodView = await prodEngine.waitTask(prodSub.taskId, { timeoutMs: 5000 });
    assert.equal(prodView?.task.status, "succeeded", JSON.stringify(prodView?.task.error));

    const imgBody = receivedBodies.find((b) => b.path === "/img")?.body;
    const vidBody = receivedBodies.find((b) => b.path === "/vid")?.body;
    assert.deepEqual(imgBody, { prompt: "复古蒸汽朋克飞艇", size: "1920x1080", watermark: false });
    assert.equal(vidBody?.mode, "i2v"); // 由 async-exec 自动合入 fixed
    assert.equal(vidBody?.first_frame, "https://cdn.example.com/hero.png");
    assert.strictEqual(vidBody?.duration, 10);
    assert.strictEqual(vidBody?.generate_audio, false);
    assert.strictEqual(vidBody?.watermark, false);
    assert.equal("seed" in (vidBody ?? {}), false, "omitted optional slot must not appear in payload");

    // 5. unpinNode 一键切回动态态
    const unpinned = unpinNode(pinnedWf, "gen_vid");
    const restoredVid = unpinned.nodes.find((n) => n.id === "gen_vid")!;
    assert.equal(restoredVid.type === "generate" && restoredVid.pinned, undefined);
    assert.equal(restoredVid.type === "generate" && restoredVid.prompt, "让 {{start.slots.subject}} 动起来");

    prodEngine.stop();
    exploreEngine.stop();
    innerExecutor.stop();
  });
});
