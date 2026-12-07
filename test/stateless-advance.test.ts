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
  createWorkflowEngine,
  createWorkflowLlmClient,
  MemoryRunStore,
  type AssetStore,
  type WorkflowSpec,
} from "../src/index.js";
import { SqliteWorkflowStore } from "../src/sqlite-store.js";

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const asyncImageCap: CapabilityDef = defineCapability({
  id: "image.mock-async",
  version: "1",
  input: {
    type: "object",
    required: ["prompt"],
    properties: {
      prompt: { type: "string" },
      refImage: { type: "string" },
    },
  },
  http: {
    submit: {
      method: "POST",
      url: "https://mock-upstream.example.com/jobs",
      body: { prompt: "{{input.prompt}}", refImage: "{{input.refImage?}}" },
    },
    poll: {
      method: "GET",
      url: "https://mock-upstream.example.com/jobs/{{remoteId}}",
      intervalMs: 50,
      backoff: 1,
      maxIntervalMs: 50,
    },
    cancel: {
      method: "POST",
      url: "https://mock-upstream.example.com/jobs/{{remoteId}}/cancel",
    },
  },
  completion: {
    mode: "poll",
    remoteId: "$.id",
    status: {
      path: "$.status",
      map: { running: "running", succeeded: "succeeded", failed: "failed" },
    },
    result: "$.result",
  },
});

const twoStageSpec: WorkflowSpec = {
  format: "aigc-workflow",
  version: 1,
  meta: {
    id: "wf_stateless_chain",
    name: "无状态多步生图工作流",
    summary: "LLM 扩写 → 动态生图 → Pinned 二次精修",
  },
  slots: [{ name: "topic", label: "主题", kind: "text", required: true }],
  nodes: [
    { id: "start", type: "start" },
    {
      id: "expand",
      type: "llm",
      title: "扩写提示词",
      mode: "text",
      system: "你是提示词专家",
      prompt: "把主题扩写成画面描述：{{start.slots.topic}}",
    },
    {
      id: "gen_base",
      type: "generate",
      title: "初版生图",
      outputKind: "image",
      target: "image.mock-async",
      prompt: "{{expand.text}}",
    },
    {
      id: "gen_refine",
      type: "generate",
      title: "固化精修",
      outputKind: "image",
      prompt: "fallback prompt",
      pinned: {
        address: "image.mock-async",
        inputTemplate: {
          prompt: "refine {{start.slots.topic}}",
          refImage: "{{gen_base.outputs.0}}",
        },
      },
    },
    { id: "end", type: "end" },
  ],
  edges: [
    { from: "start", to: "expand" },
    { from: "expand", to: "gen_base" },
    { from: "gen_base", to: "gen_refine" },
    { from: "gen_refine", to: "end" },
  ],
  outputs: [
    { name: "refined", kind: "image", source: "{{gen_refine.outputs.0}}" },
    { name: "prompt_text", kind: "text", source: "{{expand.text}}" },
  ],
};

function makeFakeUpstream() {
  let submitSeq = 0;
  const jobs = new Map<
    string,
    { prompt: string; refImage?: string; polls: number; doneOnPoll: number; cancelled?: boolean }
  >();
  const cancelledIds: string[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/jobs") && init?.method === "POST") {
      submitSeq += 1;
      const body = JSON.parse(String(init.body ?? "{}")) as { prompt: string; refImage?: string };
      const id = `rm_${submitSeq}`;
      jobs.set(id, { prompt: body.prompt, refImage: body.refImage, polls: 0, doneOnPoll: 2 });
      return jsonRes(200, { id });
    }
    const cancelMatch = url.match(/\/jobs\/([^/]+)\/cancel$/);
    if (cancelMatch) {
      const id = cancelMatch[1];
      cancelledIds.push(id);
      const job = jobs.get(id);
      if (job) job.cancelled = true;
      return jsonRes(200, { ok: true });
    }
    const pollMatch = url.match(/\/jobs\/([^/]+)$/);
    if (pollMatch) {
      const id = pollMatch[1];
      const job = jobs.get(id);
      if (!job) return jsonRes(404, { error: "not found" });
      job.polls += 1;
      if (job.polls < job.doneOnPoll) {
        return jsonRes(200, { status: "running" });
      }
      return jsonRes(200, {
        status: "succeeded",
        result: { data: [{ url: `https://upstream.example.com/${id}.png` }] },
      });
    }
    return jsonRes(404, { error: "unknown" });
  };

  return { fetchImpl, jobs, cancelledIds, getSubmitCount: () => submitSeq };
}

async function createPodEngine(args: {
  innerStore: MemoryStore;
  outerStore: MemoryStore;
  runStore: MemoryRunStore | SqliteWorkflowStore;
  fetchImpl: typeof fetch;
  llmCounter: { llmNode: number; router: number };
  assetStore?: AssetStore;
  llmDelayMs?: number;
}) {
  const innerExecutor = await createExecutor(
    { store: args.innerStore, mode: "stateless", fetch: args.fetchImpl },
    [asyncImageCap],
  );
  const routerLlm = createWorkflowLlmClient("mock-router-llm", async () => {
    args.llmCounter.router += 1;
    return {
      text: JSON.stringify({
        status: "ready",
        input: { prompt: "$PROMPT" },
        summary: "ok",
      }),
    };
  });
  const wfLlm = createWorkflowLlmClient("mock-wf-llm", async (input) => {
    if (args.llmDelayMs) {
      await new Promise((r) => setTimeout(r, args.llmDelayMs));
    }
    args.llmCounter.llmNode += 1;
    return { text: `expanded:${input.prompt.slice(-12)}` };
  });
  const router = createRouter({
    capabilities: [asyncImageCap],
    llm: routerLlm,
    executor: innerExecutor,
    dispatchMode: "submitNow",
  });
  return createWorkflowEngine({
    mode: "stateless",
    router,
    llm: wfLlm,
    runStore: args.runStore,
    taskStore: args.outerStore,
    ...(args.assetStore ? { assetStore: args.assetStore } : {}),
    defaultPollIntervalMs: 50,
  });
}

describe("无状态单步推进 advanceRun / sweepDueRuns / mode: stateless", () => {
  it("跨多个独立无状态 Pod 推进完整多步工作流（start → llm → 动态 generate → pinned 0-LLM generate → end）", async () => {
    const innerStore = new MemoryStore();
    const outerStore = new MemoryStore();
    const runStore = new MemoryRunStore();
    const upstream = makeFakeUpstream();
    const llmCounter = { llmNode: 0, router: 0 };
    const persistedKeys: string[] = [];
    const assetStore: AssetStore = {
      async persist(asset, ctx) {
        persistedKeys.push(`${ctx.nodeId}:${asset.url}`);
        return { ...asset, url: `https://cos.example.com/${ctx.runId}/${ctx.nodeId}.png` };
      },
    };

    // Pod 1：发起 startRun，一次完成 start + llm 并派发 gen_base，绝不阻塞等待
    const pod1 = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter, assetStore });
    const started = await pod1.startRun(twoStageSpec, {
      slots: { topic: "赛博朋克猫咪" },
      executionScope: { tenantId: "tenant_a" },
    });
    assert.equal(started.status, "started");
    assert.equal(started.snapshot.status, "running");
    assert.deepEqual(started.completedNodes, ["start", "expand"]);
    assert.deepEqual(started.dispatchedNodes, ["gen_base"]);
    assert.equal(started.snapshot.nodes.gen_base.status, "running");
    assert.equal(started.snapshot.nodes.gen_base.submitting, false);
    assert.ok(started.snapshot.nodes.gen_base.taskId);
    assert.equal(llmCounter.llmNode, 1);
    assert.equal(llmCounter.router, 1);
    assert.equal(upstream.getSubmitCount(), 1);

    const runId = started.snapshot.runId;

    // Pod 2（全新无状态实例）：首次 poll 仍 running
    const pod2 = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter, assetStore });
    const step2 = await pod2.advanceRun(runId, { force: true });
    assert.equal(step2.advanced, true);
    assert.equal(step2.snapshot?.status, "running");
    assert.deepEqual(step2.completedNodes, []);

    // Pod 3：gen_base 完成并转存 COS，同轮立即派发下游 pinned gen_refine（0 次额外 LLM 调用！）
    const pod3 = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter, assetStore });
    const step3 = await pod3.advanceRun(runId, { force: true });
    assert.equal(step3.snapshot?.status, "running");
    assert.deepEqual(step3.completedNodes, ["gen_base"]);
    assert.deepEqual(step3.dispatchedNodes, ["gen_refine"]);
    assert.equal(llmCounter.router, 1); // pinned 节点绝对 0 LLM
    assert.equal(upstream.getSubmitCount(), 2);
    // 验证 gen_refine 收到了 gen_base 转存后的 COS URL
    assert.equal(
      upstream.jobs.get("rm_2")?.refImage,
      `https://cos.example.com/${runId}/gen_base.png`,
    );

    // Pod 4：首次 poll gen_refine 仍 running，第二次 poll 后 gen_refine + end 全部完成
    const pod4 = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter, assetStore });
    await pod4.advanceRun(runId, { force: true });
    const done = await pod4.advanceRun(runId, { force: true });
    assert.equal(done.snapshot?.status, "succeeded");
    assert.deepEqual(done.completedNodes, ["gen_refine", "end"]);
    assert.equal(
      done.snapshot?.outputs.refined?.asset?.url,
      `https://cos.example.com/${runId}/gen_refine.png`,
    );
    assert.equal(persistedKeys.length, 2);

    // 终态再次 advanceRun 幂等短路
    const again = await pod4.advanceRun(runId);
    assert.equal(again.advanced, false);
    assert.equal(again.snapshot?.status, "succeeded");
  });

  it("多实例并发竞态：10 个 Pod 同时 advanceRun(runId)，租约 CAS 保证仅 1 个执行、其余安全跳过", async () => {
    const innerStore = new MemoryStore();
    const outerStore = new MemoryStore();
    const runStore = new MemoryRunStore();
    const upstream = makeFakeUpstream();
    const llmCounter = { llmNode: 0, router: 0 };

    const initPod = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter });
    const created = await initPod.startRun(twoStageSpec, {
      slots: { topic: "极光森林" },
      advanceImmediately: false,
    });
    assert.equal(created.status, "started");
    const runId = created.snapshot.runId;

    const pods = await Promise.all(
      Array.from({ length: 10 }, () =>
        createPodEngine({
          innerStore,
          outerStore,
          runStore,
          fetchImpl: upstream.fetchImpl,
          llmCounter,
          llmDelayMs: 30,
        }),
      ),
    );

    const results = await Promise.all(pods.map((p) => p.advanceRun(runId)));
    const winners = results.filter((r) => r.advanced);
    const skipped = results.filter((r) => r.skippedBecauseLeased);
    assert.equal(winners.length, 1);
    assert.equal(skipped.length, 9);
    assert.equal(llmCounter.llmNode, 1);
    assert.equal(llmCounter.router, 1);
    assert.equal(upstream.getSubmitCount(), 1);
  });

  it("防双扣硬红线：实例在写入 submitting=true 后、回写 taskId 前崩溃 → 严禁重提并立即熔断 unknown", async () => {
    const innerStore = new MemoryStore();
    const outerStore = new MemoryStore();
    const runStore = new MemoryRunStore();
    const upstream = makeFakeUpstream();
    const llmCounter = { llmNode: 0, router: 0 };

    const pod = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter });
    const created = await pod.startRun(twoStageSpec, {
      slots: { topic: "雪山日出" },
      advanceImmediately: false,
    });
    assert.equal(created.status, "started");
    const runId = created.snapshot.runId;

    // 人为模拟崩溃现场：expand 已完成，gen_base 处于 submitting=true 但尚无 taskId，且租约已过期
    const snap = (await runStore.getRun(runId))!;
    snap.nodes.start.status = "succeeded";
    snap.nodes.expand.status = "succeeded";
    snap.nodes.expand.output = { text: "snow mountain", assets: [] };
    snap.nodes.gen_base.status = "running";
    snap.nodes.gen_base.submitting = true;
    snap.nodes.gen_base.taskId = undefined;
    snap.leaseUntil = Date.now() - 5_000;
    await runStore.saveRun(snap);

    // 另一台 Pod 接管推进：绝不可调用上游或 router，必须立即熔断 unknown！
    const pod2 = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter });
    const res = await pod2.advanceRun(runId);
    assert.equal(res.snapshot?.status, "unknown");
    assert.equal(res.snapshot?.error?.code, "SUBMISSION_UNCERTAIN_CRASH");
    assert.equal(res.snapshot?.nodes.gen_base.status, "unknown");
    assert.equal(res.snapshot?.nodes.gen_base.submissionUncertain, true);
    assert.equal(upstream.getSubmitCount(), 0);
    assert.equal(llmCounter.router, 0);

    // 未显式确认前尝试 resumeFrom 同样必须被 UNKNOWN_SUBMISSION_GUARD 拦住
    const blocked = await pod2.startRun(twoStageSpec, {
      slots: { topic: "雪山日出" },
      resumeFrom: runId,
    });
    assert.equal(blocked.status, "started");
    assert.equal(blocked.snapshot.status, "unknown");
    assert.equal(blocked.snapshot.error?.code, "UNKNOWN_SUBMISSION_GUARD");
    assert.equal(upstream.getSubmitCount(), 0);
  });

  it("mode: stateless 全链路：submitNow / pollOnce / sweepDueRuns / cancelTask 跨实例无 WORKFLOW_ORPHANED", async () => {
    const innerStore = new MemoryStore();
    const outerStore = new MemoryStore();
    const runStore = new SqliteWorkflowStore(":memory:");
    const upstream = makeFakeUpstream();
    const llmCounter = { llmNode: 0, router: 0 };

    try {
      // Pod 1 通过外层 async-exec submitNow 立即提交
      const pod1 = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter });
      const submitted = await pod1.submitNow(twoStageSpec, {
        slots: { topic: "海上灯塔" },
        executionScope: { tenantId: "u_cloud" },
      });
      assert.equal(submitted.task.status, "running");
      assert.equal(submitted.snapshot?.status, "running");
      assert.ok(submitted.snapshot?.nodes.gen_base.taskId);

      // Pod 2（完全独立实例，无任何内存 activeRuns）：pollOnce 绝不误报 WORKFLOW_ORPHANED
      const pod2 = await createPodEngine({ innerStore, outerStore, runStore, fetchImpl: upstream.fetchImpl, llmCounter });
      const p1 = await pod2.pollOnce(submitted.taskId, { force: true });
      assert.equal(p1?.task.status, "running");

      // 推进至终态（通过外层 pollOnce 多次驱动 advanceRun）
      let latest = p1 as Awaited<ReturnType<typeof pod2.pollOnce>>;
      for (let i = 0; i < 6 && latest?.task.status === "running"; i++) {
        await new Promise((r) => setTimeout(r, 60));
        latest = await pod2.pollOnce(submitted.taskId, { force: true });
      }
      assert.equal(latest?.task.status, "succeeded");
      assert.equal(latest?.snapshot?.status, "succeeded");

      // 再提交一条并通过 sweepDueRuns + cancelTask 验证 Cron 扫盘与级联取消
      const submitted2 = await pod1.submitNow(twoStageSpec, {
        slots: { topic: "深海鲸鱼" },
      });
      const sweep = await pod2.sweepDueRuns({ now: Date.now() + 10_000, limit: 10 });
      assert.equal(sweep.scanned, 1);
      assert.equal(sweep.advanced, 1);

      const cancelledTask = await pod2.cancelTask(submitted2.taskId);
      assert.equal(cancelledTask?.status, "cancelled");
      const cancelledSnap = await runStore.getRun(submitted2.runId);
      assert.equal(cancelledSnap?.status, "paused");
      assert.ok(upstream.cancelledIds.length >= 1);
    } finally {
      runStore.close();
    }
  });
});
