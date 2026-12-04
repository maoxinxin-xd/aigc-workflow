import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createExecutor,
  MemoryStore,
  type ArtifactHooks,
  type CapabilityDef,
  type Driver,
} from "@miragari/async-exec";
import { createRouter, type LlmAdapter } from "@miragari/aigc-router";
import {
  createWorkflowDriver,
  createWorkflowEngine,
  createWorkflowLlmClient,
  defaultExtractArtifacts,
  registerWorkflowCapability,
  workflowToCapability,
  type WorkflowSpec,
} from "../src/index.js";

function makePosterSpec(id = "brand.poster-pipe"): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: {
      id,
      name: "商品图转宣传海报",
      summary: "先扩写创意文案，再生成商品宣传主图",
      tags: ["image", "marketing"],
      whenToUse: ["需要多步创意策划再出图"],
      whenNotToUse: ["只需要单步随手画图"],
    },
    slots: [
      { name: "productImage", kind: "image", label: "商品原图", required: true },
      { name: "topic", kind: "text", label: "活动主题", required: true },
    ],
    constants: [],
    nodes: [
      { id: "start", type: "start", title: "输入" },
      {
        id: "plan_copy",
        type: "llm",
        title: "创意扩写",
        mode: "json",
        prompt: "围绕 {{start.slots.topic}} 输出英文生图提示词",
        outputFields: [{ name: "img_prompt", description: "生图英文提示词" }],
      },
      {
        id: "gen_poster",
        type: "generate",
        title: "生成宣传海报",
        outputKind: "image",
        prompt: "{{plan_copy.fields.img_prompt}}",
        assetBindings: [{ source: "{{start.slots.productImage}}", roleHint: "商品原图" }],
      },
      { id: "end", type: "end", title: "输出" },
    ],
    edges: [
      { from: "start", to: "plan_copy" },
      { from: "plan_copy", to: "gen_poster" },
      { from: "gen_poster", to: "end" },
    ],
    outputs: [{ name: "poster", kind: "image", source: "{{gen_poster.outputs.0}}" }],
  };
}

describe("产物提取增强与 x-ui / x-routing 零耦合互操作", () => {
  it("defaultExtractArtifacts 兼容纯 URL 字符串数组、modelFiles 与 downloadUrl", () => {
    const res = defaultExtractArtifacts(
      {
        images: ["https://cdn.example.com/a.png", "https://cdn.example.com/b.png"],
        modelFiles: ["https://cdn.example.com/mesh.glb"],
        downloadUrl: "https://cdn.example.com/final.mp4",
      },
      "video",
    );
    assert.deepEqual(
      res.map((a) => [a.kind, a.url]),
      [
        ["video", "https://cdn.example.com/final.mp4"],
        ["image", "https://cdn.example.com/a.png"],
        ["image", "https://cdn.example.com/b.png"],
        ["model3d", "https://cdn.example.com/mesh.glb"],
      ],
    );
  });

  it("workflowToCapability 输出通用 x-routing 与 x-ui，被 aigc-router 零耦合消费", () => {
    const cap = workflowToCapability(makePosterSpec());
    const llm: LlmAdapter = { name: "noop", async complete() { return { text: "{}" }; } };
    const router = createRouter({ capabilities: [cap], llm });

    const toc = router.catalog.buildTocPrompt();
    assert.match(toc, /适用：需要多步创意策划再出图/);
    assert.match(toc, /不适用：只需要单步随手画图/);

    const cards = router.uiCards();
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.title, "商品图转宣传海报");
    assert.deepEqual(
      cards[0]!.fields?.map((f) => f.name),
      ["productImage", "topic"],
    );
  });

  it("端到端自由组合：多 Driver + ArtifactHooks 文件管道 + 外层 Router 路由工作流能力 + unknown 原样透传", async () => {
    const receivedByVendor: unknown[] = [];
    let shouldReturnUnknown = false;

    // 模拟第三方平台自定义 Driver（返回相对路径，由 ArtifactHooks 标准化）
    const platformDriver: Driver = {
      name: "x-demo-platform",
      validate: () => [],
      templates: () => [],
      supportsCancel: () => false,
      async submit(_exec, ctx) {
        receivedByVendor.push(ctx.template.vars.input);
        if (shouldReturnUnknown) {
          return {
            kind: "ambiguous",
            error: {
              code: "OUTCOME_UNKNOWN",
              message: "platform timeout after submit",
              retryable: false,
              acceptedByUpstream: "unknown",
            },
          };
        }
        return {
          kind: "accepted",
          reply: {
            status: 200,
            headers: {},
            text: JSON.stringify({ images: ["/file/image/poster-1.png"] }),
            json: { images: ["/file/image/poster-1.png"] },
          },
        };
      },
    };

    const platformCap: CapabilityDef = {
      id: "image.demo-platform",
      version: "1",
      status: "stable",
      tags: ["image"],
      description: "模拟第三方平台生图",
      config: { BASE_URL: { type: "string", default: "https://platform.example.com" } },
      input: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1 },
          images: { type: "array", items: { type: "string", minLength: 1 } },
        },
      },
      execution: { driver: "x-demo-platform" },
      completion: { mode: "sync", result: "$" },
    };

    // 开发者挂载的两段文件插件：发送前把 local:// 转 https，接收后把平台相对路径补全并归档
    const inputFilePlugin: ArtifactHooks = {
      resolveInput(input) {
        if (input && Array.isArray(input.images)) {
          return {
            ...input,
            images: input.images.map((u: string) =>
              u.startsWith("local://") ? u.replace("local://", "https://upload.example.com/") : u,
            ),
          };
        }
        return input;
      },
    };
    const outputFilePlugin: ArtifactHooks = {
      materializeOutput(result, ctx) {
        if (ctx.driver === "x-demo-platform" && result && Array.isArray(result.images)) {
          return {
            ...result,
            images: result.images.map((p: string) =>
              p.startsWith("/") ? `${ctx.config.BASE_URL}${p}` : p,
            ),
          };
        }
        return result;
      },
    };

    // 1) 内层：仅装原子能力 + 文件插件管道
    const innerExecutor = await createExecutor(
      {
        store: new MemoryStore(),
        drivers: [platformDriver],
        artifacts: [inputFilePlugin, outputFilePlugin],
      },
      [platformCap],
    );

    const innerLlm: LlmAdapter = {
      name: "inner-llm",
      async complete(req) {
        if (req.system.includes("能力路由器")) {
          return { text: JSON.stringify({ primary: "image.demo-platform", fallbacks: [], reason: "生图" }) };
        }
        return {
          text: JSON.stringify({
            status: "ready",
            input: { prompt: "$PROMPT", images: ["$IMG_1"] },
            summary: "拼参完成",
          }),
        };
      },
    };
    const innerRouter = createRouter({
      executor: innerExecutor,
      capabilities: [platformCap],
      llm: innerLlm,
    });

    const wfLlm = createWorkflowLlmClient("wf-llm", () => ({ img_prompt: "minimalist shoe poster" }));
    const wfEngine = createWorkflowEngine({
      router: innerRouter,
      llm: wfLlm,
      poll: { intervalMs: 15, backoff: 1, maxIntervalMs: 30 },
    });

    // 2) 外层：同一 Executor 同时挂 x-demo-platform + x-workflow，外层 Router 混装原子能力 + 工作流能力
    const outerExecutor = await createExecutor(
      {
        store: new MemoryStore(),
        drivers: [platformDriver, createWorkflowDriver({ engine: wfEngine })],
        artifacts: [inputFilePlugin, outputFilePlugin],
      },
      [platformCap],
    );
    const wfCap = registerWorkflowCapability(outerExecutor, wfEngine, makePosterSpec(), {
      includeResumeScenario: false,
      poll: { intervalMs: 15, backoff: 1, maxIntervalMs: 30 },
    });

    const outerLlm: LlmAdapter = {
      name: "outer-llm",
      async complete(req) {
        if (req.system.includes("能力路由器")) {
          return { text: JSON.stringify({ primary: wfCap.id, fallbacks: [], reason: "命中商品海报工作流" }) };
        }
        return {
          text: JSON.stringify({
            status: "ready",
            input: { productImage: "$IMG_1", topic: "双十二大促" },
            summary: "填入商品图与主题",
          }),
        };
      },
    };
    const outerRouter = createRouter({
      executor: outerExecutor,
      capabilities: [platformCap, wfCap],
      llm: outerLlm,
    });

    try {
      // 场景 A：一句人话由外层 Router 命中工作流能力，完整跑通文件管道与产物提取
      const okRes = await outerRouter.run({
        intent: "把这张球鞋做成双十二宣传海报",
        assets: [{ kind: "image", url: "https://user-input.example.com/shoe.png" }],
      });
      assert.equal(okRes.status, "succeeded");
      assert.equal(okRes.address, wfCap.id);
      const outputs = (okRes.task?.result as any)?.outputs;
      assert.equal(outputs?.poster?.asset?.url, "https://platform.example.com/file/image/poster-1.png");

      // 场景 B：工作流内部节点出现 unknown → 外层 Router 收到原生 status="unknown" 且绝不重试
      shouldReturnUnknown = true;
      const beforeCount = receivedByVendor.length;
      const unkRes = await outerRouter.run({
        intent: "再来一张",
        assets: [{ kind: "image", url: "https://user-input.example.com/shoe-2.png" }],
      });
      assert.equal(unkRes.status, "unknown");
      assert.equal(unkRes.task?.status, "unknown");
      assert.equal(unkRes.task?.error?.rule, "workflow-unknown-guard");
      assert.equal(receivedByVendor.length, beforeCount + 1);
    } finally {
      outerExecutor.stop();
      innerExecutor.stop();
      wfEngine.stop();
    }
  });
});
