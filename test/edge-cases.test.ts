import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AigcRouter, CapabilityCatalog, RunResult } from "@miragari/aigc-router";
import {
  WorkflowCatalog,
  createWorkflowEngine,
  createWorkflowLlmClient,
  resolveSlotInputs,
  type WorkflowSpec,
} from "../src/index.js";

function makeLinearSpec(): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: {
      id: "edge.linear",
      name: "边界测试流",
      summary: "用于测试取消、单节点调试、Vision 降级与 unknown 放行",
      whenToUse: ["边界条件验证"],
    },
    slots: [
      {
        name: "photo",
        label: "原图",
        kind: "image",
        required: true,
        allowUpload: true,
        presets: [
          {
            id: "cup",
            label: "白瓷杯",
            asset: { kind: "image", url: "https://cdn.example/cup.png", label: "白瓷杯" },
          },
        ],
      },
    ],
    nodes: [
      { id: "start", type: "start" },
      {
        id: "describe",
        type: "llm",
        title: "描述原图",
        mode: "json",
        prompt: "请描述 {{start.slots.photo}}",
        outputFields: [{ name: "desc" }],
      },
      {
        id: "gen_1",
        type: "generate",
        title: "生成图1",
        outputKind: "image",
        prompt: "{{describe.fields.desc}}",
      },
      {
        id: "gen_2",
        type: "generate",
        title: "生成图2",
        outputKind: "image",
        prompt: "延伸 {{gen_1.outputs.0}}",
      },
      { id: "end", type: "end" },
    ],
    edges: [
      { from: "start", to: "describe" },
      { from: "describe", to: "gen_1" },
      { from: "gen_1", to: "gen_2" },
      { from: "gen_2", to: "end" },
    ],
    outputs: [{ name: "out", kind: "image", source: "{{gen_2.outputs.0}}" }],
  };
}

function makeFakeRouter(onRun: (req: Parameters<AigcRouter["run"]>[0]) => Promise<RunResult>): AigcRouter {
  return {
    catalog: { buildTocPrompt: () => "- [image.seedream-5-5#generate]" } as unknown as CapabilityCatalog,
    uiCards: () => [],
    plan: async () => {
      throw new Error("unused");
    },
    dispatch: async () => {
      throw new Error("unused");
    },
    dispatchReplay: async () => {
      throw new Error("unused");
    },
    pollTask: async () => undefined,
    cancelTask: async () => undefined,
    run: onRun,
    replay: async () => {
      throw new Error("unused");
    },
  };
}

describe("edge cases: AbortSignal, onlyNodeId, Vision fallback, preset labels, and unknown acknowledgement", () => {
  it("matches preset by label and rejects malformed non-URL media strings", () => {
    const spec = makeLinearSpec();
    const ok = resolveSlotInputs(spec, { photo: "白瓷杯" });
    assert.equal(ok.valid, true);
    assert.equal(ok.resolved.photo.presetId, "cup");

    const bad = resolveSlotInputs(spec, { photo: "not-a-valid-url-or-preset" });
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.some((e) => e.includes("媒体地址无效")));
  });

  it("gracefully falls back to text when Vision API fails, unless requireVision=true", async () => {
    const spec = makeLinearSpec();
    let textFallbackHit = false;
    const flakyVision = createWorkflowLlmClient("flaky-vision", {
      invoke: () => {
        textFallbackHit = true;
        return { desc: "fallback-caption" };
      },
      invokeWithImages: async () => {
        throw new Error("Vision LLM HTTP 400: The image format is illegal");
      },
    });

    const engine = createWorkflowEngine({
      router: makeFakeRouter(async () => {
        throw new Error("should not run generate in onlyNodeId=describe");
      }),
      llm: flakyVision,
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });

    const s1 = await engine.submit(spec, { slots: { photo: "preset:cup" }, onlyNodeId: "describe" });
    const r1 = await engine.waitTask(s1.taskId);
    assert.equal(r1?.task.status, "succeeded");
    assert.equal(r1?.snapshot?.status, "succeeded");
    assert.equal(textFallbackHit, true);
    assert.equal(r1?.snapshot?.nodes.describe.output?.fields?.desc, "fallback-caption");
    assert.equal(r1?.snapshot?.nodes.gen_1.status, "skipped");
    assert.equal(r1?.snapshot?.nodes.gen_2.status, "skipped");

    // 开启 requireVision=true 时必须严格失败
    const strictSpec = structuredClone(spec);
    const descNode = strictSpec.nodes.find((n) => n.id === "describe")!;
    if (descNode.type === "llm") descNode.requireVision = true;
    const s2 = await engine.submit(strictSpec, { slots: { photo: "preset:cup" }, onlyNodeId: "describe" });
    const r2 = await engine.waitTask(s2.taskId);
    assert.equal(r2?.task.status, "failed");
    assert.equal(r2?.snapshot?.status, "failed");
    assert.ok(r2?.snapshot?.error?.message.includes("image format is illegal"));
    engine.stop();
  });

  it("pauses cleanly on AbortSignal and allows explicit acknowledgeUnknownNodeIds retry", async () => {
    const spec = makeLinearSpec();
    const ac = new AbortController();
    const llm = createWorkflowLlmClient("fast", () => ({ desc: "cup" }));

    let attempt = 0;
    const router = makeFakeRouter(async (req) => {
      attempt++;
      if (attempt === 1) {
        // 模拟外部取消信号触发 cancelTask
        ac.abort(new Error("user cancelled"));
        await new Promise((resolve) => setTimeout(resolve, 60));
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      if (attempt === 2) {
        return {
          status: "unknown",
          address: "image.seedream-5-5#generate",
          taskId: "t-unk-1",
          error: { code: "TIMEOUT", message: "timeout" },
          trace: { totalDurationMs: 1, vaultSummary: { promptLocked: true, assets: [] }, compileAttempts: [], executionAttempts: [] },
        };
      }
      return {
        status: "succeeded",
        address: "image.seedream-5-5#generate",
        input: { prompt: req.prompt },
        taskId: `t-ok-${attempt}`,
        task: {
          id: `t-ok-${attempt}`,
          capabilityId: "image.seedream-5-5",
          capabilityVersion: "1.0.0",
          status: "succeeded",
          input: {},
          result: { data: [{ url: `https://cdn.example/${attempt}.png` }] },
          submitting: false,
          createdAt: 1,
          updatedAt: 1,
        },
        trace: { totalDurationMs: 1, vaultSummary: { promptLocked: true, assets: [] }, compileAttempts: [], executionAttempts: [] },
      } as RunResult;
    });

    const engine = createWorkflowEngine({
      router,
      llm,
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });
    const sPaused = await engine.submit(spec, { slots: { photo: "preset:cup" } });
    const paused = await engine.waitTask(sPaused.taskId, { signal: ac.signal });
    assert.equal(paused?.task.status, "cancelled");
    assert.equal(paused?.snapshot?.status, "paused");

    // 第 2 次运行命中 unknown
    const sUnk = await engine.submit(spec, { slots: { photo: "preset:cup" }, resumeFrom: paused!.snapshot!.runId });
    const unk = await engine.waitTask(sUnk.taskId);
    assert.equal(unk?.task.status, "unknown");
    assert.equal(unk?.task.error?.nextAction, "ask_user");
    assert.equal(unk?.snapshot?.status, "unknown");
    assert.equal(unk?.snapshot?.nodes.gen_1.submissionUncertain, true);

    // 显式确认后允许继续完成整条流
    const sDone = await engine.submit(spec, {
      slots: { photo: "preset:cup" },
      resumeFrom: unk!.snapshot!.runId,
      acknowledgeUnknownNodeIds: ["gen_1"],
    });
    const done = await engine.waitTask(sDone.taskId);
    assert.equal(done?.task.status, "succeeded");
    assert.equal(done?.snapshot?.status, "succeeded");
    assert.equal(done?.snapshot?.outputs.out?.asset?.url, "https://cdn.example/4.png");
    engine.stop();
  });

  it("renders concise WorkflowCatalog prompt for progressive disclosure", () => {
    const catalog = new WorkflowCatalog([makeLinearSpec()]);
    const prompt = catalog.buildCatalogPrompt();
    assert.ok(prompt.includes("[edge.linear]"));
    assert.ok(prompt.includes("photo:image*"));
    assert.ok(prompt.includes("适用: 边界条件验证"));
  });
});
