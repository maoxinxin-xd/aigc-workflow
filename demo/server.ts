import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { createExecutor, MemoryStore } from "@miragari/async-exec";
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
  type WorkflowLlmAdapter,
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

  const executor = await createExecutor(
    {
      store: new MemoryStore(),
      secrets: (name) => (name === "ARK_API_KEY" ? cfg.arkApiKey : undefined),
      config: { BASE_URL: cfg.arkBaseUrl },
    },
    [seedream55],
  );

  const store = new SqliteWorkflowStore(process.env.WORKFLOW_DB_PATH || ":memory:");
  const builtins = buildBuiltinWorkflows();

  const makeEngine = (llmId?: string) => {
    const llm = (llmId && llmMap.get(llmId)?.adapter) || defaultLlmEntry.adapter;
    const router = createRouter({
      executor,
      capabilities: [seedream55],
      llm,
      policy: {
        maxRepairAttempts: 2,
        maxFallbacks: 0,
        lockPromptByDefault: true,
      },
    });
    return createWorkflowEngine({
      router,
      llm,
      runStore: store,
      workflows: store.listWorkflows(),
      maxConcurrency: 4,
    });
  };

  for (const wf of builtins) {
    store.saveWorkflow(wf);
  }

  const baseEngine = makeEngine();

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
          workflows: allWorkflows.map(serializeWorkflowEntry),
          catalogPrompt: baseEngine.catalog.buildCatalogPrompt(),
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
        baseEngine.catalog.register(spec);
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
          baseEngine.catalog.register(pinnedSpec);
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
          const engine = makeEngine(body.llmId);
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
          const engine = makeEngine(body.llmId);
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

      // 执行工作流（支持确定性 slots 或自然语言 intent 一键跑通，SSE 双层直播）
      if (
        req.method === "POST" &&
        (url.pathname === "/api/run/stream" || url.pathname === "/api/run-by-intent/stream")
      ) {
        const body = await readJsonBody(req);
        const send = initSse(res);
        const abort = new AbortController();
        req.on("close", () => abort.abort());

        const emitEvent = (event: any) => {
          if (event.type === "router_event") {
            send("router_event", {
              nodeId: event.nodeId,
              event: compactForTrace(event.event),
            });
            return;
          }
          if (event.type === "node_done" || event.type === "node_failed" || event.type === "node_unknown") {
            const st = {
              ...event.state,
              compiledInput: compactForTrace(event.state.compiledInput),
              routerTrace: compactForTrace(event.state.routerTrace),
            };
            send(event.type, { nodeId: event.nodeId, state: st });
            return;
          }
          if (event.type === "run_done") {
            // 最终快照留给 final 统一发，这里发摘要事件
            send("run_done", {
              runId: event.snapshot.runId,
              status: event.snapshot.status,
              error: event.snapshot.error,
            });
            return;
          }
          send(event.type, event);
        };

        try {
          const engine = makeEngine(body.llmId);
          const target = (body.spec as WorkflowSpec) ?? String(body.workflowId ?? "");

          if (url.pathname === "/api/run-by-intent/stream") {
            const resIntent = await engine.runByIntent(target, {
              intent: String(body.intent ?? "").trim(),
              ...(Array.isArray(body.assets) && body.assets.length ? { assets: body.assets } : {}),
              ...(body.existingSlots ? { existingSlots: body.existingSlots } : {}),
              ...(body.resumeFromRunId ? { resumeFrom: String(body.resumeFromRunId) } : {}),
              ...(Array.isArray(body.acknowledgeUnknownNodeIds)
                ? { acknowledgeUnknownNodeIds: body.acknowledgeUnknownNodeIds }
                : {}),
              signal: abort.signal,
              onEvent: emitEvent,
            });
            send("final", {
              ok: resIntent.status === "succeeded",
              ...resIntent,
            });
          } else {
            const resRun = await engine.run(target, {
              slots: body.slots ?? {},
              ...(body.resumeFromRunId ? { resumeFrom: String(body.resumeFromRunId) } : {}),
              ...(body.onlyNodeId ? { onlyNodeId: String(body.onlyNodeId) } : {}),
              ...(Array.isArray(body.acknowledgeUnknownNodeIds)
                ? { acknowledgeUnknownNodeIds: body.acknowledgeUnknownNodeIds }
                : {}),
              signal: abort.signal,
              onEvent: emitEvent,
            });
            send("final", {
              ok: resRun.status === "succeeded",
              ...resRun,
            });
          }
        } catch (err) {
          send("final", { ok: false, status: "failed", message: err instanceof Error ? err.message : String(err) });
        } finally {
          res.end();
        }
        return;
      }

      sendJson(res, 404, { ok: false, message: `未找到路由 ${req.method} ${url.pathname}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`[aigc-workflow demo] 已启动：http://${HOST}:${PORT}`);
    console.log(`[aigc-workflow demo] 默认 LLM：${defaultLlmEntry.label} | Consul=${cfg.consulLoaded} | ArkKey=${Boolean(cfg.arkApiKey)}`);
  });
}

main().catch((err) => {
  console.error("[aigc-workflow demo] 启动失败:", err);
  process.exit(1);
});
