import { CapabilityCatalog, extractJsonObject, type LlmMessage } from "@miragari/aigc-router";
import type {
  PlanAttemptTrace,
  SlotInputValue,
  WorkflowAsset,
  WorkflowEvent,
  WorkflowLlmAdapter,
  WorkflowSpec,
} from "./types.js";
import { validateWorkflowSpec } from "./validator.js";

export interface PlanWorkflowOptions {
  /** 用户的一句话多步需求（或对已有工作流的修改指令） */
  intent: string;
  /** 用于规划的 LLM */
  llm: WorkflowLlmAdapter;
  /** 可选能力目录（告知 Planner 系统支持哪些模态/生成能力） */
  capabilityCatalog?: CapabilityCatalog;
  /** 用户当前随对话附带的素材（Planner 会自动为它们声明对应 start slots 并预填 initialSlots） */
  assets?: WorkflowAsset[];
  /** 可选已有工作流：传入即进入「对话改流」模式 */
  existingSpec?: WorkflowSpec;
  /** 额外偏好提示（如“优先并行出图”、“步骤尽量不超过 4 步”） */
  plannerHints?: string;
  /** 静态校验不通过时的最大自修复轮数（默认 2） */
  maxRepairAttempts?: number;
  signal?: AbortSignal;
  onEvent?: (event: WorkflowEvent) => void;
}

export type PlanWorkflowResult =
  | {
      status: "ready";
      spec: WorkflowSpec;
      /** 若用户在规划时就附带了素材，这里自动映射出初始 slots 便于直接运行 */
      initialSlots: Record<string, SlotInputValue>;
      summary: string;
      attempts: PlanAttemptTrace[];
    }
  | {
      status: "failed";
      message: string;
      issues: string[];
      attempts: PlanAttemptTrace[];
    };

function buildPlannerSystemPrompt(): string {
  return [
    "你是 AI-First AIGC 工作流架构师（WorkflowPlanner）。",
    "你的任务是把用户的多步创作需求（或对已有工作流的修改指令），规划成一份严格合法、极简且可复用的 WorkflowSpec v1 JSON。",
    "",
    "### 输出格式（严格 JSON 对象，不要输出任何额外说明）",
    "```json",
    "{",
    '  "summary": "一句话说明规划的流水线",',
    '  "slotBindings": { "product_image": 0 },',
    '  "spec": {',
    '    "format": "aigc-workflow",',
    '    "version": 1,',
    '    "meta": { "id": "dyn.example_flow", "name": "示例工作流", "summary": "一句话用途说明", "whenToUse": ["适用场景"] },',
    '    "slots": [',
    '      { "name": "topic", "label": "主题", "kind": "text", "required": true, "description": "输入主题" }',
    "    ],",
    '    "constants": [',
    '      { "name": "style_note", "kind": "text", "value": "商业摄影质感，无水印" }',
    "    ],",
    '    "nodes": [',
    '      { "id": "start", "type": "start", "title": "开始" },',
    '      {',
    '        "id": "script",',
    '        "type": "llm",',
    '        "title": "拆词策划",',
    '        "mode": "json",',
    '        "prompt": "根据主题 {{start.slots.topic}} 与要求 {{start.constants.style_note}} 拆出两句画面词",',
    '        "outputFields": [',
    '          { "name": "shot_a", "description": "分镜A" },',
    '          { "name": "shot_b", "description": "分镜B" }',
    "        ]",
    "      },",
    '      { "id": "gen_a", "type": "generate", "title": "生成A", "outputKind": "image", "prompt": "{{script.fields.shot_a}}", "requirements": "1K 分辨率，1:1 方图，不要水印" },',
    '      { "id": "gen_b", "type": "generate", "title": "生成B", "outputKind": "image", "prompt": "{{script.fields.shot_b}}", "requirements": "1K 分辨率，1:1 方图，不要水印" },',
    '      { "id": "gen_merge", "type": "generate", "title": "融合海报", "outputKind": "image", "prompt": "融合 {{gen_a.outputs.0}} 与 {{gen_b.outputs.0}} 生成电影海报", "requirements": "16:9 横屏，不要水印" },',
    '      { "id": "end", "type": "end", "title": "结束" }',
    "    ],",
    '    "edges": [',
    '      { "from": "start", "to": "script" },',
    '      { "from": "script", "to": "gen_a" },',
    '      { "from": "script", "to": "gen_b" },',
    '      { "from": "gen_a", "to": "gen_merge" },',
    '      { "from": "gen_b", "to": "gen_merge" },',
    '      { "from": "gen_merge", "to": "end" }',
    "    ],",
    '    "outputs": [',
    '      { "name": "poster", "kind": "image", "source": "{{gen_merge.outputs.0}}", "description": "最终海报" }',
    "    ]",
    "  }",
    "}",
    "```",
    "",
    "### 关键强约束（务必逐条遵守）",
    '1. slots、constants、nodes、edges、outputs 全都必须是数组（不要写成对象！）。',
    '2. kind 允许值：slots.kind ∈ ["text","choice","image","video","audio","model3d"]（注意文本必须写 "text"，绝不能写 "string"！）；constants.kind 和 outputs.kind ∈ ["text","image","video","audio","model3d"]；generate.outputKind ∈ ["image","video","audio","model3d"]。',
    '3. 节点 type 仅允许 "start" | "llm" | "generate" | "end"，必须恰好 1 个 id="start" 和 1 个 type="end"。',
    '4. generate.requirements 必须是自然语言字符串（不要写成对象或数组）。',
    '5. 引用语法只允许 {{start.slots.<name>}}、{{start.constants.<name>}}、{{<llmId>.text}}、{{<llmId>.fields.<fieldName>}}、{{<genId>.outputs.0}} 或 {{<genId>.outputs.*}}，且被引用节点必须是上游祖先（edges 有路径到达）。',
    '6. 互不依赖的 generate 节点务必并行连线；每个节点都要从 start 可达并能到达 end。',
  ].join("\n");
}

function stripUiForPrompt(spec: WorkflowSpec): Record<string, unknown> {
  const { ui: _ui, ...rest } = spec;
  return rest;
}

/**
 * 动态流水线规划器：
 * - 一句话生成标准 WorkflowSpec JSON；
 * - 传入 existingSpec 可进行多轮对话改流；
 * - 内置静态图强校验 + 自动回喂自修闭环，确保输出 100% 合法可执行。
 */
export async function planWorkflow(opts: PlanWorkflowOptions): Promise<PlanWorkflowResult> {
  const maxRepair = opts.maxRepairAttempts ?? 2;
  const attempts: PlanAttemptTrace[] = [];
  const isEdit = Boolean(opts.existingSpec);

  const capSummary = opts.capabilityCatalog
    ? opts.capabilityCatalog.buildTocPrompt()
    : "支持常规文生图、图生图、图层拆分、透明底 RGBA 图、文生视频、图生视频、音频/音乐生成与 3D 生成能力。";

  const assetLines = opts.assets?.length
    ? opts.assets
        .map(
          (a, i) =>
            `- 附件[${i}]: kind=${a.kind}${a.label ? ` · ${a.label}` : ""}${a.width && a.height ? ` (${a.width}x${a.height})` : ""}`,
        )
        .join("\n")
    : "（本次未附带外部素材）";

  const userParts = [
    `当前系统已注册的底层生成能力摘要（供参考，generate 节点会自动通过 aigc-router 路由调用）：\n${capSummary}`,
    `用户随本次请求附带的素材：\n${assetLines}`,
    opts.existingSpec
      ? `当前已有的工作流 JSON（请在此基础上按用户指令修改，尽量保留未受影响节点的 ID 以便复用缓存）：\n${JSON.stringify(stripUiForPrompt(opts.existingSpec), null, 2)}`
      : "",
    opts.plannerHints ? `额外规划偏好：\n${opts.plannerHints}` : "",
    `用户需求：\n${opts.intent}`,
  ].filter(Boolean);

  const messages: LlmMessage[] = [{ role: "user", content: userParts.join("\n\n") }];
  const system = buildPlannerSystemPrompt();
  let lastIssues: string[] = [];

  for (let attempt = 1; attempt <= maxRepair + 1; attempt++) {
    const t0 = Date.now();
    opts.onEvent?.({ type: "plan_start", attempt, isRepair: attempt > 1, isEdit });

    const resp = await opts.llm.complete({
      system,
      messages,
      jsonMode: true,
      temperature: 0.2,
      signal: opts.signal,
      task: {
        kind: "plan_workflow",
        isEdit,
        attempt,
      },
    });

    const extracted = extractJsonObject(resp.text);
    if (!extracted.ok) {
      const issues = [`模型输出无法解析为合法 JSON 对象：${extracted.error}`];
      lastIssues = issues;
      const trace: PlanAttemptTrace = {
        attempt,
        status: "invalid_json",
        issues,
        durationMs: Date.now() - t0,
        ...(resp.usage ? { usage: resp.usage } : {}),
      };
      attempts.push(trace);
      opts.onEvent?.({ type: "plan_attempt", trace });
      messages.push(
        { role: "assistant", content: resp.text },
        {
          role: "user",
          content: "你刚才的输出不是合法 JSON 对象。请严格只返回一个包含 summary 和 spec 的 JSON 对象。",
        },
      );
      continue;
    }

    const parsed = extracted.value;

    const candidateSpec =
      parsed.spec && typeof parsed.spec === "object"
        ? (parsed.spec as WorkflowSpec)
        : (parsed as unknown as WorkflowSpec);
    const check = validateWorkflowSpec(candidateSpec);

    if (!check.valid) {
      lastIssues = check.issues;
      const trace: PlanAttemptTrace = {
        attempt,
        status: "validation_failed",
        issues: check.issues,
        durationMs: Date.now() - t0,
        ...(resp.usage ? { usage: resp.usage } : {}),
      };
      attempts.push(trace);
      opts.onEvent?.({ type: "plan_attempt", trace });
      messages.push(
        { role: "assistant", content: resp.text },
        {
          role: "user",
          content: [
            "本地 DAG 静态校验未通过，请精准修复以下问题并重新输出完整 JSON（保持 { summary, slotBindings, spec } 结构）：",
            ...check.issues.map((issue, idx) => `${idx + 1}. ${issue}`),
          ].join("\n"),
        },
      );
      continue;
    }

    // 保留原工作流的 UI 坐标（若是改流模式）
    if (opts.existingSpec?.ui && !candidateSpec.ui) {
      candidateSpec.ui = structuredClone(opts.existingSpec.ui);
    }

    // 将用户附带的 assets 按 slotBindings 映射到 initialSlots
    const initialSlots: Record<string, SlotInputValue> = {};
    const slotBindings =
      parsed.slotBindings && typeof parsed.slotBindings === "object" && !Array.isArray(parsed.slotBindings)
        ? (parsed.slotBindings as Record<string, unknown>)
        : {};
    const slotMap = new Map(candidateSpec.slots.map((s) => [s.name, s]));

    if (opts.assets?.length) {
      for (const [slotName, idxVal] of Object.entries(slotBindings)) {
        const slot = slotMap.get(slotName);
        if (!slot) continue;
        if (typeof idxVal === "number" && opts.assets[idxVal]) {
          initialSlots[slotName] = opts.assets[idxVal];
        } else if (Array.isArray(idxVal)) {
          const picked = idxVal
            .filter((i): i is number => typeof i === "number" && Boolean(opts.assets?.[i]))
            .map((i) => opts.assets![i]);
          if (picked.length) initialSlots[slotName] = slot.multiple ? picked : picked[0];
        }
      }

      // 兜底：若附带了素材但 LLM 没填 slotBindings，按模态顺序自动填入第一个空媒体 slot
      if (Object.keys(initialSlots).length === 0) {
        let cursor = 0;
        for (const slot of candidateSpec.slots) {
          if (slot.kind === "text" || slot.kind === "choice") continue;
          const matching = opts.assets.slice(cursor).filter((a) => a.kind === slot.kind);
          if (matching.length > 0) {
            initialSlots[slot.name] = slot.multiple ? matching : matching[0];
            cursor += slot.multiple ? matching.length : 1;
          }
        }
      }
    }

    const trace: PlanAttemptTrace = {
      attempt,
      status: "ready",
      durationMs: Date.now() - t0,
      ...(resp.usage ? { usage: resp.usage } : {}),
    };
    attempts.push(trace);
    opts.onEvent?.({ type: "plan_attempt", trace });

    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : candidateSpec.meta.summary;

    return {
      status: "ready",
      spec: candidateSpec,
      initialSlots,
      summary,
      attempts,
    };
  }

  return {
    status: "failed",
    message: `动态规划在 ${attempts.length} 次尝试后仍未通过静态图校验`,
    issues: lastIssues,
    attempts,
  };
}
