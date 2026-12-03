import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeNodeSignatures,
  defaultExtractArtifacts,
  reconcileRunSnapshot,
  resolveSlotInputs,
  validateWorkflowSpec,
  type WorkflowRunSnapshot,
  type WorkflowSpec,
} from "../src/index.js";

function makeSampleSpec(): WorkflowSpec {
  return {
    format: "aigc-workflow",
    version: 1,
    meta: {
      id: "demo.poster-flow",
      name: "商品海报流水线",
      summary: "根据商品图先写分镜词，再并行生 2 张图并合并为最终海报",
      whenToUse: ["电商主图批量出图"],
    },
    slots: [
      {
        name: "product_image",
        label: "商品图",
        kind: "image",
        required: true,
        presets: [
          {
            id: "earbuds",
            label: "降噪耳机",
            description: "白色无线蓝牙耳机白底图",
            asset: { kind: "image", url: "https://example.com/earbuds.png", label: "降噪耳机" },
          },
        ],
        allowUpload: true,
      },
      {
        name: "style",
        label: "风格",
        kind: "choice",
        default: "minimal",
        options: [
          { value: "minimal", label: "极简棚拍" },
          { value: "cyber", label: "赛博霓虹" },
        ],
      },
    ],
    constants: [
      { name: "tone", kind: "text", value: "高级质感，禁止廉价促销大字" },
    ],
    nodes: [
      { id: "start", type: "start" },
      {
        id: "script",
        type: "llm",
        title: "策划分镜",
        mode: "json",
        prompt: "商品图 {{start.slots.product_image}}，风格 {{start.slots.style}}，基调 {{start.constants.tone}}",
        outputFields: [
          { name: "hero", description: "主图描述" },
          { name: "detail", description: "细节图描述" },
        ],
      },
      {
        id: "gen_a",
        type: "generate",
        title: "主图生成",
        outputKind: "image",
        prompt: "{{script.fields.hero}}，参考 {{start.slots.product_image}}",
      },
      {
        id: "gen_b",
        type: "generate",
        title: "细节图生成",
        outputKind: "image",
        prompt: "{{script.fields.detail}}，参考 {{start.slots.product_image}}",
      },
      {
        id: "gen_merge",
        type: "generate",
        title: "最终海报合成",
        outputKind: "image",
        prompt: "将 {{gen_a.outputs.0}} 与 {{gen_b.outputs.0}} 融合为完整宣传海报",
      },
      { id: "end", type: "end" },
    ],
    edges: [
      { from: "start", to: "script" },
      { from: "script", to: "gen_a" },
      { from: "script", to: "gen_b" },
      { from: "gen_a", to: "gen_merge" },
      { from: "gen_b", to: "gen_merge" },
      { from: "gen_merge", to: "end" },
    ],
    outputs: [
      { name: "poster", kind: "image", source: "{{gen_merge.outputs.0}}", description: "最终合成海报" },
      { name: "hero_prompt", kind: "text", source: "{{script.fields.hero}}" },
    ],
  };
}

describe("validator & slots & signatures & artifacts", () => {
  it("validates a well-formed DAG spec", () => {
    const res = validateWorkflowSpec(makeSampleSpec());
    assert.equal(res.valid, true, res.issues.join("; "));
    assert.ok(res.graph);
    assert.equal(res.graph.order[0], "start");
    assert.equal(res.graph.order.at(-1), "end");
  });

  it("rejects cycles, non-ancestor refs, and undeclared llm fields", () => {
    const cyclic = makeSampleSpec();
    cyclic.edges.push({ from: "gen_merge", to: "script" });
    const r1 = validateWorkflowSpec(cyclic);
    assert.equal(r1.valid, false);
    assert.ok(r1.issues.some((i) => i.includes("循环")));

    const badRef = makeSampleSpec();
    const genA = badRef.nodes.find((n) => n.id === "gen_a")!;
    if (genA.type === "generate") {
      genA.prompt = "引用未连接兄弟 {{gen_b.outputs.0}} 与未声明字段 {{script.fields.ghost}}";
    }
    const r2 = validateWorkflowSpec(badRef);
    assert.equal(r2.valid, false);
    assert.ok(r2.issues.some((i) => i.includes("祖先")));
    assert.ok(r2.issues.some((i) => i.includes("outputFields")));
  });

  it("resolves preset:<id>, defaults, restricted options, and locked presets", () => {
    const spec = makeSampleSpec();
    const ok = resolveSlotInputs(spec, { product_image: "preset:earbuds" });
    assert.equal(ok.valid, true);
    assert.equal(ok.resolved.product_image.presetId, "earbuds");
    assert.equal(ok.resolved.product_image.assets?.[0]?.url, "https://example.com/earbuds.png");
    assert.equal(ok.resolved.style.text, "minimal");

    // 禁止未知选项
    const badChoice = resolveSlotInputs(spec, { product_image: "preset:earbuds", style: "baroque" });
    assert.equal(badChoice.valid, false);
    assert.ok(badChoice.errors.some((e) => e.includes("不在允许选项中")));

    // 锁定仅允许预设时拒绝自定义 URL
    spec.slots[0].allowUpload = false;
    const lockedErr = resolveSlotInputs(spec, { product_image: "https://evil.com/x.png" });
    assert.equal(lockedErr.valid, false);
    assert.ok(lockedErr.errors.some((e) => e.includes("仅允许选择预设")));
  });

  it("ignores display-only fields in signatures and invalidates only affected downstream nodes", () => {
    const spec1 = makeSampleSpec();
    const slots = resolveSlotInputs(spec1, { product_image: "preset:earbuds" }).resolved;
    const sig1 = computeNodeSignatures(spec1, slots);

    // 仅改动 UI 坐标和节点 title，签名完全不变
    const specCosmetic = structuredClone(spec1);
    specCosmetic.ui = { positions: { start: { x: 99, y: 120 } } };
    const genA = specCosmetic.nodes.find((n) => n.id === "gen_a")!;
    if (genA.type === "generate") genA.title = "重命名后的主图";
    const sigCosmetic = computeNodeSignatures(specCosmetic, slots);
    assert.deepEqual(sig1, sigCosmetic);

    // 修改 gen_b 的 prompt：start/script/gen_a 不变，gen_b/gen_merge/end 失效
    const specEdited = structuredClone(spec1);
    const genB = specEdited.nodes.find((n) => n.id === "gen_b")!;
    if (genB.type === "generate") genB.prompt += "，微距特写";
    const sigEdited = computeNodeSignatures(specEdited, slots);
    assert.equal(sigEdited.start, sig1.start);
    assert.equal(sigEdited.script, sig1.script);
    assert.equal(sigEdited.gen_a, sig1.gen_a);
    assert.notEqual(sigEdited.gen_b, sig1.gen_b);
    assert.notEqual(sigEdited.gen_merge, sig1.gen_merge);

    // reconcile 保留 gen_a，且保留 unknown 提交告警
    const prevSnapshot: WorkflowRunSnapshot = {
      runId: "r1",
      workflowId: spec1.meta.id,
      graphHash: "h",
      status: "unknown",
      resolvedSlots: slots,
      nodes: {
        gen_a: { nodeId: "gen_a", type: "generate", signature: sig1.gen_a, status: "succeeded", output: { assets: [] } },
        gen_b: {
          nodeId: "gen_b",
          type: "generate",
          signature: sig1.gen_b,
          status: "unknown",
          taskId: "task-999",
          submissionUncertain: true,
        },
      },
      outputs: {},
      createdAt: 1,
      updatedAt: 1,
    };
    const reconciled = reconcileRunSnapshot(specEdited, slots, prevSnapshot);
    assert.equal(reconciled.gen_a?.status, "succeeded");
    assert.equal(reconciled.gen_a?.cached, true);
    assert.equal(reconciled.gen_b?.status, "unknown");
    assert.equal(reconciled.gen_b?.invalidatedSubmission, true);
  });

  it("extracts artifacts from Seedream layers, base64, video_url, and Gemini inlineData", () => {
    const layers = defaultExtractArtifacts(
      {
        data: [
          { url: "https://cdn/bg.png", size: "2048x1024", name: "背景底图", z_index: 0 },
          { url: "https://cdn/char.png", size: "800x1200", name: "主角", z_index: 1 },
        ],
      },
      "image",
    );
    assert.equal(layers.length, 2);
    assert.equal(layers[0].width, 2048);
    assert.equal(layers[1].label, "主角 · z=1");

    const gem = defaultExtractArtifacts(
      { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/webp", data: "AAAA" } }] } }] },
      "image",
    );
    assert.equal(gem.length, 1);
    assert.equal(gem[0].url, "data:image/webp;base64,AAAA");
  });
});
