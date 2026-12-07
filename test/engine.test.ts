import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createLlmClient,
  type AigcRouter,
  type CapabilityCatalog,
  type RunResult,
} from "@miragari/aigc-router";
import {
  createWorkflowEngine,
  pinNodeFromSnapshot,
  workflowToTool,
  workflowToUiSchema,
  type WorkflowEvent,
  type WorkflowLlmAdapter,
  type WorkflowSpec,
} from "../src/index.js";
import { SqliteWorkflowStore } from "../src/sqlite-store.js";

function makeFakeTask(id: string, address: string, result: unknown): RunResult["task"] {
  return {
    id,
    capabilityId: address.split("#")[0],
    capabilityVersion: "1.0.0",
    status: "succeeded",
    input: {},
    result,
    submitting: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function createFakeRouter(handlers: {
  onRun: (req: Parameters<AigcRouter["run"]>[0]) => Promise<RunResult>;
  onReplay?: (address: string, input: Record<string, unknown>) => Promise<RunResult>;
}): AigcRouter {
  const fakeCatalog = {
    buildTocPrompt: () => "- [image.seedream-5-5#generate] 火山 Seedream 5.5 文生图/图生图",
  } as unknown as CapabilityCatalog;

  return {
    catalog: fakeCatalog,
    uiCards: () => [],
    plan: async () => {
      throw new Error("not used in fake");
    },
    dispatch: async () => {
      throw new Error("not used in fake");
    },
    dispatchReplay: async () => {
      throw new Error("not used in fake");
    },
    pollTask: async () => undefined,
    cancelTask: async () => undefined,
    run: handlers.onRun,
    replay: async (address, input) => {
      if (handlers.onReplay) return handlers.onReplay(address, input);
      return {
        status: "succeeded",
        address,
        input,
        taskId: `replay-${Date.now()}`,
        task: makeFakeTask("replay-1", address, {
          data: [{ url: "https://cdn.example/replayed.png", size: "1024x1024" }],
        }),
        trace: { totalDurationMs: 1, vaultSummary: { promptLocked: false, assets: [] }, compileAttempts: [], executionAttempts: [] },
      };
    },
  };
}

function makeParallelSpec(): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: {
      id: "brand.ip-poster",
      name: "IP 角色双图融合海报",
      summary: "选定角色与风格，先由 LLM 拆出 2 个分镜提示词，并行生成 2 张图，再融合为海报",
      whenToUse: ["需要多角度角色图融合海报"],
    },
    slots: [
      {
        name: "character",
        label: "主角立绘",
        kind: "image",
        required: true,
        allowUpload: false,
        presets: [
          {
            id: "xiao_ming",
            label: "小明",
            description: "蓝发赛博少年",
            asset: { kind: "image", url: "https://cdn.example/xiaoming.png", label: "小明立绘" },
          },
          {
            id: "xiao_hong",
            label: "小红",
            description: "红衣国风少女",
            asset: { kind: "image", url: "https://cdn.example/xiaohong.png", label: "小红立绘" },
          },
        ],
      },
      {
        name: "scene",
        label: "场景主题",
        kind: "text",
        required: true,
        description: "海报想要呈现的故事或地点",
      },
    ],
    nodes: [
      { id: "start", type: "start" },
      {
        id: "director",
        type: "llm",
        title: "分镜策划",
        mode: "json",
        prompt: "主角 {{start.slots.character}}，主题 {{start.slots.scene}}，拆出前景和背景两句画面词",
        outputFields: [
          { name: "shot_a", description: "分镜A" },
          { name: "shot_b", description: "分镜B" },
        ],
      },
      {
        id: "gen_a",
        type: "generate",
        title: "分镜A出图",
        outputKind: "image",
        prompt: "{{director.fields.shot_a}}，角色参考 {{start.slots.character}}",
      },
      {
        id: "gen_b",
        type: "generate",
        title: "分镜B出图",
        outputKind: "image",
        prompt: "{{director.fields.shot_b}}，角色参考 {{start.slots.character}}",
      },
      {
        id: "gen_merge",
        type: "generate",
        title: "融合海报",
        outputKind: "image",
        prompt: "融合 {{gen_a.outputs.0}} 与 {{gen_b.outputs.0}} 成为电影级海报",
      },
      { id: "end", type: "end" },
    ],
    edges: [
      { from: "start", to: "director" },
      { from: "director", to: "gen_a" },
      { from: "director", to: "gen_b" },
      { from: "gen_a", to: "gen_merge" },
      { from: "gen_b", to: "gen_merge" },
      { from: "gen_merge", to: "end" },
    ],
    outputs: [
      { name: "final_poster", kind: "image", source: "{{gen_merge.outputs.0}}", description: "最终融合海报" },
    ],
  };
}

describe("engine execution, caching, unknown guard, AI contract, planner, and sqlite store", () => {
  it("runs DAG in parallel, forwards RouterEvents, caches unchanged nodes on resume, and supports pinNode replay", async () => {
    const spec = makeParallelSpec();
    let inFlightGen = 0;
    let maxParallelGen = 0;
    const executedPrompts: string[] = [];
    let visionCalled = false;

    const llm: WorkflowLlmAdapter = {
      name: "mock-vision-llm",
      complete: async () => ({
        text: JSON.stringify({ shot_a: "neon rooftop", shot_b: "rainy alley" }),
      }),
      completeWithImages: async (req) => {
        visionCalled = req.images.length === 1;
        return {
          text: JSON.stringify({ shot_a: "neon rooftop", shot_b: "rainy alley" }),
          usage: { totalTokens: 42 },
        };
      },
    };

    const router = createFakeRouter({
      onRun: async (req) => {
        inFlightGen++;
        maxParallelGen = Math.max(maxParallelGen, inFlightGen);
        executedPrompts.push(req.prompt ?? "");
        req.onEvent?.({ type: "execute_start", address: "image.seedream-5-5#generate" });
        await new Promise((r) => setTimeout(r, 25));
        inFlightGen--;
        const idx = executedPrompts.length;
        return {
          status: "succeeded",
          address: "image.seedream-5-5#generate",
          input: { prompt: req.prompt, size: "2K" },
          taskId: `task-${idx}`,
          task: makeFakeTask(`task-${idx}`, "image.seedream-5-5#generate", {
            data: [{ url: `https://cdn.example/out-${idx}.png`, size: "1024x1024" }],
          }),
          trace: { totalDurationMs: 25, vaultSummary: { promptLocked: true, assets: [] }, compileAttempts: [], executionAttempts: [] },
        };
      },
    });

    const store = new SqliteWorkflowStore(":memory:");
    store.saveWorkflow(spec);
    assert.equal(store.listWorkflows().length, 1);

    const engine = createWorkflowEngine({
      router,
      llm,
      runStore: store,
      workflows: [spec],
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });
    const events: WorkflowEvent[] = [];

    const firstSub = await engine.submit("brand.ip-poster", {
      slots: { character: "preset:xiao_ming", scene: "赛博雨夜" },
      onEvent: (e) => events.push(e),
    });
    assert.equal(firstSub.address, "wf.brand.ip-poster#run");
    const first = await engine.waitTask(firstSub.taskId);

    assert.equal(first?.task.status, "succeeded");
    assert.equal(first?.snapshot?.status, "succeeded");
    assert.equal(visionCalled, true, "llm 节点应自动调用多模态 completeWithImages");
    assert.equal(maxParallelGen, 2, "gen_a 与 gen_b 应当真正并行执行");
    assert.equal(first?.snapshot?.outputs.final_poster?.asset?.url, "https://cdn.example/out-3.png");
    assert.ok(events.some((e) => e.type === "router_event" && e.nodeId === "gen_a"));

    // 从 SQLite 持久化里能完整读回
    const saved = await engine.getRun(first!.snapshot!.runId);
    assert.equal(saved?.status, "succeeded");

    // 修改 gen_merge 的 prompt 后增量重跑：director / gen_a / gen_b 应全部命中缓存不重跑！
    executedPrompts.length = 0;
    const editedSpec = structuredClone(spec);
    const mergeNode = editedSpec.nodes.find((n) => n.id === "gen_merge")!;
    if (mergeNode.type === "generate") mergeNode.prompt += "，增加暖色光晕";

    const cachedEvents: string[] = [];
    const secondSub = await engine.submit(editedSpec, {
      slots: { character: "preset:xiao_ming", scene: "赛博雨夜" },
      resumeFrom: first!.snapshot!.runId,
      onEvent: (e) => {
        if (e.type === "node_cached") cachedEvents.push(e.nodeId);
      },
    });
    assert.equal(secondSub.address, "wf.execute#resume");
    const second = await engine.waitTask(secondSub.taskId);
    assert.equal(second?.task.status, "succeeded");
    assert.equal(second?.snapshot?.status, "succeeded");
    assert.equal(executedPrompts.length, 1, "只应重跑被改动的 gen_merge 节点");
    assert.ok(cachedEvents.includes("director"));
    assert.ok(cachedEvents.includes("gen_a"));
    assert.ok(cachedEvents.includes("gen_b"));

    // 测试一键 pinNodeFromSnapshot 确定性 replay
    let replayCalledWith: string | undefined;
    const pinnedRouter = createFakeRouter({
      onRun: async () => {
        throw new Error("pinned 节点不应再走 router.run");
      },
      onReplay: async (address, input) => {
        replayCalledWith = `${address}:${String(input.size)}`;
        return {
          status: "succeeded",
          address,
          input,
          taskId: "replay-ok",
          task: makeFakeTask("replay-ok", address, {
            data: [{ url: "https://cdn.example/pinned.png" }],
          }),
          trace: { totalDurationMs: 1, vaultSummary: { promptLocked: false, assets: [] }, compileAttempts: [], executionAttempts: [] },
        };
      },
    });
    const pinnedSpec = pinNodeFromSnapshot(spec, first!.snapshot!, "gen_merge");
    const pinnedEngine = createWorkflowEngine({
      router: pinnedRouter,
      llm,
      runStore: store,
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });
    const thirdSub = await pinnedEngine.submit(pinnedSpec, {
      slots: { character: "preset:xiao_ming", scene: "赛博雨夜" },
      resumeFrom: first!.snapshot!,
    });
    const third = await pinnedEngine.waitTask(thirdSub.taskId);
    assert.equal(third?.task.status, "succeeded");
    assert.equal(third?.snapshot?.status, "succeeded");
    assert.equal(replayCalledWith, "image.seedream-5-5#generate:2K");
    assert.equal(third?.snapshot?.outputs.final_poster?.asset?.url, "https://cdn.example/pinned.png");
    pinnedEngine.stop();
    engine.stop();
    store.close();
  });

  it("halts immediately on unknown node and blocks accidental retry without acknowledgement", async () => {
    const spec = makeParallelSpec();
    const llm = createLlmClient("mock", async () => ({ shot_a: "a", shot_b: "b" }));
    let runCalls = 0;
    const router = createFakeRouter({
      onRun: async () => {
        runCalls++;
        return {
          status: "unknown",
          address: "image.seedream-5-5#generate",
          taskId: "task-uncertain-42",
          error: { code: "TIMEOUT", message: "响应超时状态不明" },
          trace: { totalDurationMs: 5, vaultSummary: { promptLocked: true, assets: [] }, compileAttempts: [], executionAttempts: [] },
        };
      },
    });

    const engine = createWorkflowEngine({
      router,
      llm,
      workflows: [spec],
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });
    const s1 = await engine.submit("brand.ip-poster", {
      slots: { character: "preset:xiao_ming", scene: "太空" },
      maxConcurrency: 1,
    });
    const r1 = await engine.waitTask(s1.taskId);
    assert.equal(r1?.task.status, "unknown");
    assert.equal(r1?.task.error?.nextAction, "ask_user");
    assert.equal(r1?.snapshot?.status, "unknown");
    assert.equal(r1?.snapshot?.nodes.gen_a.submissionUncertain, true);
    assert.equal(r1?.snapshot?.nodes.gen_a.taskId, "task-uncertain-42");
    assert.equal(runCalls, 1);

    // 不带 acknowledgeUnknownNodeIds 直接 resume：必须被熔断拦住，0 次上游调用！
    const s2 = await engine.submit("brand.ip-poster", {
      slots: { character: "preset:xiao_ming", scene: "太空" },
      resumeFrom: r1!.snapshot!.runId,
    });
    assert.equal(s2.address, "wf.brand.ip-poster#resume");
    const r2 = await engine.waitTask(s2.taskId);
    assert.equal(r2?.task.status, "unknown");
    assert.equal(r2?.task.error?.nextAction, "ask_user");
    assert.equal(r2?.snapshot?.status, "unknown");
    assert.equal(r2?.snapshot?.error?.code, "UNKNOWN_SUBMISSION_GUARD");
    assert.equal(runCalls, 1);
    engine.stop();
  });

  it("generates AI-First Tool/UI schemas and supports fillSlots + need_input", async () => {
    const spec = makeParallelSpec();
    const tool = workflowToTool(spec);
    assert.equal(tool.name, "workflow_brand_ip_poster");
    assert.deepEqual(tool.inputSchema.properties.character.enum, ["preset:xiao_ming", "preset:xiao_hong"]);
    assert.deepEqual(tool.inputSchema.required, ["character", "scene"]);

    const ui = workflowToUiSchema(spec);
    assert.equal(ui.fields[0].widget, "preset-picker");
    assert.equal(ui.fields[0].allowUpload, false);

    // 只提了角色没提场景 -> 自动返回 need_input 追问 scene（0 提交、0 生图费）
    const llmMissing = createLlmClient("fill-missing", async () => ({
      slots: { character: "preset:xiao_hong" },
      summary: "已匹配预设小红，缺少场景主题",
    }));
    const engine = createWorkflowEngine({
      router: createFakeRouter({ onRun: async () => { throw new Error("should not execute"); } }),
      llm: llmMissing,
      workflows: [spec],
    });
    const res = await engine.submitByIntent("brand.ip-poster", { intent: "帮我用小红做一张海报" });
    assert.equal(res.status, "need_input");
    assert.equal(res.fillResult.missing[0].slotName, "scene");
    engine.stop();
  });

  it("self-repairs an invalid DAG produced by WorkflowPlanner on attempt 1", async () => {
    let call = 0;
    const llm = createLlmClient("planner-repair", async (input) => {
        call++;
        if (call === 1) {
          // 故意缺边导致孤立节点/祖先引用报错
          return {
            summary: "初稿（故意缺少连线）",
            spec: {
              format: "aigc-workflow",
              version: 1,
              meta: { id: "dyn.test", name: "测试流", summary: "两步测试" },
              slots: [{ name: "topic", kind: "text", required: true }],
              nodes: [
                { id: "start", type: "start" },
                { id: "g1", type: "generate", title: "生图", outputKind: "image", prompt: "{{start.slots.topic}}" },
                { id: "end", type: "end" },
              ],
              edges: [{ from: "start", to: "end" }],
              outputs: [{ name: "img", kind: "image", source: "{{g1.outputs.0}}" }],
            },
          };
        }
        // 第 2 次收到报错反馈后修复 edges
        assert.ok(input.prompt.includes("孤立") || input.prompt.includes("未连接"));
        return {
          summary: "修复后的单步生图流",
          spec: {
            format: "aigc-workflow",
            version: 1,
            meta: { id: "dyn.test", name: "测试流", summary: "两步测试" },
            slots: [{ name: "topic", kind: "text", required: true }],
            nodes: [
              { id: "start", type: "start" },
              { id: "g1", type: "generate", title: "生图", outputKind: "image", prompt: "{{start.slots.topic}}" },
              { id: "end", type: "end" },
            ],
            edges: [
              { from: "start", to: "g1" },
              { from: "g1", to: "end" },
            ],
            outputs: [{ name: "img", kind: "image", source: "{{g1.outputs.0}}" }],
          },
        };
    });

    const engine = createWorkflowEngine({
      router: createFakeRouter({ onRun: async () => { throw new Error("not used"); } }),
      llm,
    });

    const planned = await engine.plan({ intent: "根据主题画一张插画" });
    assert.equal(planned.status, "ready");
    assert.equal(planned.attempts.length, 2);
    assert.equal(planned.attempts[0].status, "validation_failed");
    assert.equal(planned.attempts[1].status, "ready");
  });
});
