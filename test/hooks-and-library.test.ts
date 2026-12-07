import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRouter } from "@miragari/aigc-router";
import {
  createExecutor,
  defineCapability,
  MemoryStore,
  type CapabilityDef,
} from "@miragari/async-exec/core";
import {
  composeWorkflowHooks,
  createWorkflowEngine,
  createWorkflowLlmClient,
  MemoryRunStore,
  MemoryWorkflowStore,
  type AfterNodeContext,
  type RunFinishedContext,
  type WorkflowSpec,
} from "../src/index.js";

const syncImageCap: CapabilityDef = defineCapability({
  id: "image.hook-sync",
  version: "1",
  input: {
    type: "object",
    required: ["prompt"],
    properties: { prompt: { type: "string" } },
  },
  http: {
    submit: {
      method: "POST",
      url: "https://official.example.com/v1/gen",
      body: { model: "official-img", prompt: "{{input.prompt}}" },
    },
  },
  completion: { mode: "sync", result: "$.data" },
});

const hookSpec: WorkflowSpec = {
  format: "aigc-workflow",
  version: 1,
  meta: {
    id: "wf_from_lib",
    name: "三层钩子联调工作流",
    summary: "测试 libraryStore 回源 + beforeNode + afterNode + onRunFinished",
  },
  slots: [{ name: "topic", label: "主题", kind: "text", required: true }],
  nodes: [
    { id: "start", type: "start" },
    {
      id: "draft",
      type: "llm",
      title: "文案生成",
      mode: "text",
      system: "你是专家",
      prompt: "写一句关于 {{start.slots.topic}} 的画面描述",
    },
    {
      id: "paint",
      type: "generate",
      title: "出图",
      outputKind: "image",
      prompt: "{{draft.text}}",
      pinned: {
        address: "image.hook-sync",
        inputTemplate: { prompt: "{{draft.text}}" },
      },
    },
    { id: "end", type: "end" },
  ],
  edges: [
    { from: "start", to: "draft" },
    { from: "draft", to: "paint" },
    { from: "paint", to: "end" },
  ],
  outputs: [{ name: "img", kind: "image", source: "{{paint.outputs.0}}" }],
};

describe("aigc-workflow 钩子与异步模板回源（三层钩子贯通验证）", () => {
  it("libraryStore 异步回源 + 三层钩子贯通（workflow.beforeNode → router.beforeDispatch → async-exec.transformRequest）+ onRunFinished 异常隔离", async () => {
    const libraryStore = new MemoryWorkflowStore();
    libraryStore.saveWorkflow(hookSpec); // 仅存于 libraryStore，不预注册到内存 catalog

    const seenModels: string[] = [];
    const seenScopes: Array<Record<string, string> | undefined> = [];
    const afterNodes: AfterNodeContext[] = [];
    const finishedRuns: RunFinishedContext[] = [];

    const innerEx = await createExecutor(
      {
        store: new MemoryStore(),
        mode: "stateless",
        transformRequest(req, ctx) {
          seenScopes.push(ctx.scope);
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          if (ctx.scope?.channelId === "ch_relay_paint") {
            body.model = "relay-img-v2";
          }
          seenModels.push(String(body.model));
          return { ...req, body: JSON.stringify(body) };
        },
        fetch: async () =>
          new Response(
            JSON.stringify({ data: [{ url: "https://cdn.example.com/hook-ok.png" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
      [syncImageCap],
    );

    const wfLlm = createWorkflowLlmClient("mock-wf", async () => ({
      text: "neon skyline",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }));

    const router = createRouter({
      capabilities: [syncImageCap],
      llm: wfLlm,
      executor: innerEx,
      dispatchMode: "submitNow",
      beforeDispatch(ctx) {
        return {
          executionScope: {
            channelId: ctx.executionScope?.preferRelay === "1" ? "ch_relay_paint" : "ch_default",
          },
        };
      },
    });

    const engine = createWorkflowEngine({
      mode: "stateless",
      router,
      llm: wfLlm,
      runStore: new MemoryRunStore(),
      libraryStore,
      hooks: composeWorkflowHooks(
        {
          beforeNode(ctx) {
            if (ctx.node.id === "paint") {
              return { executionScopePatch: { preferRelay: "1" } };
            }
          },
        },
        {
          afterNode(ctx) {
            afterNodes.push(ctx);
          },
          onRunFinished(ctx) {
            finishedRuns.push(ctx);
            throw new Error("webhook timeout — must be isolated");
          },
        },
      ),
    });

    // 直接按字符串 ID 启动，自动从 libraryStore 异步回源加载
    const started = await engine.startRun("wf_from_lib", {
      slots: { topic: "未来城市" },
      executionScope: { tenantId: "t_hooks" },
    });
    assert.equal(started.status, "started");
    assert.equal(started.snapshot.status, "succeeded");
    assert.equal(started.snapshot.outputs.img?.asset?.url, "https://cdn.example.com/hook-ok.png");

    // 验证三层钩子贯通：workflow 注入 preferRelay → router 选中 ch_relay_paint → async-exec 改写 model
    assert.deepEqual(seenModels, ["relay-img-v2"]);
    assert.deepEqual(seenScopes[0], {
      tenantId: "t_hooks",
      preferRelay: "1",
      channelId: "ch_relay_paint",
    });
    assert.deepEqual(
      afterNodes.map((n) => n.node.id),
      ["start", "draft", "paint", "end"],
    );
    assert.equal(finishedRuns.length, 1);
    assert.equal(finishedRuns[0]?.reason, "finish");
    assert.equal(finishedRuns[0]?.snapshot.status, "succeeded");
  });

  it("beforeNode abort 预算拦截（保留已完成上游缓存、零上游调用）与 skipWithOutput 短路（stateless & worker 均一致）", async () => {
    for (const mode of ["stateless", "worker"] as const) {
      let upstreamCalls = 0;
      const finished: RunFinishedContext[] = [];
      let blockPaint = true;

      const innerEx = await createExecutor(
        {
          store: new MemoryStore(),
          mode: mode === "stateless" ? "stateless" : "worker",
          fetch: async () => {
            upstreamCalls += 1;
            return new Response(
              JSON.stringify({ data: [{ url: "https://cdn.example.com/unused.png" }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        },
        [syncImageCap],
      );

      const wfLlm = createWorkflowLlmClient("mock-wf", async () => ({ text: "sunny beach" }));
      const router = createRouter({
        capabilities: [syncImageCap],
        llm: wfLlm,
        executor: innerEx,
        dispatchMode: mode === "stateless" ? "submitNow" : "submit",
      });

      const engine = createWorkflowEngine({
        mode,
        router,
        llm: wfLlm,
        runStore: new MemoryRunStore(),
        workflows: [hookSpec],
        hooks: {
          beforeNode(ctx) {
            if (ctx.node.id === "paint" && blockPaint) {
              return { abort: { code: "QUOTA_EXCEEDED", message: "余额不足，暂停出图" } };
            }
            if (ctx.node.id === "paint" && !blockPaint) {
              return {
                skipWithOutput: {
                  assets: [{ kind: "image", url: "https://cos.example.com/cached-ext.png" }],
                },
              };
            }
          },
          onRunFinished(ctx) {
            finished.push(ctx);
          },
        },
      });

      try {
        // 1) paint 被预算拦截：draft 已完成且保留，upstream 0 次调用
        if (mode === "stateless") {
          const r1 = await engine.startRun("wf_from_lib", { slots: { topic: "海滩" } });
          assert.equal(r1.status, "started");
          assert.equal(r1.snapshot.status, "failed");
          assert.equal(r1.snapshot.error?.code, "QUOTA_EXCEEDED");
          assert.equal(r1.snapshot.nodes.draft.status, "succeeded");
          assert.equal(upstreamCalls, 0);
          assert.equal(finished.length, 1);

          // 2) 放行并用 skipWithOutput 走外部缓存短路完成
          blockPaint = false;
          const r2 = await engine.startRun("wf_from_lib", {
            slots: { topic: "海滩" },
            resumeFrom: r1.snapshot.runId,
          });
          assert.equal(r2.status, "started");
          assert.equal(r2.snapshot.status, "succeeded");
          assert.equal(r2.snapshot.nodes.draft.cached, true);
          assert.equal(r2.snapshot.outputs.img?.asset?.url, "https://cos.example.com/cached-ext.png");
          assert.equal(upstreamCalls, 0);
          assert.equal(finished.length, 2);
        } else {
          const sub1 = await engine.submit("wf_from_lib", { slots: { topic: "海滩" } });
          const view1 = await engine.waitTask(sub1.taskId, { timeoutMs: 5000 });
          assert.equal(view1?.snapshot?.status, "failed");
          assert.equal(view1?.snapshot?.error?.code, "QUOTA_EXCEEDED");
          assert.equal(view1?.snapshot?.nodes.draft.status, "succeeded");
          assert.equal(upstreamCalls, 0);
          assert.equal(finished.length, 1);

          blockPaint = false;
          const sub2 = await engine.submit("wf_from_lib", {
            slots: { topic: "海滩" },
            resumeFrom: sub1.runId,
          });
          const view2 = await engine.waitTask(sub2.taskId, { timeoutMs: 5000 });
          assert.equal(view2?.snapshot?.status, "succeeded");
          assert.equal(view2?.snapshot?.nodes.draft.cached, true);
          assert.equal(view2?.snapshot?.outputs.img?.asset?.url, "https://cos.example.com/cached-ext.png");
          assert.equal(upstreamCalls, 0);
          assert.equal(finished.length, 2);
        }
      } finally {
        engine.stop();
        innerEx.stop();
      }
    }
  });
});
