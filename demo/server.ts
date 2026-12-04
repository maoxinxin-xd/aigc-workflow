import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { createExecutor, isTerminal, MemoryStore, type Task } from "@miragari/async-exec";
import { seedream55 } from "@miragari/aigc-capabilities";
import { createRouter } from "@miragari/aigc-router";
import {
  createWorkflowEngine,
  geminiVisionLlm,
  openaiVisionLlm,
  pinNodeFromSnapshot,
  validateWorkflowSpec,
  workflowToTool,
  workflowToUiSchema,
  type AigcWorkflowEngine,
  type WorkflowEvent,
  type WorkflowLlmAdapter,
  type WorkflowRunSnapshot,
  type WorkflowSpec,
} from "../src/index.js";
import { SqliteWorkflowStore } from "../src/sqlite-store.js";
import { loadConsulDemoConfig } from "./consul.js";
import { buildBuiltinWorkflows, DYNAMIC_EXAMPLES } from "./presets.js";

const PORT = Number(process.env.PORT || 4320);
const HOST = process.env.HOST || "127.0.0.1";
const HTML_PATH = fileURLToPath(new URL("./index.html", import.meta.url));

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function initSse(res: ServerResponse): (event: string, data: unknown) => void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  return (event: string, data: unknown) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 25 * 1024 * 1024;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("请求体超过 25MB 限制");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

/** 压缩超长 Data URL 仅用于 trace/JSON 面板显示，绝不破坏真实产出图片字段 */
function compactForTrace(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.length > 140) {
      return `${value.slice(0, 48)}…<DataURL ${Math.round(value.length / 1024)}KB>…${value.slice(-14)}`;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(compactForTrace);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = compactForTrace(v);
    return out;
  }
  return value;
}

function compactSnapshot(snapshot?: WorkflowRunSnapshot): WorkflowRunSnapshot | undefined {
  if (!snapshot) return undefined;
  const nodes: WorkflowRunSnapshot["nodes"] = {};
  for (const [id, st] of Object.entries(snapshot.nodes)) {
    nodes[id] = {
      ...st,
      ...(st.compiledInput ? { compiledInput: compactForTrace(st.compiledInput) as Record<string, unknown> } : {}),
      ...(st.routerTrace ? { routerTrace: compactForTrace(st.routerTrace) as WorkflowRunSnapshot["nodes"][string]["routerTrace"] } : {}),
    };
  }
  return { ...snapshot, nodes };
}

function formatSseWorkflowEvent(event: WorkflowEvent): { name: string; payload: unknown } {
  if (event.type === "router_event") {
    return {
      name: "router_event",
      payload: {
        nodeId: event.nodeId,
        event: compactForTrace(event.event),
      },
    };
  }
  if (event.type === "node_done" || event.type === "node_failed" || event.type === "node_unknown") {
    const st = {
      ...event.state,
      compiledInput: compactForTrace(event.state.compiledInput),
      routerTrace: compactForTrace(event.state.routerTrace),
    };
    return {
      name: event.type,
      payload: { nodeId: event.nodeId, state: st },
    };
  }
  if (event.type === "run_done") {
    return {
      name: "run_done",
      payload: {
        runId: event.snapshot.runId,
        status: event.snapshot.status,
        error: event.snapshot.error,
      },
    };
  }
  return { name: event.type, payload: event };
}

async function main() {
  console.log("[aigc-workflow demo] 正在拉取运行期配置（纯内存）...");
  const cfg = await loadConsulDemoConfig();

  const llmMap = new Map<string, { id: string; label: string; adapter: WorkflowLlmAdapter }>();
  if (cfg.qwen) {
    llmMap.set("qwen", {
      id: "qwen",
      label: `Qwen (${cfg.qwen.model} · DashScope)`,
      adapter: openaiVisionLlm({
        baseURL: cfg.qwen.baseUrl,
        apiKey: cfg.qwen.apiKey,
        model: cfg.qwen.model,
        extraBody: { enable_thinking: false },
      }),
    });
  }
  if (cfg.gemini) {
    llmMap.set("gemini", {
      id: "gemini",
      label: `Gemini (${cfg.gemini.model})`,
      adapter: geminiVisionLlm({
        baseURL: cfg.gemini.baseUrl,
        apiKey: cfg.gemini.apiKey,
        model: cfg.gemini.model,
      }),
    });
  }

  const defaultLlmEntry = llmMap.get("qwen") ?? [...llmMap.values()][0];
  if (!defaultLlmEntry) {
    throw new Error("未能初始化任何可用的 LLM（需要 qwen 或 gemini 配置）");
  }

  // 内层 Executor：仅负责原子 AIGC 能力（与工作流外层 async-exec Executor 严格隔离，避免嵌套并发槽死锁）
  const innerExecutor = await createExecutor(
    {
      store: new MemoryStore(),
      secrets: (name) => (name === "ARK_API_KEY" ? cfg.arkApiKey : undefined),
      config: { BASE_URL: cfg.arkBaseUrl },
    },
    [seedream55],
  );

  const store = new SqliteWorkflowStore(process.env.WORKFLOW_DB_PATH || ":memory:");
  const builtins = buildBuiltinWorkflows();
  for (const wf of builtins) {
    store.saveWorkflow(wf);
  }

  // 每个 LLM 对应一个常驻 WorkflowEngine（各自内置独立的外层 async-exec Executor + x-workflow Driver）
  const engines = new Map<string, AigcWorkflowEngine>();
  for (const [id, entry] of llmMap.entries()) {
    const router = createRouter({
      executor: innerExecutor,
      capabilities: [seedream55],
      llm: entry.adapter,
      policy: {
        maxRepairAttempts: 2,
        maxFallbacks: 0,
        lockPromptByDefault: true,
      },
    });
    const engine = createWorkflowEngine({
      router,
      llm: entry.adapter,
      runStore: store,
      workflows: store.listWorkflows(),
      maxConcurrency: 4,
      outerMaxConcurrency: 16,
      poll: { intervalMs: 150, backoff: 1.2, maxIntervalMs: 1200 },
    });
    await engine.start();
    engines.set(id, engine);
  }

  const defaultEngine = engines.get(defaultLlmEntry.id)!;
  const getEngine = (llmId?: string): AigcWorkflowEngine =>
    (llmId && engines.get(llmId)) || defaultEngine;

  // taskId -> 所属引擎，便于 GET /api/tasks/:id、stream、cancel、resume 快速定位
  const taskOwners = new Map<string, AigcWorkflowEngine>();

  const findTaskOwner = async (
    taskId: string,
  ): Promise<{ engine: AigcWorkflowEngine; task: Task } | undefined> => {
    const known = taskOwners.get(taskId);
    if (known) {
      const task = await known.executor.get(taskId);
      if (task) return { engine: known, task };
    }
    for (const eng of engines.values()) {
      const task = await eng.executor.get(taskId);
      if (task) {
        taskOwners.set(taskId, eng);
        return { engine: eng, task };
      }
    }
    return undefined;
  };

  const syncWorkflowToAllEngines = (spec: WorkflowSpec): void => {
    for (const eng of engines.values()) {
      eng.registerWorkflow(spec);
    }
  };

  const serializeWorkflowEntry = (spec: WorkflowSpec) => ({
    id: spec.meta.id,
    spec,
    uiSchema: workflowToUiSchema(spec),
    tool: workflowToTool(spec),
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

      // GET / 实时读取磁盘上的 demo/index.html，改完前端刷新即生效
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = readFileSync(HTML_PATH, "utf8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/meta") {
        const allWorkflows = store.listWorkflows();
        sendJson(res, 200, {
          ok: true,
          consulLoaded: cfg.consulLoaded,
          hasArkKey: Boolean(cfg.arkApiKey),
          defaultLlm: defaultLlmEntry.id,
          llms: [...llmMap.values()].map(({ id, label }) => ({ id, label })),
          capabilities: [
            {
              id: seedream55.id,
              name: seedream55.description ?? seedream55.id,
              scenarios: Object.keys(seedream55.scenarios ?? {}),
            },
          ],
          workflowCapabilities: defaultEngine.executor.listCapabilities().map((card) => ({
            address: card.address,
            summary: card.description,
          })),
          workflows: allWorkflows.map(serializeWorkflowEntry),
          catalogPrompt: defaultEngine.catalog.buildCatalogPrompt(),
          dynamicExamples: DYNAMIC_EXAMPLES,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/workflows") {
        sendJson(res, 200, {
          ok: true,
          workflows: store.listWorkflows().map(serializeWorkflowEntry),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workflows/inspect") {
        const body = await readJsonBody(req);
        const check = validateWorkflowSpec(body.spec);
        if (!check.valid) {
          sendJson(res, 200, { ok: false, valid: false, issues: check.issues });
          return;
        }
        const spec = body.spec as WorkflowSpec;
        sendJson(res, 200, {
          ok: true,
          valid: true,
          issues: [],
          uiSchema: workflowToUiSchema(spec),
          tool: workflowToTool(spec),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workflows/save") {
        const body = await readJsonBody(req);
        const spec = body.spec as WorkflowSpec;
        const check = validateWorkflowSpec(spec);
        if (!check.valid) {
          sendJson(res, 400, { ok: false, message: "工作流静态校验未通过", issues: check.issues });
          return;
        }
        store.saveWorkflow(spec);
        syncWorkflowToAllEngines(spec);
        sendJson(res, 200, { ok: true, workflow: serializeWorkflowEntry(spec) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workflows/pin") {
        const body = await readJsonBody(req);
        const run = store.getRun(String(body.runId ?? ""));
        if (!run) {
          sendJson(res, 404, { ok: false, message: `未找到运行记录 runId=${body.runId}` });
          return;
        }
        const spec = (body.spec as WorkflowSpec) ?? store.getWorkflow(run.workflowId);
        if (!spec) {
          sendJson(res, 404, { ok: false, message: "未提供 spec 且库中未找到对应工作流" });
          return;
        }
        const pinnedSpec = pinNodeFromSnapshot(spec, run, String(body.nodeId ?? ""));
        if (body.saveToLibrary) {
          store.saveWorkflow(pinnedSpec);
          syncWorkflowToAllEngines(pinnedSpec);
        }
        sendJson(res, 200, { ok: true, spec: pinnedSpec, workflow: serializeWorkflowEntry(pinnedSpec) });
        return;
      }

      // 闭环 A：动态规划 / 对话改流（SSE）
      if (req.method === "POST" && url.pathname === "/api/plan/stream") {
        const body = await readJsonBody(req);
        const send = initSse(res);
        const abort = new AbortController();
        req.on("close", () => abort.abort());

        try {
          const engine = getEngine(body.llmId);
          const result = await engine.plan({
            intent: String(body.intent ?? "").trim(),
            ...(Array.isArray(body.assets) && body.assets.length ? { assets: body.assets } : {}),
            ...(body.existingSpec ? { existingSpec: body.existingSpec as WorkflowSpec } : {}),
            ...(typeof body.plannerHints === "string" && body.plannerHints.trim()
              ? { plannerHints: body.plannerHints.trim() }
              : {}),
            signal: abort.signal,
            onEvent: (event) => send(event.type, event),
          });

          if (result.status === "ready") {
            send("final", {
              ok: true,
              status: "ready",
              summary: result.summary,
              spec: result.spec,
              initialSlots: result.initialSlots,
              attempts: result.attempts,
              uiSchema: workflowToUiSchema(result.spec),
              tool: workflowToTool(result.spec),
            });
          } else {
            send("final", {
              ok: false,
              status: "failed",
              message: result.message,
              issues: result.issues,
              attempts: result.attempts,
            });
          }
        } catch (err) {
          send("final", { ok: false, status: "failed", message: err instanceof Error ? err.message : String(err) });
        } finally {
          res.end();
        }
        return;
      }

      // 闭环 B：AI 自动填槽预演（SSE）
      if (req.method === "POST" && url.pathname === "/api/fill/stream") {
        const body = await readJsonBody(req);
        const send = initSse(res);
        const abort = new AbortController();
        req.on("close", () => abort.abort());

        try {
          const engine = getEngine(body.llmId);
          const target = (body.spec as WorkflowSpec) ?? String(body.workflowId ?? "");
          const result = await engine.fillSlots(target, {
            intent: String(body.intent ?? "").trim(),
            ...(Array.isArray(body.assets) && body.assets.length ? { assets: body.assets } : {}),
            ...(body.existingSlots ? { existingSlots: body.existingSlots } : {}),
            signal: abort.signal,
            onEvent: (event) => send(event.type, event),
          });
          send("final", { ok: result.status !== "failed", ...result });
        } catch (err) {
          send("final", { ok: false, status: "failed", message: err instanceof Error ? err.message : String(err) });
        } finally {
          res.end();
        }
        return;
      }

      // ───────── 统一 async-exec 任务控制面 API ─────────

      // 提交工作流任务（立即返回 taskId / runId / address；自然语言 intent 先填槽，缺参直接返回 need_input）
      if (req.method === "POST" && url.pathname === "/api/tasks") {
        const body = await readJsonBody(req);
        const engine = getEngine(body.llmId);
        const target = (body.spec as WorkflowSpec) ?? String(body.workflowId ?? "");
        const resumeFrom =
          typeof body.resumeFrom === "string" && body.resumeFrom.trim()
            ? body.resumeFrom.trim()
            : typeof body.resumeFromRunId === "string" && body.resumeFromRunId.trim()
              ? body.resumeFromRunId.trim()
              : undefined;
        const onlyNodeId =
          typeof body.onlyNodeId === "string" && body.onlyNodeId.trim()
            ? body.onlyNodeId.trim()
            : undefined;
        const acknowledgeUnknownNodeIds = Array.isArray(body.acknowledgeUnknownNodeIds)
          ? body.acknowledgeUnknownNodeIds.filter((x: unknown): x is string => typeof x === "string")
          : undefined;
        const maxConcurrency =
          typeof body.maxConcurrency === "number" && Number.isFinite(body.maxConcurrency)
            ? body.maxConcurrency
            : undefined;

        if (typeof body.intent === "string" && body.intent.trim()) {
          const abort = new AbortController();
          req.on("close", () => {
            if (!res.writableEnded) abort.abort();
          });
          const resIntent = await engine.submitByIntent(target, {
            intent: body.intent.trim(),
            ...(Array.isArray(body.assets) && body.assets.length ? { assets: body.assets } : {}),
            ...(body.existingSlots ? { existingSlots: body.existingSlots } : {}),
            ...(resumeFrom ? { resumeFrom } : {}),
            ...(onlyNodeId ? { onlyNodeId } : {}),
            ...(acknowledgeUnknownNodeIds?.length ? { acknowledgeUnknownNodeIds } : {}),
            ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
            signal: abort.signal,
          });
          if (resIntent.status === "need_input") {
            sendJson(res, 200, { ok: true, ...resIntent });
            return;
          }
          if (resIntent.status === "failed") {
            sendJson(res, 400, { ok: false, ...resIntent });
            return;
          }
          taskOwners.set(resIntent.taskId, engine);
          sendJson(res, 202, { ok: true, ...resIntent });
          return;
        }

        const submitted = await engine.submit(target, {
          slots: body.slots ?? {},
          ...(resumeFrom ? { resumeFrom } : {}),
          ...(onlyNodeId ? { onlyNodeId } : {}),
          ...(acknowledgeUnknownNodeIds?.length ? { acknowledgeUnknownNodeIds } : {}),
          ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
        });
        taskOwners.set(submitted.taskId, engine);
        sendJson(res, 202, { ok: true, status: "submitted", ...submitted });
        return;
      }

      // 列出所有外层 async-exec 工作流任务
      if (req.method === "GET" && url.pathname === "/api/tasks") {
        const all: Task[] = [];
        for (const eng of engines.values()) {
          const { items } = await eng.listTasks({ limit: 100 });
          all.push(...items);
        }
        all.sort((a, b) => b.createdAt - a.createdAt);
        sendJson(res, 200, { ok: true, tasks: all });
        return;
      }

      // /api/tasks/:id | /api/tasks/:id/stream | /api/tasks/:id/cancel | /api/tasks/:id/resume
      const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(stream|cancel|resume))?$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const action = taskMatch[2];
        const found = await findTaskOwner(taskId);
        if (!found) {
          sendJson(res, 404, { ok: false, message: `未找到任务 taskId=${taskId}` });
          return;
        }
        const { engine } = found;

        // GET /api/tasks/:id — 查外层 async-exec 任务 + 内层节点级快照
        if (req.method === "GET" && !action) {
          const view = await engine.getTask(taskId);
          if (!view) {
            sendJson(res, 404, { ok: false, message: `未找到任务 taskId=${taskId}` });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            task: view.task,
            snapshot: compactSnapshot(view.snapshot),
          });
          return;
        }

        // POST /api/tasks/:id/cancel — 通过 async-exec 优雅中止在途工作流
        if (req.method === "POST" && action === "cancel") {
          await engine.cancelTask(taskId);
          const view = await engine.getTask(taskId);
          sendJson(res, 200, {
            ok: true,
            task: view?.task,
            snapshot: compactSnapshot(view?.snapshot),
          });
          return;
        }

        // POST /api/tasks/:id/resume — 基于原任务的 runId 走 #resume 场景增量续跑
        if (req.method === "POST" && action === "resume") {
          const body = await readJsonBody(req);
          const prevView = await engine.getTask(taskId);
          const resumeFrom = prevView?.task.remoteId ?? prevView?.snapshot?.runId;
          if (!resumeFrom) {
            sendJson(res, 400, { ok: false, message: `任务 ${taskId} 缺少可续跑的 runId` });
            return;
          }
          const target =
            (body.spec as WorkflowSpec) ??
            (typeof body.workflowId === "string" && body.workflowId.trim()
              ? body.workflowId.trim()
              : prevView?.snapshot?.workflowId ?? "");
          if (!target) {
            sendJson(res, 400, { ok: false, message: "续跑需要提供 spec 或可解析的 workflowId" });
            return;
          }
          const nextEngine = body.llmId ? getEngine(body.llmId) : engine;
          const submitted = await nextEngine.submit(target, {
            slots: body.slots ?? {},
            resumeFrom,
            ...(typeof body.onlyNodeId === "string" && body.onlyNodeId.trim()
              ? { onlyNodeId: body.onlyNodeId.trim() }
              : {}),
            ...(Array.isArray(body.acknowledgeUnknownNodeIds)
              ? { acknowledgeUnknownNodeIds: body.acknowledgeUnknownNodeIds }
              : {}),
          });
          taskOwners.set(submitted.taskId, nextEngine);
          sendJson(res, 202, { ok: true, status: "submitted", ...submitted });
          return;
        }

        // GET /api/tasks/:id/stream — 旁路 SSE 实时事件流（无损回放早期事件，断连不杀后台任务）
        if (req.method === "GET" && action === "stream") {
          const send = initSse(res);
          let closed = false;
          let unsubWorkflow: (() => void) | null = null;

          const cleanup = () => {
            if (closed) return;
            closed = true;
            unsubWorkflow?.();
            unsubWorkflow = null;
            engine.executor.off("update", onTaskUpdate);
            if (!res.writableEnded) res.end();
          };

          const sendFinalAndClose = async () => {
            if (closed) return;
            const latest = await engine.getTask(taskId);
            if (closed) return;
            send("final", {
              ok: latest?.task.status === "succeeded",
              task: latest?.task,
              snapshot: compactSnapshot(latest?.snapshot),
              message: latest?.task.error?.message,
            });
            cleanup();
          };

          const onTaskUpdate = (updated: Task) => {
            if (closed || updated.id !== taskId) return;
            send("task_update", { task: updated });
            if (isTerminal(updated.status)) {
              void sendFinalAndClose();
            }
          };

          req.on("close", cleanup);

          const initialView = await engine.getTask(taskId);
          if (!initialView) {
            send("final", { ok: false, message: `未找到任务 taskId=${taskId}` });
            cleanup();
            return;
          }

          send("task_update", { task: initialView.task });

          // 回放已缓冲的工作流事件并持续订阅实时推送
          unsubWorkflow = engine.subscribe(
            initialView.task.remoteId ?? taskId,
            (event) => {
              if (closed) return;
              const formatted = formatSseWorkflowEvent(event);
              send(formatted.name, formatted.payload);
            },
            { replay: true },
          );

          engine.executor.on("update", onTaskUpdate);

          // 若订阅前任务已达终态（或刚在 subscribe 期间进入终态），立即发 final 收尾
          const afterSub = await engine.executor.get(taskId);
          if (!afterSub || isTerminal(afterSub.status)) {
            await sendFinalAndClose();
          }
          return;
        }
      }

      sendJson(res, 404, { ok: false, message: `未找到路由 ${req.method} ${url.pathname}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  const shutdown = () => {
    for (const eng of engines.values()) eng.stop();
    innerExecutor.stop();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  server.listen(PORT, HOST, () => {
    console.log(`[aigc-workflow demo] 已启动：http://${HOST}:${PORT}`);
    console.log(
      `[aigc-workflow demo] 控制面：async-exec (x-workflow) | 默认 LLM：${defaultLlmEntry.label} | Consul=${cfg.consulLoaded} | ArkKey=${Boolean(cfg.arkApiKey)}`,
    );
  });
}

main().catch((err) => {
  console.error("[aigc-workflow demo] 启动失败:", err);
  process.exit(1);
});
