# @miragari/aigc-workflow

> [English](./README.en.md) · MIT License

**AI-First 多步 AIGC 工作流编排引擎** —— 用同一份纯 JSON `WorkflowSpec` 统一打通 **一句话动态规划 / 对话改流 → 基于 `@miragari/async-exec` 的统一异步任务控制面 → DAG 真并发执行 → 节点签名缓存与断点续跑 → `unknown` 防双扣熔断 → 一键固化分享 → Agent / MCP 工具暴露**。

它是 `@miragari` AI-First AIGC 生态的编排层，所有工作流执行均统一收口至 `@miragari/async-exec`（`x-workflow` Driver）：

```text
Layer 4 · 应用层（画布 / CLI / 分享库 / 插件）
                 │  submit() -> taskId -> get / wait / cancel + subscribe()
Layer 3 · 编排层  @miragari/aigc-workflow  ◄── 本包（内置独立外层 async-exec Executor + x-workflow Driver）
                 │  每个 generate 节点 = 1 次单步路由调用（或 0 LLM 成本 replay）
Layer 2 · 路由层  @miragari/aigc-router
                 │  校验后的标准化 (capability#scenario, input)
Layer 1 · 执行层  @miragari/async-exec (独立内层 Executor) + @miragari/aigc-capabilities
```

## 核心特性

- **统一 `async-exec` 异步控制面**：`createWorkflowEngine()` 内置独立的外层 `Executor`（自动与内层原子能力 `Executor` 隔离防死锁），所有固化或动态工作流一律经 `submit()` / `submitByIntent()` 立即返回 `taskId` 与 `runId`，支持 `getTask()`、`listTasks()`、`waitTask()`、`cancelTask()` 与无损回放的旁路 `subscribe()` 事件流。
- **克制的 4 节点 DAG**：仅包含 `start`、`llm`（纯文本 / 命名 JSON 字段，支持多模态 Vision 看图与优雅降级）、`generate`（联动 `@miragari/aigc-router`）、`end`，拒绝复杂编程画布失控。
- **动态与固化合一**：`planWorkflow()` 输出的直接就是标准 `WorkflowSpec` JSON（内置静态 DAG 强校验 + 报错自动回喂自修闭环）；传入 `existingSpec` 即可多轮对话改流。
- **AI-First 对外契约（一鱼四吃）**：
  - `meta`（`summary`、`whenToUse`、`whenNotToUse`、`examples`）+ `slots`（受限 `options`、预设素材 `presets`、`allowUpload` 锁预设、`default`）+ `constants`（内部固定配方，调用方不可覆盖）+ `outputs`（命名产出）。
  - `engine.registerWorkflow(spec)` / `workflowToCapability(spec)`：运行时编译为 `#run`（纯业务槽位）与 `#resume`（续跑/单步/放行）双场景 `CapabilityDef`，经 `engine.executor.describe()` 透传 `x-workflow-ui` 与明文 `x-workflow-spec`。
  - `workflowToTool(spec)` / `workflowToUiSchema(spec)`：零胶水生成 Function Calling / MCP Tool Schema 与前端表单 Schema。
  - `fillSlots()` / `submitByIntent()`：自然语言自动填槽 + 缺必填项 0 提交、0 生图费返回 `need_input` 追问。
  - `WorkflowCatalog`：渐进式目录，100 个工作流也不撑爆主 Agent 上下文。
- **生产级执行保障**：
  - **节点内容签名缓存**：剥离 `ui` 坐标与 `title`，改动下游时上游自动命中缓存跳过重跑。
  - **`unknown` 防双扣熔断**：任何节点遇到底层 `async-exec` 返回 `unknown` 或进程重启遗留孤儿 `running` 快照，立刻熔断并透传 `nextAction: "ask_user"`，拒绝静默重试（除非显式传 `acknowledgeUnknownNodeIds`）。
  - **两级固化**：默认语义级固化（永不过时，换厂商也能自动路由），也可对调好的节点调用 `pinNodeFromSnapshot()` 锁成 0 LLM 成本确定性 `replay`。
  - **双层实时事件流**：外层 DAG 节点状态 + 内层 `aigc-router` 思考/编译/自修事件经 `subscribe(taskId)` 无损缓冲回放。
- **三端运行 + 可插拔持久化**：主入口 `.`、`./driver` 与 `./llm` **零 `node:*` 依赖**（Node 20+ / 浏览器 / 插件沙箱通用）；持久化 `SqliteWorkflowStore` 独立提供在 `@miragari/aigc-workflow/sqlite`（需 Node 22.13+ 内置 `node:sqlite`）。

## 安装

```bash
npm install @miragari/aigc-workflow @miragari/aigc-router @miragari/async-exec @miragari/aigc-capabilities
```

### GitHub 快速通道

```bash
pnpm add "@miragari/aigc-workflow@github:maoxinxin-xd/aigc-workflow#dist"
```

每次推送到 `main` 后，GitHub Actions 会跑完发布前检查，把编译好的包推到 [`dist`](https://github.com/maoxinxin-xd/aigc-workflow/tree/dist)。检查失败时保留上次成功的构建。依赖仍按上方说明安装。锁文件会固定构建提交，如需升级请显式更新依赖并提交锁文件。包内 `package.json` 的 `gitHead` 标明源码提交。npm 正式版独立发布。

## 快速开始

```ts
import { createExecutor, MemoryStore } from "@miragari/async-exec";
import { seedream55 } from "@miragari/aigc-capabilities";
import { createRouter } from "@miragari/aigc-router";
import {
  createWorkflowEngine,
  openaiVisionLlm,
} from "@miragari/aigc-workflow";

// 1. 一份 LLM 客户端，Router 与 Workflow 全栈共用
const llm = openaiVisionLlm({
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: process.env.QWEN_API_KEY!,
  model: "qwen3.8-flash",
  extraBody: { enable_thinking: false },
});

// 2. 初始化内层原子能力执行器与单步路由器
const innerExecutor = await createExecutor(
  { store: new MemoryStore(), secrets: (k) => process.env[k] },
  [seedream55],
);
const router = createRouter({ executor: innerExecutor, capabilities: [seedream55], llm });

// 3. 创建工作流引擎（内部自带独立外层 async-exec Executor + x-workflow Driver）
const engine = createWorkflowEngine({ router, llm });

// 4. 一句话动态规划标准 WorkflowSpec JSON（0 生图费）
const planned = await engine.plan({
  intent: "根据主题先由 LLM 拆出前景与背景两句提示词，并行生成 2 张 1K 图，再融合为 16:9 电影海报",
});

if (planned.status === "ready") {
  // 注册为标准 async-exec 双场景能力（#run / #resume），直接向 Agent / UI 暴露名片
  const cap = engine.registerWorkflow(planned.spec);
  console.log("对外能力名片:", engine.executor.describe(`${cap.id}#run`));

  // 统一经 async-exec 提交：立即返回 taskId 与 runId，并可通过 onEvent 或 subscribe() 接收双层实时事件
  const { taskId, runId, address } = await engine.submit(planned.spec.meta.id, {
    slots: { [planned.spec.slots[0]!.name]: "冰川极光下的钛金属机械手表" },
    onEvent: (ev) => console.log("[workflow]", ev.type),
  });
  console.log("已提交任务:", { taskId, runId, address });

  // 等待任务完成（也可在任意时刻用 engine.getTask(taskId) 轮询或 engine.cancelTask(taskId) 优雅中止）
  const done = await engine.waitTask(taskId);
  console.log("任务状态:", done?.task.status, "最终成品:", done?.snapshot?.outputs);

  // 增量续跑：传入上一次 runId 自动走 #resume 场景并复用未变更节点缓存
  const resumed = await engine.submit(planned.spec.meta.id, {
    slots: { [planned.spec.slots[0]!.name]: "冰川极光下的钛金属机械手表" },
    resumeFrom: runId,
  });
  await engine.waitTask(resumed.taskId);
}

engine.stop();
innerExecutor.stop();
```

## 自定义 / 非标准 / 程序化 LLM 接入

`BaseWorkflowLlmClient` 继承自 `@miragari/aigc-router` 的 `BaseLlmClient`，**一个实例可同时服务 `createRouter` 与 `createWorkflowEngine`**：

- **接私有网关 / 非标准 RPC / 无标准 SDK**：继承 `BaseWorkflowLlmClient` 并实现 `invoke(input)`；如需支持多模态看图，可选覆写 `invokeWithImages(input)`。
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

## 高级用法：直接操作 `engine.executor` 或挂载到自定义外层 `Executor`

1. **直接使用内置 `engine.executor`**：
   - `engine.registerWorkflow(spec)` 会将固化工作流自动编译为 `wf.<id>#run` / `#resume` 注册到 `engine.executor`，同时默认内置了动态元能力 `wf.execute#run` / `#resume`。
   - 可直接调用 `engine.executor.submit("wf.my-poster#run", { topic: "..." })`、`engine.executor.describe(...)`、`engine.executor.listCapabilities()`、`engine.executor.cancel(taskId)`，并通过 `engine.subscribe(taskId, listener)` 订阅旁路双层实时事件（默认 `replay: true`，不丢首帧）。
2. **挂载到宿主自建的外层 `Executor`**（经 `@miragari/aigc-workflow/driver`）：
   - 如需把工作流与宿主的其它自定义 `x-*` 能力放进同一个外层 `Executor`，可通过 `createWorkflowDriver({ engine, onEvent })`、`workflowToCapability(spec)`、`createExecuteWorkflowCapability()` 与 `registerWorkflowCapability()` 自由组装。
   - **重要**：挂载 `x-workflow` 的外层 `Executor` 必须与内层 `router` 所用原子执行器分离实例，避免共享并发槽引发嵌套死锁。

更多架构边界、三层契约关系与后续演进路线见 [docs/ARCHITECTURE_AND_ROADMAP.md](./docs/ARCHITECTURE_AND_ROADMAP.md)。

## 可打包、可分享的工作流包（`@miragari/aigc-workflow/bundle`）

将任意 `WorkflowSpec` 及其参考素材打包为明文可读、可二创（Remix）的自包含目录（`workflow.json + assets/`），在另一台环境开箱加载运行：

```ts
import {
  inspectBundleDir,
  loadWorkflowBundle,
  packWorkflowBundle,
} from "@miragari/aigc-workflow/bundle";

// 1. 导出分享包（Data URL / 本地文件自动按 SHA-256 去重写入 assets/，重写为 "./assets/..."）
await packWorkflowBundle(mySpec, "./poster-maker", {
  downloadRemoteAssets: true, // 可选：把远端 http(s) 参考图一并拉取离线打包
});

// 2. 静态检查依赖（媒体模态、Vision、pinned 能力清单与缺失文件）
const summary = await inspectBundleDir("./poster-maker");
console.log(summary.dependencies.mediaKinds, summary.dependencies.pinnedCapabilities);

// 3. 加载到目标宿主：自动解析相对资产，并兼容缺失的 pinned 能力（默认自动降级，strictPin: true 则严格报错）
const loaded = await loadWorkflowBundle("./poster-maker", {
  availableCapabilities: router.catalog,
  // 可选：把本地 ./assets/... 转存到 OSS/COS；省略则默认转为 Data URL 开箱运行
  assetResolver: async ({ relativePath, readBytes, mimeType }) =>
    uploadToOss(relativePath, await readBytes(), mimeType),
});
engine.registerWorkflow(loaded.spec);
```

> 运行期同样受保护：`createWorkflowEngine({ router, llm, strictPin: false })` 遇到当前环境未注册的 `pinned` 能力时，默认自动降级回退到 `router.run()` 并发出 `node_pin_fallback` 事件；设置 `strictPin: true` 则严格失败（`PINNED_CAPABILITY_MISSING`）。

## 持久化存储（SQLite）

```ts
import { SqliteWorkflowStore } from "@miragari/aigc-workflow/sqlite";

const store = new SqliteWorkflowStore("./workflows.sqlite");
const engine = createWorkflowEngine({ router, llm, runStore: store });
```

如需把外层 `async-exec` 任务表一并持久化，可通过 `taskStore` 传入独立的 `@miragari/async-exec/sqlite` 或 `@miragari/async-exec/pg` 存储实例（注意不要与内层原子 `Executor` 共用同一个 `Store` 实例）。

## 本地交互演示（统一 `async-exec` 控制面 + 旁路 SSE）

```bash
export ARK_API_KEY="your-ark-key"
export QWEN_API_KEY="your-dashscope-key"
npm run demo
# 访问 http://127.0.0.1:4320
```

Demo 已全面基于外层 `async-exec` 控制面运行，暴露标准任务接口：`POST /api/tasks`、`GET /api/tasks`、`GET /api/tasks/:id`、`GET /api/tasks/:id/stream`（无损回放旁路 SSE）、`POST /api/tasks/:id/cancel`、`POST /api/tasks/:id/resume`。

## 导出入口

| 入口 | 说明 | 环境要求 |
| --- | --- | --- |
| `@miragari/aigc-workflow` | 统一引擎（内置外层 `async-exec` 控制面）、规划器、校验器、签名缓存、AI 契约、`x-workflow` Driver、内存存储、LLM 抽象 | Node >= 20 / 浏览器 / 沙箱（零 `node:*`） |
| `@miragari/aigc-workflow/driver` | `createWorkflowDriver`、`workflowToCapability`、`createExecuteWorkflowCapability`、`registerWorkflowCapability`、`defaultWorkflowCapabilityId` | Node >= 20 / 浏览器 / 沙箱（零 `node:*`） |
| `@miragari/aigc-workflow/bundle` | `packWorkflowBundle`、`loadWorkflowBundle`、`inspectBundleDir`、`inspectBundleDependencies`、`reconcilePinnedNodes` | Node >= 20 |
| `@miragari/aigc-workflow/llm` | `BaseWorkflowLlmClient`、`createWorkflowLlmClient`、`OpenAiVisionLlm`、`GeminiVisionLlm` | Node >= 20 / 浏览器 / 沙箱 |
| `@miragari/aigc-workflow/sqlite` | 基于内置 `node:sqlite` 的 `SqliteWorkflowStore` | Node >= 22.13 |

## License

[MIT](./LICENSE) © 2026 maoxinxin-xd
