# @miragari/aigc-workflow

> [English](./README.en.md) · MIT License

**AI-First 多步 AIGC 工作流编排引擎** —— 用同一份纯 JSON `WorkflowSpec` 统一打通 **一句话动态规划 / 对话改流 → DAG 真并发执行 → 节点签名缓存与断点续跑 → `unknown` 防双扣熔断 → 一键固化分享 → Agent / MCP 工具暴露**。

它是 `@miragari` AI-First AIGC 生态的编排层：

```text
Layer 4 · 应用层（画布 / CLI / 分享库 / 插件）
                 │  WorkflowSpec v1 (纯 JSON，不含密钥)
Layer 3 · 编排层  @miragari/aigc-workflow  ◄── 本包
                 │  每个 generate 节点 = 1 次单步路由调用（或 0 LLM 成本 replay）
Layer 2 · 路由层  @miragari/aigc-router
                 │  校验后的标准化 (capability#scenario, input)
Layer 1 · 执行层  @miragari/async-exec + @miragari/aigc-capabilities
```

## 核心特性

- **克制的 4 节点 DAG**：仅包含 `start`、`llm`（纯文本 / 命名 JSON 字段，支持多模态 Vision 看图与优雅降级）、`generate`（联动 `@miragari/aigc-router`）、`end`，拒绝复杂编程画布失控。
- **动态与固化合一**：`planWorkflow()` 输出的直接就是标准 `WorkflowSpec` JSON（内置静态 DAG 强校验 + 报错自动回喂自修闭环）；传入 `existingSpec` 即可多轮对话改流。
- **AI-First 对外契约（一鱼四吃）**：
  - `meta`（`summary`、`whenToUse`、`whenNotToUse`、`examples`）+ `slots`（受限 `options`、预设素材 `presets`、`allowUpload` 锁预设、`default`）+ `constants`（内部固定配方，调用方不可覆盖）+ `outputs`（命名产出）。
  - `workflowToTool(spec)`：零胶水生成标准 Function Calling / MCP Tool Schema。
  - `workflowToUiSchema(spec)`：自动驱动前端渲染文本/下拉/预设卡/上传表单。
  - `fillSlots()` / `runByIntent()`：自然语言自动填槽 + 缺必填项 0 生图费返回 `need_input` 追问。
  - `WorkflowCatalog`：渐进式目录，100 个工作流也不撑爆主 Agent 上下文。
- **生产级执行保障**：
  - **节点内容签名缓存**：剥离 `ui` 坐标与 `title`，改动下游时上游自动命中缓存跳过重跑。
  - **`unknown` 防双扣熔断**：任何节点遇到底层 `async-exec` 返回 `unknown`，立刻暂停整条链并保留 `taskId` 与 `submissionUncertain`，默认拒绝静默重试（除非显式传 `acknowledgeUnknownNodeIds`）。
  - **两级固化**：默认语义级固化（永不过时，换厂商也能自动路由），也可对调好的节点调用 `pinNodeFromSnapshot()` 锁成 0 LLM 成本确定性 `replay`。
  - **双层实时事件流**：外层 DAG 节点状态 + 内层 `aigc-router` 思考/编译/自修事件全透传。
- **三端运行 + 可插拔持久化**：主入口 `.` 与 `./llm` **零 `node:*` 依赖**（Node 20+ / 浏览器 / 插件沙箱通用）；持久化 `SqliteWorkflowStore` 独立提供在 `@miragari/aigc-workflow/sqlite`（需 Node 22.13+ 内置 `node:sqlite`）。

## 安装

```bash
npm install @miragari/aigc-workflow @miragari/aigc-router @miragari/async-exec @miragari/aigc-capabilities
```

## 快速开始

```ts
import { createExecutor, MemoryStore } from "@miragari/async-exec";
import { seedream55 } from "@miragari/aigc-capabilities";
import { createRouter } from "@miragari/aigc-router";
import {
  createWorkflowEngine,
  openaiVisionLlm,
  workflowToTool,
} from "@miragari/aigc-workflow";

// 1. 一份 LLM 客户端，Router 与 Workflow 全栈共用
const llm = openaiVisionLlm({
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: process.env.QWEN_API_KEY!,
  model: "qwen3.8-flash",
  extraBody: { enable_thinking: false },
});

// 2. 初始化底层执行器与单步路由器
const executor = await createExecutor(
  { store: new MemoryStore(), secrets: (k) => process.env[k] },
  [seedream55],
);
const router = createRouter({ executor, capabilities: [seedream55], llm });

// 3. 创建工作流引擎
const engine = createWorkflowEngine({ router, llm });

// 4. 一句话动态规划标准 WorkflowSpec JSON（0 生图费）
const planned = await engine.plan({
  intent: "根据主题先由 LLM 拆出前景与背景两句提示词，并行生成 2 张 1K 图，再融合为 16:9 电影海报",
});

if (planned.status === "ready") {
  // 直接导出给 Agent / MCP 作为标准工具
  const toolSchema = workflowToTool(planned.spec);

  // 真并发执行并监听双层事件流
  const res = await engine.run(planned.spec, {
    slots: { [planned.spec.slots[0]!.name]: "冰川极光下的钛金属机械手表" },
    onEvent: (ev) => console.log(ev.type),
  });
  console.log(res.status, res.status === "succeeded" ? res.snapshot.outputs : "");
}
```

## 自定义 / 非标准 LLM 或纯程序化实现

`BaseWorkflowLlmClient` 继承自 `@miragari/aigc-router` 的 `BaseLlmClient`，**同一个实例可同时传给 `createRouter({ llm })` 与 `createWorkflowEngine({ llm })`**：

- **接非标准 LLM / 内部 RPC**：继承 `BaseWorkflowLlmClient` 实现 `invoke(input)`（`input.prompt` 已合并系统指令与多轮对话，可直接返回 `string`、纯 JS 对象或 `LlmCompleteResponse`）；需要多模态看图时可选覆写 `invokeWithImages(input)`。
- **用纯程序 / 规则代码替代（或混合驱动）**：通过 `input.task`（`plan_workflow` / `fill_slots` / `llm_node`）按阶段或 `nodeId` 分支，0 Token 确定性返回对象。

```ts
import {
  BaseWorkflowLlmClient,
  type WorkflowLlmInvokeInput,
} from "@miragari/aigc-workflow";

class HybridRuleAndRpcLlm extends BaseWorkflowLlmClient {
  readonly name = "hybrid-rule-rpc";

  protected async invoke(input: WorkflowLlmInvokeInput) {
    // 特定节点直接走确定性程序规则，0 LLM 成本
    if (input.task?.kind === "llm_node" && input.task.nodeId === "director") {
      return {
        hero_prompt: "极简商业棚拍主视觉，柔和自然漫反射光影",
        detail_prompt: "微距材质特写，高锐度玻璃折射细节",
      };
    }
    // 其余阶段走自有内部接口
    return await callInternalLlm(input.prompt);
  }
}
```

也可使用快捷工厂 `createWorkflowLlmClient(name, fnOrHandlers)` 一行接入，或直接使用内置的 `openaiVisionLlm()`、`geminiVisionLlm()`。

## 作为 `async-exec` 的 `x-workflow` Driver 运行（统一异步控制面）

除了直接 `await engine.run()`，也可以通过 `@miragari/aigc-workflow/driver` 将任意固化或动态工作流挂载进外层 `@miragari/async-exec`，获得与单步模型完全一致的 **`submit() -> 立即返回 taskId -> get/wait/cancel`** 控制面：

- **零样板分享**：工作流包本身仍只需保存纯 `WorkflowSpec`，`workflowToCapability(spec)` 在加载时即时编译出 `CapabilityDef`；
- **`#run` / `#resume` 双场景隔离**：`#run` 只暴露干净业务槽位；`#resume` 才开放 `resumeFrom` / `onlyNodeId` / `acknowledgeUnknownNodeIds`；
- **富 UI 无损透传**：`workflowToUiSchema(spec)` 与明文 `spec` 挂在 `x-workflow-ui` / `x-workflow-spec`，经 `executor.describe()` 透传；
- **重要**：挂载 `x-workflow` 的外层 `Executor` 必须与内层执行原子生图能力的 `Executor` 分离实例，避免共享并发槽引发嵌套死锁。

```ts
import { createExecutor, MemoryStore } from "@miragari/async-exec";
import {
  createWorkflowDriver,
  registerWorkflowCapability,
} from "@miragari/aigc-workflow/driver";

// 外层控制面 Executor（与 engine 内部 router 所用的内层 Executor 保持独立）
const outerExecutor = await createExecutor({
  store: new MemoryStore(),
  drivers: [
    createWorkflowDriver({
      engine,
      onEvent: (runId, ev) => console.log(`[${runId}]`, ev.type),
    }),
  ],
});

// 一行完成 catalog 注册 + CapabilityDef 编译（含 #run / #resume 双场景）
registerWorkflowCapability(outerExecutor, engine, mySpec);

// 1. 业务调用：只传业务槽位，立即拿 taskId
const { taskId } = await outerExecutor.submit("wf.my-poster#run", {
  topic: "冰川极光下的钛金属机械手表",
});
const done = await outerExecutor.wait(taskId);

// 2. 增量续跑 / 单步调试 / 人工放行 unknown
const resumed = await outerExecutor.submit("wf.my-poster#resume", {
  topic: "冰川极光下的钛金属机械手表",
  resumeFrom: done!.remoteId!,
});
```

更多架构边界、三层契约关系与后续演进路线见 [docs/ARCHITECTURE_AND_ROADMAP.md](./docs/ARCHITECTURE_AND_ROADMAP.md)。

## 持久化存储（SQLite）

```ts
import { SqliteWorkflowStore } from "@miragari/aigc-workflow/sqlite";

const store = new SqliteWorkflowStore("./workflows.sqlite");
const engine = createWorkflowEngine({ router, llm, runStore: store });
```

## 本地交互演示（SSE 双层直播）

```bash
export ARK_API_KEY="your-ark-key"
export QWEN_API_KEY="your-dashscope-key"
npm run demo
# 访问 http://127.0.0.1:4320
```

## 导出入口

| 入口 | 说明 | 环境要求 |
| --- | --- | --- |
| `@miragari/aigc-workflow` | 核心引擎、规划器、校验器、签名缓存、AI 契约、`x-workflow` Driver、内存存储、LLM 抽象 | Node >= 20 / 浏览器 / 沙箱（零 `node:*`） |
| `@miragari/aigc-workflow/driver` | `createWorkflowDriver`、`workflowToCapability`、`createExecuteWorkflowCapability`、`registerWorkflowCapability` | Node >= 20 / 浏览器 / 沙箱（零 `node:*`） |
| `@miragari/aigc-workflow/llm` | `BaseWorkflowLlmClient`、`createWorkflowLlmClient`、`OpenAiVisionLlm`、`GeminiVisionLlm` | Node >= 20 / 浏览器 / 沙箱 |
| `@miragari/aigc-workflow/sqlite` | 基于内置 `node:sqlite` 的 `SqliteWorkflowStore` | Node >= 22.13 |

## License

[MIT](./LICENSE) © 2026 maoxinxin-xd
