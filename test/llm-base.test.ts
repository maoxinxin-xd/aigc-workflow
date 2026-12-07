import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BaseLlmClient,
  createRouter,
  type AigcRouter,
  type CapabilityCatalog,
  type RunResult,
} from "@miragari/aigc-router";
import { seedream55 } from "@miragari/aigc-capabilities";
import {
  BaseWorkflowLlmClient,
  createWorkflowEngine,
  createWorkflowLlmClient,
  type WorkflowLlmInvokeInput,
  type WorkflowLlmOutput,
  type WorkflowSpec,
  type WorkflowVisionInvokeInput,
} from "../src/index.js";

class TextOnlyNonStandardLlm extends BaseWorkflowLlmClient {
  readonly name = "internal-rpc-text-only";
  readonly seenPrompts: string[] = [];

  protected async invoke(input: WorkflowLlmInvokeInput): Promise<WorkflowLlmOutput> {
    this.seenPrompts.push(input.prompt);
    return { shot_a: "from-non-standard-rpc" };
  }
}

class CustomVisionLlm extends BaseWorkflowLlmClient {
  readonly name = "custom-vision-rpc";
  visionCalls = 0;

  protected async invoke(_input: WorkflowLlmInvokeInput): Promise<WorkflowLlmOutput> {
    return "fallback-text";
  }

  protected override async invokeWithImages(
    input: WorkflowVisionInvokeInput,
  ): Promise<WorkflowLlmOutput> {
    this.visionCalls++;
    assert.ok(input.prompt.includes("【系统指令】"));
    assert.equal(input.images.length, 1);
    assert.equal(input.task?.kind, "llm_node");
    return { caption: `seen:${input.images[0]!.label ?? "img"}` };
  }
}

/**
 * 纯程序化实现（0 外部 LLM）：根据 input.task 结构化元数据，用确定性规则接管
 * plan_workflow / fill_slots / llm_node 三个阶段。
 */
class ProgrammaticRuleEngine extends BaseWorkflowLlmClient {
  readonly name = "programmatic-rule-engine";
  readonly seenKinds: string[] = [];

  protected async invoke(input: WorkflowLlmInvokeInput): Promise<WorkflowLlmOutput> {
    const kind = input.task?.kind ?? "unknown";
    this.seenKinds.push(kind);

    if (input.task?.kind === "plan_workflow") {
      const spec: WorkflowSpec = {
        format: "aigc-workflow",
        version: 1,
        meta: {
          id: "prog.rule_poster",
          name: "程序化规划海报流",
          summary: "由纯规则引擎动态拼装的两步工作流",
        },
        slots: [
          { name: "product", kind: "text", required: true, label: "产品名" },
          {
            name: "mood",
            kind: "choice",
            default: "studio",
            options: [
              { value: "studio", label: "棚拍" },
              { value: "outdoor", label: "户外" },
            ],
          },
        ],
        nodes: [
          { id: "start", type: "start" },
          {
            id: "template_expand",
            type: "llm",
            title: "规则模板扩词",
            mode: "json",
            prompt: "产品={{start.slots.product}} 氛围={{start.slots.mood}}",
            outputFields: [{ name: "final_prompt", description: "生成词" }],
          },
          {
            id: "gen_img",
            type: "generate",
            title: "出图",
            outputKind: "image",
            prompt: "{{template_expand.fields.final_prompt}}",
          },
          { id: "end", type: "end" },
        ],
        edges: [
          { from: "start", to: "template_expand" },
          { from: "template_expand", to: "gen_img" },
          { from: "gen_img", to: "end" },
        ],
        outputs: [{ name: "poster", kind: "image", source: "{{gen_img.outputs.0}}" }],
      };
      return { summary: "纯程序生成的工作流", spec };
    }

    if (input.task?.kind === "fill_slots") {
      // 简单关键词提取规则，0 LLM 成本
      const isOutdoor = input.prompt.includes("户外") || input.prompt.includes("海边");
      return {
        summary: "规则自动填槽完成",
        slots: {
          product: "钛金属手表",
          mood: isOutdoor ? "outdoor" : "studio",
        },
      };
    }

    if (input.task?.kind === "llm_node" && input.task.nodeId === "template_expand") {
      return {
        final_prompt: "RULE_GENERATED: 商业级棚拍精修产品主视觉",
      };
    }

    return "ok";
  }
}

function makeMockRouter(capturedPrompts: string[]): AigcRouter {
  const fakeCatalog = {
    buildTocPrompt: () => "- [image.seedream-5-5#generate] Seedream 5.5",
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
    run: async (req) => {
      capturedPrompts.push(req.prompt ?? "");
      return {
        status: "succeeded",
        address: "image.seedream-5-5#generate",
        input: { prompt: req.prompt },
        taskId: "t-prog-1",
        task: {
          id: "t-prog-1",
          capabilityId: "image.seedream-5-5",
          capabilityVersion: "1.0.0",
          status: "succeeded",
          input: {},
          result: { data: [{ url: "https://cdn.example/prog-poster.png" }] },
          submitting: false,
          createdAt: 1,
          updatedAt: 1,
        },
        trace: {
          totalDurationMs: 1,
          vaultSummary: { promptLocked: true, assets: [] },
          compileAttempts: [],
          executionAttempts: [],
        },
      } as RunResult;
    },
    replay: async () => {
      throw new Error("not used");
    },
  };
}

describe("BaseWorkflowLlmClient & programmatic/non-standard implementations", () => {
  it("inherits BaseLlmClient so one client works for both aigc-router and aigc-workflow", async () => {
    const client = new TextOnlyNonStandardLlm();
    assert.ok(client instanceof BaseLlmClient);
    assert.equal(client.supportsVision, false);

    // 可直接传给 aigc-router 的 createRouter
    const router = createRouter({ capabilities: [seedream55], llm: client });
    assert.ok(router.catalog);

    const resp = await client.complete({
      system: "你是测试助手",
      messages: [{ role: "user", content: "你好" }],
      jsonMode: true,
    });
    assert.deepEqual(JSON.parse(resp.text), { shot_a: "from-non-standard-rpc" });
    assert.ok(client.seenPrompts[0]!.includes("【系统指令】"));
  });

  it("auto-enables supportsVision when subclass overrides invokeWithImages", async () => {
    const vision = new CustomVisionLlm();
    assert.equal(vision.supportsVision, true);

    const spec: WorkflowSpec = {
      format: "aigc-workflow",
      version: 1,
      meta: { id: "v.test", name: "看图节点测试", summary: "测试自定义 Vision 子类" },
      slots: [{ name: "pic", kind: "image", required: true }],
      nodes: [
        { id: "start", type: "start" },
        {
          id: "inspect",
          type: "llm",
          title: "看图",
          mode: "json",
          prompt: "分析 {{start.slots.pic}}",
          outputFields: [{ name: "caption" }],
          requireVision: true,
        },
        { id: "end", type: "end" },
      ],
      edges: [
        { from: "start", to: "inspect" },
        { from: "inspect", to: "end" },
      ],
      outputs: [{ name: "cap", kind: "text", source: "{{inspect.fields.caption}}" }],
    };

    const engine = createWorkflowEngine({
      router: makeMockRouter([]),
      llm: vision,
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });
    const sub = await engine.submit(spec, {
      slots: { pic: { kind: "image", url: "https://cdn.example/a.png", label: "产品白底图" } },
    });
    const res = await engine.waitTask(sub.taskId);
    assert.equal(res?.task.status, "succeeded");
    assert.equal(res?.snapshot?.status, "succeeded");
    assert.equal(vision.visionCalls, 1);
    assert.equal(res?.snapshot?.outputs.cap?.text, "seen:产品白底图");
    engine.stop();
  });

  it("runs plan + fillSlots + llm_node purely programmatically via input.task without any real LLM", async () => {
    const prog = new ProgrammaticRuleEngine();
    const prompts: string[] = [];
    const engine = createWorkflowEngine({
      router: makeMockRouter(prompts),
      llm: prog,
      poll: { intervalMs: 15, maxIntervalMs: 30 },
    });

    // 1. 纯程序动态规划
    const planned = await engine.plan({ intent: "做一个产品海报流" });
    assert.equal(planned.status, "ready");
    assert.equal(planned.spec.meta.id, "prog.rule_poster");

    // 2. 纯程序自动填槽 + 经 async-exec 执行 DAG
    const submitted = await engine.submitByIntent(planned.spec, {
      intent: "给我的机械手表做一张户外海边海报",
    });
    assert.equal(submitted.status, "submitted");
    const ran = await engine.waitTask(submitted.taskId);
    assert.equal(ran?.task.status, "succeeded");
    assert.equal(ran?.snapshot?.status, "succeeded");
    assert.deepEqual(prog.seenKinds, ["plan_workflow", "fill_slots", "llm_node"]);
    assert.equal(prompts[0], "RULE_GENERATED: 商业级棚拍精修产品主视觉");
    assert.equal(ran?.snapshot?.outputs.poster?.asset?.url, "https://cdn.example/prog-poster.png");
    engine.stop();
  });

  it("supports createWorkflowLlmClient factory for quick text or multimodal adapters", async () => {
    const textOnly = createWorkflowLlmClient("fn-text", (input) => ({
      echo: input.task?.kind ?? "none",
    }));
    assert.equal(textOnly.supportsVision, false);
    const r1 = await textOnly.complete({
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      task: { kind: "fill_slots", workflowId: "w1", slotNames: ["a"] },
    });
    assert.deepEqual(JSON.parse(r1.text), { echo: "fill_slots" });

    const withVision = createWorkflowLlmClient("fn-vision", {
      invoke: () => "text",
      invokeWithImages: (input) => ({ count: input.images.length }),
    });
    assert.equal(withVision.supportsVision, true);
    const r2 = await withVision.completeWithImages({
      system: "s",
      prompt: "看图",
      images: [{ url: "https://cdn.example/1.png" }],
    });
    assert.deepEqual(JSON.parse(r2.text), { count: 1 });
  });
});
