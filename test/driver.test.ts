import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AigcRouter, CapabilityCatalog, RunResult } from "@miragari/aigc-router";
import {
  MemoryStore,
  analyzeCapability,
  createExecutor,
  validateMeta,
  type CapabilityDef,
} from "@miragari/async-exec/core";
import {
  MemoryRunStore,
  WORKFLOW_DRIVER_NAME,
  createExecuteWorkflowCapability,
  createWorkflowDriver,
  createWorkflowEngine,
  createWorkflowLlmClient,
  registerWorkflowCapability,
  workflowToCapability,
  type WorkflowEvent,
  type WorkflowLlmAdapter,
  type WorkflowRunSnapshot,
  type WorkflowSpec,
} from "../src/index.js";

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

function createFakeLlm(
  onComplete: (prompt: string) => Promise<string> | string,
): WorkflowLlmAdapter {
  return createWorkflowLlmClient("mock-llm", async ({ prompt }) => onComplete(prompt));
}

function createFakeRouter(
  onRun: (req: Parameters<AigcRouter["run"]>[0]) => Promise<RunResult>,
): AigcRouter {
  const fakeCatalog = {
    buildTocPrompt: () => "- [image.demo#generate] Demo image generator",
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
    run: onRun,
    replay: async (address, input) => ({
      status: "succeeded",
      address,
      input,
      taskId: `replay-${Date.now()}`,
      task: makeFakeTask("replay-1", address, {
        data: [{ url: "https://cdn.example/replayed.png" }],
      }),
      trace: {
        totalDurationMs: 1,
        vaultSummary: { promptLocked: false, assets: [] },
        compileAttempts: [],
        executionAttempts: [],
      },
    }),
  };
}

function makeSampleSpec(id = "brand.poster-maker"): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: {
      id,
      name: "品牌海报生成流",
      version: "1.2.0",
      summary: "输入主题与可选风格，先由 LLM 生成提示词，再依次生图与精修出海报",
      whenToUse: ["需要按固定品牌规范生成两步海报"],
      tags: ["Poster", "海报", "brand-kit"],
    },
    slots: [
      {
        name: "topic",
        label: "海报主题",
        kind: "text",
        required: true,
        description: "核心宣传语或主题",
      },
      {
        name: "style",
        label: "视觉风格",
        kind: "choice",
        required: false,
        default: "minimal",
        options: [
          { value: "minimal", label: "极简" },
          { value: "cyber", label: "赛博" },
        ],
      },
      {
        name: "character",
        label: "主角立绘",
        kind: "image",
        required: false,
        allowUpload: false,
        presets: [
          {
            id: "hero",
            label: "主角 A",
            asset: { kind: "image", url: "https://cdn.example/hero.png" },
          },
        ],
      },
    ],
    nodes: [
      { id: "start", type: "start" },
      {
        id: "prompt_llm",
        type: "llm",
        title: "文案构思",
        mode: "json",
        prompt: "主题：{{start.slots.topic}}，风格：{{start.slots.style}}",
        outputFields: [
          { name: "draft_prompt", description: "初稿提示词" },
          { name: "refine_prompt", description: "精修提示词" },
        ],
      },
      {
        id: "gen_draft",
        type: "generate",
        title: "生成初稿",
        outputKind: "image",
        prompt: "{{prompt_llm.fields.draft_prompt}}",
      },
      {
        id: "gen_final",
        type: "generate",
        title: "精修海报",
        outputKind: "image",
        prompt: "{{prompt_llm.fields.refine_prompt}}，参考初稿 {{gen_draft.outputs.0}}",
      },
      { id: "end", type: "end" },
    ],
    edges: [
      { from: "start", to: "prompt_llm" },
      { from: "prompt_llm", to: "gen_draft" },
      { from: "gen_draft", to: "gen_final" },
      { from: "gen_final", to: "end" },
    ],
    outputs: [
      { name: "poster", kind: "image", source: "{{gen_final.outputs.0}}", description: "最终海报" },
      { name: "draft", kind: "image", source: "{{gen_draft.outputs.0}}", description: "初稿图" },
    ],
  };
}

describe("x-workflow driver & workflowToCapability compiler", () => {
  it("compiles a WorkflowSpec into a clean dual-scenario CapabilityDef with zero meta/static warnings", async () => {
    const spec = makeSampleSpec();
    const def = workflowToCapability(spec, { poll: { intervalMs: 20, maxIntervalMs: 50 } });

    assert.equal(def.id, "wf.brand.poster-maker");
    assert.equal(def.version, "1.2.0");
    assert.deepEqual(def.tags, ["workflow", "poster", "brand-kit"]);
    assert.equal(def.policy?.idempotent, false);
    assert.equal(def.policy?.maxSubmitAttempts, 1);

    // 通过 async-exec 元 Schema 校验
    assert.deepEqual(validateMeta(def), []);

    // 通过 async-exec 静态分析（零错误、零告警）
    const llm = createFakeLlm(() => "{}");
    const engine = createWorkflowEngine({
      llm,
      router: createFakeRouter(async () => {
        throw new Error("not used");
      }),
    });
    const driver = createWorkflowDriver({ engine });
    const analysis = analyzeCapability(def, new Map([[WORKFLOW_DRIVER_NAME, driver]]));
    assert.deepEqual(analysis.errors, []);
    assert.deepEqual(analysis.report.warnings, []);

    // 注册进外层 Executor，验证 describe() 剥离运行时样板并正确隔离 #run / #resume
    const outer = await createExecutor({
      store: new MemoryStore(),
      drivers: [driver],
    });
    outer.register(def);

    const runCard = outer.describe("wf.brand.poster-maker#run");
    assert.ok(runCard);
    const runProps = Object.keys((runCard.inputSchema.properties ?? {}) as Record<string, unknown>);
    assert.deepEqual(runProps.sort(), ["character", "style", "topic"]);
    assert.deepEqual(runCard.inputSchema.required, ["topic"]);
    // 确认 execution / completion / policy 不泄露到对外名片，且富 UI 与明文 spec 经 extensions 透传
    assert.equal("execution" in runCard, false);
    assert.equal("completion" in runCard, false);
    assert.ok(runCard.extensions["x-workflow-ui"]);
    assert.ok(runCard.extensions["x-workflow-spec"]);
    assert.ok(runCard.extensions["x-workflow-meta"]);

    const resumeCard = outer.describe("wf.brand.poster-maker#resume");
    assert.ok(resumeCard);
    const resumeProps = Object.keys(
      (resumeCard.inputSchema.properties ?? {}) as Record<string, unknown>,
    );
    assert.ok(resumeProps.includes("resumeFrom"));
    assert.ok(resumeProps.includes("onlyNodeId"));
    assert.ok(resumeProps.includes("acknowledgeUnknownNodeIds"));
    const resumeReq = (resumeCard.inputSchema.required ?? []) as string[];
    assert.deepEqual([...resumeReq].sort(), ["resumeFrom", "topic"]);

    outer.stop();
  });

  it("rejects resume-only control fields when calling #run scenario", async () => {
    const spec = makeSampleSpec();
    const llm = createFakeLlm(() => "{}");
    const engine = createWorkflowEngine({
      llm,
      router: createFakeRouter(async () => {
        throw new Error("should not execute");
      }),
    });
    const outer = await createExecutor({
      store: new MemoryStore(),
      drivers: [createWorkflowDriver({ engine })],
    });
    registerWorkflowCapability(outer, engine, spec, { poll: { intervalMs: 15, maxIntervalMs: 30 } });

    // #run 场景严格禁止传入 resumeFrom，Ajv 校验阶段即直接拦截
    const { taskId } = await outer.submit("wf.brand.poster-maker#run", {
      topic: "春季上新",
      resumeFrom: "old-run-id",
    });
    const bad = await outer.get(taskId);
    assert.equal(bad?.status, "failed");
    assert.equal(bad?.error?.code, "VALIDATION");
    outer.stop();
  });

  it("runs #run end-to-end and supports #resume incremental cache + onlyNodeId", async () => {
    const spec = makeSampleSpec();
    const llmCalls: string[] = [];
    const routerCalls: string[] = [];
    const seenEvents: Array<{ runId: string; type: WorkflowEvent["type"] }> = [];

    const llm = createFakeLlm((prompt) => {
      llmCalls.push(prompt);
      return JSON.stringify({
        draft_prompt: `draft for ${prompt}`,
        refine_prompt: `refine for ${prompt}`,
      });
    });
    const router = createFakeRouter(async (req) => {
      const prompt = req.prompt ?? "";
      routerCalls.push(prompt);
      const isFinal = prompt.includes("refine");
      const url = isFinal ? "https://cdn.example/final.png" : "https://cdn.example/draft.png";
      return {
        status: "succeeded",
        address: "image.demo#generate",
        input: { prompt },
        taskId: `inner-task-${routerCalls.length}`,
        task: makeFakeTask(`inner-task-${routerCalls.length}`, "image.demo#generate", {
          data: [{ url }],
        }),
        trace: {
          totalDurationMs: 5,
          vaultSummary: { promptLocked: false, assets: [] },
          compileAttempts: [],
          executionAttempts: [],
        },
      };
    });

    const engine = createWorkflowEngine({ llm, router });
    const outer = await createExecutor({
      store: new MemoryStore(),
      drivers: [
        createWorkflowDriver({
          engine,
          onEvent: (runId, ev) => {
            seenEvents.push({ runId, type: ev.type });
          },
        }),
      ],
    });
    registerWorkflowCapability(outer, engine, spec, {
      poll: { intervalMs: 15, backoff: 1, maxIntervalMs: 30 },
    });

    // 1. 首次通过 #run 提交 -> 立即拿到 taskId -> 异步等待完成
    const submitted = await outer.submit("wf.brand.poster-maker#run", {
      topic: "夏日清凉节",
      character: "preset:hero",
    });
    assert.ok(submitted.taskId);

    const finished = await outer.wait(submitted.taskId, { timeoutMs: 5000 });
    assert.equal(finished?.status, "succeeded");
    assert.equal(finished?.progress, 1);
    assert.ok(finished?.remoteId?.startsWith("wf_"));

    const result = finished?.result as {
      runId: string;
      workflowId: string;
      outputs: Record<string, { asset?: { url: string } }>;
    };
    assert.equal(result.runId, finished?.remoteId);
    assert.equal(result.workflowId, "brand.poster-maker");
    assert.equal(result.outputs.poster?.asset?.url, "https://cdn.example/final.png");
    assert.equal(llmCalls.length, 1);
    assert.equal(routerCalls.length, 2);

    // 旁路事件流与 WorkflowRunStore 快照均可按 remoteId 查询
    assert.ok(seenEvents.some((e) => e.runId === finished?.remoteId && e.type === "run_done"));
    const snap1 = await engine.getRun(finished!.remoteId!);
    assert.equal(snap1?.status, "succeeded");

    // 2. 通过 #resume 以相同参数续跑 -> 全部节点命中签名缓存（0 新增 LLM / 生图调用）
    const resumed = await outer.submit("wf.brand.poster-maker#resume", {
      topic: "夏日清凉节",
      character: "preset:hero",
      resumeFrom: finished!.remoteId!,
    });
    const resumedDone = await outer.wait(resumed.taskId, { timeoutMs: 5000 });
    assert.equal(resumedDone?.status, "succeeded");
    assert.equal(llmCalls.length, 1);
    assert.equal(routerCalls.length, 2);
    const snap2 = await engine.getRun(resumedDone!.remoteId!);
    assert.equal(snap2?.nodes.gen_final?.cached, true);

    // 3. 通过 #resume 传入 onlyNodeId（改了 topic，但只跑到 gen_draft，不跑 gen_final）
    const partial = await outer.submit("wf.brand.poster-maker#resume", {
      topic: "秋日限定版",
      character: "preset:hero",
      resumeFrom: finished!.remoteId!,
      onlyNodeId: "gen_draft",
    });
    const partialDone = await outer.wait(partial.taskId, { timeoutMs: 5000 });
    assert.equal(partialDone?.status, "succeeded");
    assert.equal(llmCalls.length, 2);
    assert.equal(routerCalls.length, 3); // 只多跑了 gen_draft，没有跑 gen_final
    const snap3 = await engine.getRun(partialDone!.remoteId!);
    assert.equal(snap3?.nodes.gen_draft?.status, "succeeded");
    assert.equal(snap3?.nodes.gen_final?.status, "skipped");

    outer.stop();
  });

  it("surfaces unknown guard with nextAction='ask_user' and unlocks only after acknowledgeUnknownNodeIds", async () => {
    const spec = makeSampleSpec("brand.unknown-test");
    let genDraftAttempts = 0;

    const llm = createFakeLlm(() =>
      JSON.stringify({ draft_prompt: "draft prompt", refine_prompt: "refine prompt" }),
    );
    const router = createFakeRouter(async (req) => {
      const prompt = req.prompt ?? "";
      if (prompt.includes("draft")) {
        genDraftAttempts++;
        if (genDraftAttempts === 1) {
          return {
            status: "unknown",
            address: "image.demo#generate",
            input: { prompt },
            taskId: "inner-uncertain-99",
            message: "Upstream timeout after submit; billing outcome unknown",
            trace: {
              totalDurationMs: 10,
              vaultSummary: { promptLocked: false, assets: [] },
              compileAttempts: [],
              executionAttempts: [],
            },
          };
        }
      }
      return {
        status: "succeeded",
        address: "image.demo#generate",
        input: { prompt },
        taskId: `inner-ok-${genDraftAttempts}`,
        task: makeFakeTask("inner-ok", "image.demo#generate", {
          data: [{ url: "https://cdn.example/ok.png" }],
        }),
        trace: {
          totalDurationMs: 5,
          vaultSummary: { promptLocked: false, assets: [] },
          compileAttempts: [],
          executionAttempts: [],
        },
      };
    });

    const engine = createWorkflowEngine({ llm, router });
    const outer = await createExecutor({
      store: new MemoryStore(),
      drivers: [createWorkflowDriver({ engine })],
    });
    registerWorkflowCapability(outer, engine, spec, {
      poll: { intervalMs: 15, backoff: 1, maxIntervalMs: 30 },
    });

    // 1. 首次运行撞上 gen_draft unknown -> 外层原生透传 status="unknown" 且标注 ask_user 不可自动重试
    const t1 = await outer.submit("wf.brand.unknown-test#run", { topic: "防双扣测试" });
    const r1 = await outer.wait(t1.taskId, { timeoutMs: 5000 });
    assert.equal(r1?.status, "unknown");
    assert.equal(r1?.error?.code, "OUTCOME_UNKNOWN");
    assert.equal(r1?.error?.rule, "workflow-unknown-guard");
    assert.equal(r1?.error?.nextAction, "ask_user");
    assert.equal(r1?.error?.retryable, false);
    assert.equal(genDraftAttempts, 1);

    // 2. 未传 acknowledgeUnknownNodeIds 直接 #resume -> 依然被防双扣拦截为 unknown，绝不二次调 router
    const t2 = await outer.submit("wf.brand.unknown-test#resume", {
      topic: "防双扣测试",
      resumeFrom: r1!.remoteId!,
    });
    const r2 = await outer.wait(t2.taskId, { timeoutMs: 5000 });
    assert.equal(r2?.status, "unknown");
    assert.equal(r2?.error?.code, "OUTCOME_UNKNOWN");
    assert.equal(r2?.error?.rule, "workflow-unknown-guard");
    assert.equal(r2?.error?.nextAction, "ask_user");
    assert.equal(genDraftAttempts, 1);

    // 3. 人工确认后传 acknowledgeUnknownNodeIds: ["gen_draft"] -> 放行并成功完成
    const t3 = await outer.submit("wf.brand.unknown-test#resume", {
      topic: "防双扣测试",
      resumeFrom: r1!.remoteId!,
      acknowledgeUnknownNodeIds: ["gen_draft"],
    });
    const r3 = await outer.wait(t3.taskId, { timeoutMs: 5000 });
    assert.equal(r3?.status, "succeeded");
    assert.equal(genDraftAttempts, 2);

    outer.stop();
  });

  it("cancels an in-flight workflow cleanly via outerExecutor.cancel(taskId)", async () => {
    const spec = makeSampleSpec("brand.cancel-test");
    let sawAbort = false;
    let releaseStarted!: () => void;
    const nodeStarted = new Promise<void>((r) => {
      releaseStarted = r;
    });

    const llm = createFakeLlm(() =>
      JSON.stringify({ draft_prompt: "slow draft", refine_prompt: "refine" }),
    );
    const router = createFakeRouter(async (req) => {
      releaseStarted();
      return await new Promise<RunResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            status: "succeeded",
            address: "image.demo#generate",
            input: {},
            taskId: "slow-1",
            task: makeFakeTask("slow-1", "image.demo#generate", {
              data: [{ url: "https://cdn.example/never.png" }],
            }),
            trace: {
              totalDurationMs: 1000,
              vaultSummary: { promptLocked: false, assets: [] },
              compileAttempts: [],
              executionAttempts: [],
            },
          });
        }, 5000);
        req.signal?.addEventListener("abort", () => {
          sawAbort = true;
          clearTimeout(timer);
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });

    const engine = createWorkflowEngine({ llm, router });
    const outer = await createExecutor({
      store: new MemoryStore(),
      drivers: [createWorkflowDriver({ engine })],
    });
    registerWorkflowCapability(outer, engine, spec, {
      poll: { intervalMs: 25, backoff: 1, maxIntervalMs: 50 },
    });

    const submitted = await outer.submit("wf.brand.cancel-test#run", { topic: "取消测试" });
    await nodeStarted;

    const cancelled = await outer.cancel(submitted.taskId);
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(cancelled?.remoteCancelled, true);
    assert.equal(sawAbort, true);

    outer.stop();
  });

  it("detects orphaned running snapshot after process restart and escalates to unknown guard", async () => {
    const spec = makeSampleSpec("brand.orphan-test");
    const sharedRunStore = new MemoryRunStore();
    const orphanRunId = "wf_orphan-task-1";

    // 模拟崩溃前遗留在持久化存储中的 running 快照
    const orphanSnap: WorkflowRunSnapshot = {
      runId: orphanRunId,
      workflowId: spec.meta.id,
      graphHash: "deadbeef",
      status: "running",
      resolvedSlots: {},
      nodes: {
        gen_draft: {
          nodeId: "gen_draft",
          type: "generate",
          signature: "sig-1",
          status: "running",
          taskId: "inner-task-in-flight",
        },
      },
      outputs: {},
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 5_000,
    };
    await sharedRunStore.saveRun(orphanSnap);

    const llm = createFakeLlm(() => "{}");
    const engine = createWorkflowEngine({
      llm,
      router: createFakeRouter(async () => {
        throw new Error("not used");
      }),
      runStore: sharedRunStore,
    });
    const driver = createWorkflowDriver({ engine });

    const def = workflowToCapability(spec, { poll: { intervalMs: 15, maxIntervalMs: 30 } });
    const pollRes = await driver.poll!(def.execution as Record<string, unknown>, {
      taskId: "orphan-task-1",
      capabilityId: def.id,
      policy: {
        submitTimeoutMs: 60_000,
        pollTimeoutMs: 30_000,
        cancelTimeoutMs: 15_000,
        deadlineMs: 600_000,
        idempotent: false,
        rejectOn5xx: false,
        maxSubmitAttempts: 1,
        retryBaseMs: 500,
        retryMaxMs: 10_000,
        maxPollFailures: 10,
      },
      template: {
        vars: { remoteId: orphanRunId },
        secret: async () => "",
      },
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      now: Date.now,
      redact: (t) => t,
    });

    assert.equal(pollRes.kind, "reply");
    if (pollRes.kind === "reply") {
      const json = pollRes.reply.json as { status: string; error?: { code: string } };
      assert.equal(json.status, "unknown");
      assert.equal(json.error?.code, "WORKFLOW_ORPHANED");
    }
  });

  it("supports dynamic WorkflowSpec execution via createExecuteWorkflowCapability (wf.execute#run & #resume)", async () => {
    const spec = makeSampleSpec("dynamic.ad-hoc");
    const llm = createFakeLlm(() =>
      JSON.stringify({ draft_prompt: "dyn draft", refine_prompt: "dyn refine" }),
    );
    const router = createFakeRouter(async (req) => ({
      status: "succeeded",
      address: "image.demo#generate",
      input: { prompt: req.prompt ?? "" },
      taskId: "dyn-1",
      task: makeFakeTask("dyn-1", "image.demo#generate", {
        data: [{ url: "https://cdn.example/dyn.png" }],
      }),
      trace: {
        totalDurationMs: 2,
        vaultSummary: { promptLocked: false, assets: [] },
        compileAttempts: [],
        executionAttempts: [],
      },
    }));

    const engine = createWorkflowEngine({ llm, router });
    const driver = createWorkflowDriver({ engine });
    const execDef = createExecuteWorkflowCapability({
      poll: { intervalMs: 15, backoff: 1, maxIntervalMs: 30 },
    });

    assert.deepEqual(validateMeta(execDef), []);
    const analysis = analyzeCapability(execDef, new Map([[WORKFLOW_DRIVER_NAME, driver]]));
    assert.deepEqual(analysis.errors, []);
    assert.deepEqual(analysis.report.warnings, []);

    const outer = await createExecutor({
      store: new MemoryStore(),
      drivers: [driver],
    });
    outer.register(execDef);

    const t1 = await outer.submit("wf.execute#run", {
      spec,
      slots: { topic: "动态规划流" },
    });
    const r1 = await outer.wait(t1.taskId, { timeoutMs: 5000 });
    assert.equal(r1?.status, "succeeded");

    const t2 = await outer.submit("wf.execute#resume", {
      spec,
      slots: { topic: "动态规划流" },
      resumeFrom: r1!.remoteId!,
    });
    const r2 = await outer.wait(t2.taskId, { timeoutMs: 5000 });
    assert.equal(r2?.status, "succeeded");
    const snap2 = await engine.getRun(r2!.remoteId!);
    assert.equal(snap2?.nodes.gen_final?.cached, true);

    outer.stop();
  });

  it("validates driver execution definitions and guards reserved resume slot names", () => {
    const llm = createFakeLlm(() => "{}");
    const engine = createWorkflowEngine({
      llm,
      router: createFakeRouter(async () => {
        throw new Error("not used");
      }),
    });
    const driver = createWorkflowDriver({ engine });

    // 非法 execution 校验：sync 模式、同时填 workflowId 和 spec、未知键
    const issues = driver.validate(
      {
        driver: WORKFLOW_DRIVER_NAME,
        submit: { workflowId: "a", spec: {}, badKey: 1 },
        poll: { runId: "{{remoteId}}", intervalMs: -1 },
        extra: true,
      },
      { label: "execution", mode: "sync" },
    );
    assert.ok(issues.some((m) => m.includes('only supports completion.mode "poll"')));
    assert.ok(issues.some((m) => m.includes('exactly one of "workflowId" or "spec"')));
    assert.ok(issues.some((m) => m.includes('unknown key "extra"')));
    assert.ok(issues.some((m) => m.includes('unknown key "badKey"')));
    assert.ok(issues.some((m) => m.includes("intervalMs must be a positive number")));

    // 槽位名与 #resume 保留字冲突时提前抛错
    const badSpec = makeSampleSpec("brand.collision");
    badSpec.slots.push({ name: "resumeFrom", kind: "text", required: false });
    assert.throws(() => workflowToCapability(badSpec), /保留字段冲突/);

    // 禁用 #resume 场景时允许该槽位名且无 scenarios
    const noResumeDef: CapabilityDef = workflowToCapability(badSpec, {
      includeResumeScenario: false,
    });
    assert.equal(noResumeDef.scenarios, undefined);
    assert.deepEqual(validateMeta(noResumeDef), []);
  });

  it("exposes unified async-exec control plane directly on createWorkflowEngine (submit/subscribe/cancel/listTasks)", async () => {
    const spec = makeSampleSpec("brand.unified-engine");
    const llm = createFakeLlm(() =>
      JSON.stringify({ draft_prompt: "初稿", refine_prompt: "精修" }),
    );
    let slowMode = false;
    const router = createFakeRouter(async (req) => {
      if (slowMode) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 2000);
          req.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const e = new Error("Aborted");
            e.name = "AbortError";
            reject(e);
          });
        });
      }
      return {
        status: "succeeded",
        address: "image.demo#generate",
        input: { prompt: req.prompt },
        taskId: `inner-${Date.now()}`,
        task: makeFakeTask("inner-u", "image.demo#generate", {
          data: [{ url: "https://cdn.example/unified.png" }],
        }),
        trace: {
          totalDurationMs: 1,
          vaultSummary: { promptLocked: false, assets: [] },
          compileAttempts: [],
          executionAttempts: [],
        },
      };
    });

    const engine = createWorkflowEngine({
      llm,
      router,
      poll: { intervalMs: 15, backoff: 1, maxIntervalMs: 30 },
    });

    // registerWorkflow 同步到 catalog 与内置外层 executor
    const def = engine.registerWorkflow(spec);
    assert.equal(def.id, "wf.brand.unified-engine");
    assert.ok(engine.executor.describe("wf.brand.unified-engine#run"));
    assert.ok(engine.executor.describe("wf.brand.unified-engine#resume"));
    assert.ok(engine.executor.describe("wf.execute#run"));

    // 1. 经内置 async-exec 提交并等待完成，事后 subscribe 仍可回放完整事件流
    const sub1 = await engine.submit("brand.unified-engine", {
      slots: { topic: "统一收口测试" },
    });
    assert.equal(sub1.address, "wf.brand.unified-engine#run");
    const view1 = await engine.waitTask(sub1.taskId, { timeoutMs: 5000 });
    assert.equal(view1?.task.status, "succeeded");
    assert.equal(view1?.snapshot?.outputs.poster?.asset?.url, "https://cdn.example/unified.png");

    const replayedTypes: string[] = [];
    const unsub = engine.subscribe(sub1.taskId, (ev) => replayedTypes.push(ev.type), { replay: true });
    unsub();
    assert.ok(replayedTypes.includes("slots_resolved"));
    assert.ok(replayedTypes.includes("run_start"));
    assert.ok(replayedTypes.includes("run_done"));

    // 2. 在途取消：cancelTask 返回时快照已落盘为 paused
    slowMode = true;
    const sub2 = await engine.submit(spec, { slots: { topic: "取消测试" } });
    assert.equal(sub2.address, "wf.execute#run");
    await new Promise((r) => setTimeout(r, 40));
    const cancelled = await engine.cancelTask(sub2.taskId);
    assert.equal(cancelled?.status, "cancelled");
    const view2 = await engine.getTask(sub2.taskId);
    assert.equal(view2?.snapshot?.status, "paused");

    // 3. listTasks 返回外层 async-exec 任务历史
    const listed = await engine.listTasks();
    assert.equal(listed.items.length, 2);

    engine.stop();
  });
});
