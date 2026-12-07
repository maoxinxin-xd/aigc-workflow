import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRouter } from "@miragari/aigc-router";
import { createExecutor, defineCapability } from "@miragari/async-exec/core";
import { PgStore } from "@miragari/async-exec/pg";
import { createWorkflowEngine, createWorkflowLlmClient } from "../src/index.js";
import { PgWorkflowRunStore, PgWorkflowStore } from "../src/pg-store.js";
import type { WorkflowRunSnapshot, WorkflowSpec } from "../src/types.js";

function makeSpec(id = "wf_demo"): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: { id, name: `Workflow ${id}`, summary: "demo" },
    slots: [{ name: "topic", label: "主题", kind: "text", required: true }],
    nodes: [
      { id: "start", type: "start" },
      { id: "end", type: "end" },
    ],
    edges: [{ from: "start", to: "end" }],
    outputs: [{ name: "out", kind: "text", source: "{{start.slots.topic}}" }],
  };
}

function makeSnapshot(overrides: Partial<WorkflowRunSnapshot> = {}): WorkflowRunSnapshot {
  const now = Date.now();
  return {
    runId: `run_${Math.random().toString(36).slice(2, 8)}`,
    workflowId: "wf_demo",
    graphHash: "hash_1",
    status: "running",
    version: 1,
    resolvedSlots: {},
    nodes: {},
    outputs: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("PgWorkflowStore：契约与标识符校验（离线）", () => {
  it("拒绝非法 schema / 表名防止 SQL 注入，且导出 PgWorkflowRunStore 别名", () => {
    const dummyPool = { async query() { return { rows: [] }; } };
    assert.equal(PgWorkflowRunStore, PgWorkflowStore);
    assert.throws(() => new PgWorkflowStore({ pool: dummyPool, schema: "public; DROP TABLE x" }), /invalid schema/);
    assert.throws(() => new PgWorkflowStore({ pool: dummyPool, runsTable: "Bad-Name" }), /invalid runsTable/);
    assert.throws(() => new PgWorkflowStore({ pool: dummyPool, workflowsTable: "123abc" }), /invalid workflowsTable/);
  });
});

const PG_URL = process.env.AIGC_WORKFLOW_PG_URL;

describe("PgWorkflowStore：真实 PostgreSQL 集成测试", { skip: !PG_URL }, () => {
  it("支持幂等建表、工作流 CRUD、CAS 乐观锁并发抢占、scope JSONB 下推与 listDueRuns", async () => {
    const pgMod = await import("pg");
    const Pool = pgMod.default?.Pool ?? pgMod.Pool;
    const pool = new Pool({ connectionString: PG_URL });

    try {
      const store = await PgWorkflowStore.open({
        pool,
        workflowsTable: "test_wf_defs",
        runsTable: "test_wf_runs",
      });
      // 再次 init 幂等不报错
      await store.init();

      // 1) WorkflowLibraryStore CRUD
      const specA = makeSpec("wf_a");
      const specB = makeSpec("wf_b");
      await store.saveWorkflow(specA);
      await store.saveWorkflow(specB);
      assert.deepEqual(await store.getWorkflow("wf_a"), specA);
      assert.equal((await store.listWorkflows()).length, 2);
      await store.deleteWorkflow("wf_b");
      assert.equal(await store.getWorkflow("wf_b"), undefined);

      // 2) CAS expectedVersion === 0 首次创建防重
      const snap = makeSnapshot({
        runId: "run_cas_1",
        workflowId: "wf_a",
        executionScope: { tenantId: "t_1", channelId: "ch_a" },
        nextPollAt: 1000,
      });
      assert.equal(await store.compareAndSaveRun(snap, 0), true);
      assert.equal(snap.version, 1);
      // 重复 expectedVersion === 0 必须失败
      assert.equal(await store.compareAndSaveRun(makeSnapshot({ runId: "run_cas_1" }), 0), false);

      // 3) 并发 CAS 竞争：10 个并发更新期望 version=1，必须恰好只有 1 个成功
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => {
          const candidate = structuredClone(snap);
          candidate.leaseUntil = 5000 + i;
          candidate.updatedAt = 2000 + i;
          return store.compareAndSaveRun(candidate, 1);
        }),
      );
      assert.equal(results.filter(Boolean).length, 1);
      const afterRace = await store.getRun("run_cas_1");
      assert.equal(afterRace?.version, 2);

      // 用旧版本号更新必须失败
      assert.equal(await store.compareAndSaveRun({ ...afterRace!, updatedAt: 9999 }, 1), false);
      // 用正确版本号更新成功并递增为 3
      const v3 = { ...afterRace!, leaseUntil: undefined, nextPollAt: 1500, updatedAt: 3000 };
      assert.equal(await store.compareAndSaveRun(v3, 2), true);
      assert.equal(v3.version, 3);

      // 4) 多租户 scope JSONB 过滤
      await store.saveRun(
        makeSnapshot({
          runId: "run_t2",
          workflowId: "wf_a",
          executionScope: { tenantId: "t_2", channelId: "ch_b" },
          nextPollAt: 1200,
        }),
      );
      await store.saveRun(
        makeSnapshot({
          runId: "run_leased",
          workflowId: "wf_a",
          status: "running",
          leaseUntil: 9999,
          nextPollAt: 1000,
        }),
      );
      await store.saveRun(
        makeSnapshot({
          runId: "run_future",
          workflowId: "wf_a",
          status: "running",
          nextPollAt: 8000,
        }),
      );
      await store.saveRun(
        makeSnapshot({
          runId: "run_done",
          workflowId: "wf_a",
          status: "succeeded",
          nextPollAt: 500,
        }),
      );

      const t1Runs = await store.listRuns("wf_a", { scope: { tenantId: "t_1" } });
      assert.deepEqual(
        t1Runs.map((r) => r.runId),
        ["run_cas_1"],
      );
      const t2Runs = await store.listRuns(undefined, { scope: { tenantId: "t_2", channelId: "ch_b" } });
      assert.deepEqual(
        t2Runs.map((r) => r.runId),
        ["run_t2"],
      );

      // 5) listDueRuns：在 now=2000 时，仅返回 status=running 且未超 nextPollAt 且无活跃租约的记录，按 nextPollAt ASC 排序
      const due = await store.listDueRuns(2000, 10);
      assert.deepEqual(
        due.map((r) => r.runId),
        ["run_t2", "run_cas_1"],
      );

      // 6) 删除
      await store.deleteRun("run_cas_1");
      assert.equal(await store.getRun("run_cas_1"), undefined);
    } finally {
      await pool.end();
    }
  });

  it("真实 PostgreSQL 端到端：双无状态 CloudRun 实例共享 PgStore(exclusive:false) + PgWorkflowStore 接力完成多步工作流", async () => {
    const pgMod = await import("pg");
    const Pool = pgMod.default?.Pool ?? pgMod.Pool;
    const pool = new Pool({ connectionString: PG_URL });

    try {
      const innerTaskStore = await PgStore.open({
        pool,
        table: "test_inner_tasks",
        exclusive: false,
      });
      const outerTaskStore = await PgStore.open({
        pool,
        table: "test_outer_wf_tasks",
        exclusive: false,
      });
      const wfStore = await PgWorkflowStore.open({
        pool,
        workflowsTable: "test_e2e_wfs",
        runsTable: "test_e2e_runs",
      });

      const cap = defineCapability({
        id: "image.pg-mock",
        version: "1",
        input: { type: "object", required: ["prompt"], properties: { prompt: { type: "string" } } },
        http: {
          submit: {
            method: "POST",
            url: "https://pg-mock.example.com/gen",
            body: { prompt: "{{input.prompt}}" },
          },
          poll: {
            method: "GET",
            url: "https://pg-mock.example.com/gen/{{remoteId}}",
            intervalMs: 10,
            backoff: 1,
            maxIntervalMs: 10,
          },
        },
        completion: {
          mode: "poll",
          remoteId: "$.id",
          status: { path: "$.status", map: { running: "running", done: "succeeded" } },
          result: "$.result",
        },
      });

      let polls = 0;
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith("/gen")) {
          return new Response(JSON.stringify({ id: "pg_job_1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        polls += 1;
        return new Response(
          JSON.stringify(
            polls === 1
              ? { status: "running" }
              : { status: "done", result: { data: [{ url: "https://cdn.example.com/pg-out.png" }] } },
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const spec: WorkflowSpec = {
        format: "aigc-workflow",
        version: 1,
        meta: { id: "wf_pg_e2e", name: "PG 无状态闭环", summary: "test" },
        slots: [{ name: "prompt", label: "描述", kind: "text", required: true }],
        nodes: [
          { id: "start", type: "start" },
          {
            id: "gen",
            type: "generate",
            title: "生图",
            outputKind: "image",
            prompt: "{{start.slots.prompt}}",
            pinned: { address: "image.pg-mock", inputTemplate: { prompt: "{{start.slots.prompt}}" } },
          },
          { id: "end", type: "end" },
        ],
        edges: [
          { from: "start", to: "gen" },
          { from: "gen", to: "end" },
        ],
        outputs: [{ name: "img", kind: "image", source: "{{gen.outputs.0}}" }],
      };

      const makeEngine = async () => {
        const innerEx = await createExecutor(
          { store: innerTaskStore, mode: "stateless", fetch: fakeFetch },
          [cap],
        );
        const noopLlm = createWorkflowLlmClient("noop", async () => ({ text: "{}" }));
        const router = createRouter({
          capabilities: [cap],
          llm: noopLlm,
          executor: innerEx,
          dispatchMode: "submitNow",
        });
        return createWorkflowEngine({
          mode: "stateless",
          router,
          llm: noopLlm,
          runStore: wfStore,
          taskStore: outerTaskStore,
          defaultPollIntervalMs: 10,
        });
      };

      // Pod A 提交
      const podA = await makeEngine();
      const sub = await podA.submitNow(spec, {
        slots: { prompt: "pg stateless test" },
        executionScope: { tenantId: "tenant_pg" },
      });
      assert.equal(sub.task.status, "running", `unexpected error: ${JSON.stringify(sub.task.error)}`);
      assert.ok(sub.snapshot?.nodes.gen.taskId);

      // Pod B（独立无状态实例）接力扫盘直至完成
      const podB = await makeEngine();
      await new Promise((r) => setTimeout(r, 20));
      const p1 = await podB.pollOnce(sub.taskId, { force: true });
      assert.equal(p1?.task.status, "running", `p1 err: ${JSON.stringify(p1?.task.error)} snap: ${JSON.stringify(p1?.snapshot?.error)}`);

      await new Promise((r) => setTimeout(r, 20));
      const p2 = await podB.pollOnce(sub.taskId, { force: true });
      assert.equal(p2?.task.status, "succeeded");
      assert.equal(p2?.snapshot?.status, "succeeded");
      assert.equal(p2?.snapshot?.outputs.img?.asset?.url, "https://cdn.example.com/pg-out.png");

      await innerTaskStore.close();
      await outerTaskStore.close();
    } finally {
      await pool.end();
    }
  });
});
