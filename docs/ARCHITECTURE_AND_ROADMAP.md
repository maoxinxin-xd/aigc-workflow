# 架构现状与演进路线（Architecture & Roadmap）

本文档记录 `@miragari/aigc-workflow` 当前已落地的架构形态、关键边界约定以及后续迭代计划。

---

## 一、当前形态（Current State）

### 1. 整体定位与分层

`@miragari/aigc-workflow` 是 `@miragari` AI-First AIGC 栈的 **Layer 3 编排层**，现已支持两种集成姿态：
1. **嵌入式编排 SDK**：直接调用 `createWorkflowEngine()` 的 `plan / fillSlots / run / runByIntent / getRun`。
2. **`async-exec` 的 `x-workflow` Driver（统一异步控制面）**：将工作流作为标准异步能力挂载进外层 `@miragari/async-exec`，对外统一为 `submit() -> 立即返回 taskId -> get/wait/cancel`。

```mermaid
flowchart TB
  Caller["调用方 (Web / CLI / Agent / MCP / 业务后端)"]

  subgraph Outer["外层控制面（可选：统一 async-exec 形态）"]
    E1["外层 async-exec Executor\nAjv 校验 · 持久化 · 状态机 · 轮询 · 取消 · 错误目录"]
    D_WF["x-workflow Driver (src/driver.ts)\nsubmit() -> 前置校验 + 后台启动，返 runId 作 remoteId\npoll(runId) -> 查快照算 progress 0..1 / 终态产物\ncancel(runId) -> AbortController 优雅中止"]
  end

  subgraph L3["Layer 3 · @miragari/aigc-workflow (编排内核)"]
    Contract["AI Contract (src/ai-contract.ts)\nWorkflowCatalog · workflowToTool · workflowToUiSchema · fillSlots"]
    Planner["Planner (src/planner.ts)\n动态规划 · 对话改流 · 校验自修闭环"]
    Validator["Validator (src/validator.ts)\nKahn 判环 · 祖先可达 · 引用校验 · 槽位校验"]
    Sig["Signature & Reconcile (src/signature.ts)\n内容哈希缓存 · 展示隔离 · unknown 防双扣拦截"]
    Runner["DAG Runner (src/runner.ts)\n拓扑并发调度 · 双层事件流 · pinNodeFromSnapshot"]
    RunStore[("WorkflowRunStore\nMemory / node:sqlite / 自定义 PG·Redis")]
  end

  subgraph L2["Layer 2 · @miragari/aigc-router"]
    Router["单步路由 · 参数编译 · 自修校验 · replay"]
  end

  subgraph Inner["内层执行层（独立 Executor 实例）"]
    E2["内层 async-exec Executor\nhttp / x-cindy-media 等原子 Driver"]
    Caps[("aigc-capabilities\nSeedream / Kling / Seedance / Gemini ...")]
  end

  Caller -->|"统一异步任务 API"| E1
  Caller -->|"或直接调用 SDK"| Planner
  Caller -->|"或直接调用 SDK"| Runner
  E1 --> D_WF --> Runner
  Planner <--> Validator
  Runner --> Validator
  Runner --> Sig
  Runner <--> RunStore
  Runner -->|"generate 节点"| Router --> E2
  Caps --> E2
```

### 2. 核心设计决策与边界约定

#### (1) 三份契约的单向派生关系（不冗余、不黑盒）

工作流分享格式采用**明文可读、可二创（Remix）**原则，不要求黑盒加密，三层契约严格单向派生：

- **可分享工作流包（Source of Truth）**：纯 `WorkflowSpec` v1 JSON（零 `async-exec` 调度样板、零密钥）。
- **Ability Schema（`CapabilityDef`）**：**运行时内存编译产物**，由 `workflowToCapability(spec)` 即时生成供 `async-exec` 注册使用，不手写、不作为分享格式落盘。
- **对外调用名片（Public Interface）**：
  - `executor.describe()` 自动剥离 `execution / completion / policy / secrets`，只给 Agent / 调用方看干净的 `inputSchema`、`outputSchema` 与 `errors`；
  - 富 UI 表单定义（`workflowToUiSchema`）与明文 `WorkflowSpec` 挂在 `x-workflow-ui` / `x-workflow-meta` / `x-workflow-spec` 扩展字段中，经 `CapabilityCard.extensions` 无损透传。

#### (2) `#run` / `#resume` 双场景隔离

`workflowToCapability(spec)` 和 `createExecuteWorkflowCapability()` 通过 `async-exec` 原生 `scenarios` 严格隔离业务入参与运维恢复参数：

- **`<id>#run`**：只暴露干净的业务 `slots`，Ajv 校验阶段直接拒绝 `resumeFrom` 等内部控制字段。
- **`<id>#resume`**：额外要求 `resumeFrom`（上一次运行的 `runId` / `task.remoteId`），并开放可选 `onlyNodeId`（单步调试）与 `acknowledgeUnknownNodeIds`（防双扣人工放行）。

#### (3) 安全与可靠性红线

- **内外双 `Executor` 必须隔离**：`async-exec` 的全局 `maxConcurrency` 槽位在任务到达终态（`finish()`）前不会释放；若外层 `x-workflow` 与内层原子生图任务共用同一个 `Executor` 实例，高并发下会产生嵌套槽位死锁，因此必须使用独立实例。
- **禁止外层自动重试整条流**：`workflowToCapability` 强制 `policy.idempotent: false`、`policy.maxSubmitAttempts: 1`，局部恢复完全交由内层签名缓存与 `#resume`。
- **`unknown` 防双扣透传**：底层或工作流进入 `unknown` 状态时，`x-workflow` 错误目录规则（`workflow-unknown-guard`）将其标注为 `nextAction: "ask_user"`、`retryable: false`。
- **孤儿 `running` 快照保护**：默认 `treatOrphanRunningAsUnknown: true`——若进程崩溃重启后 `WorkflowRunStore` 中仍有旧 `running` 快照但当前进程无活跃句柄，外层 `poll()` 会立即将其升级为 `status: "unknown"`（`WORKFLOW_ORPHANED`），避免傻等到 `deadlineMs` 超时。
- **零重框架与三端可移植**：已彻底移除早期第三方工作流/画布库依赖；主入口 `.`、`./llm`、`./driver` 均零 `node:*` 依赖（仅 `./sqlite` 使用 Node 22.13+ 原生 `node:sqlite`）；`WorkflowSpec.ui` 保留可选坐标元数据且与签名哈希隔离。

### 3. 当前已实现模块清单

| 模块 | 路径 | 说明 |
| --- | --- | --- |
| 协议与类型 | `src/types.ts` | `WorkflowSpec` v1（`start`/`llm`/`generate`/`end`）、槽位、预设、快照、事件流类型 |
| 静态校验 | `src/validator.ts` | Kahn 判环、祖先可达性、引用语法、`slots` / `presets` 校验 |
| 引用与签名缓存 | `src/refs.ts`、`src/signature.ts` | 模板插值、内容哈希缓存（隔离展示字段）、快照对账 |
| 并发 DAG 引擎 | `src/runner.ts` | 拓扑并发调度、双层事件流、`unknown` 熔断、`pinNodeFromSnapshot` |
| 动态规划器 | `src/planner.ts` | 自然语言规划 / 多轮改流 + 校验自修闭环 |
| AI 契约 | `src/ai-contract.ts` | `WorkflowCatalog`、`workflowToTool`、`workflowToUiSchema`、`fillSlots` |
| **`x-workflow` Driver** | **`src/driver.ts`** | **`createWorkflowDriver`、`workflowToCapability`、`createExecuteWorkflowCapability`、`registerWorkflowCapability`（`#run`/`#resume` 双场景）** |
| LLM 抽象 | `src/llm/*` | `BaseWorkflowLlmClient`（兼容 `aigc-router`）、程序化规则分支、OpenAI / Gemini Vision |
| 持久化与 Demo | `src/store.ts`、`src/sqlite-store.ts`、`demo/*` | Memory / `node:sqlite` 存储 + SSE 交互演示服务 |

---

## 二、未来演进路线（Roadmap）

### P0 · 可打包、可分享的工作流包（`@miragari/aigc-workflow/bundle`）

目标：让任意 `WorkflowSpec` 脱离原开发环境，打包成自包含的明文文件夹/归档包发给别人直接运行和二创。

```text
poster-maker/
├── workflow.json     # 纯 WorkflowSpec v1（明文可读、可 Remix）
└── assets/           # slot.presets / constants 引用的本地参考图（相对路径 "./assets/xxx.png"）
```

计划交付：
1. **相对路径资产解析器**：`loadWorkflowBundle(dir, { assetResolver })` 自动将 `slot.presets` / `constants` 中的 `./assets/...` 解析为当前环境可读的 URL / Data URL / 自定义 `AssetStore` 地址；配套 `packWorkflowBundle()` 导出。
2. **`pinned` 节点跨环境兼容策略**：当作者 `pin` 了某个特定 `capabilityId`（如某厂商生图模型），而目标宿主未注册该能力时，支持可配置策略：
   - 默认自动降级（fallback）：剥离不可用的 `pinned` 配置，回退到 `aigc-router` 按语义 `prompt` 动态选型，并在运行事件中发出降级提示；
   - 严格模式（`strictPin: true`）：加载或校验阶段直接报错并列出缺失的 `capabilityId` 清单。
3. **包依赖摘要（`inspectBundleDependencies`）**：静态扫描工作流所需的媒体能力类型（`image`/`video`/`audio`）、`pinned` 能力列表与外部资产清单。

### P1 · Demo 接入 `x-workflow` 异步任务形态

目标：在 `demo/server.ts` 中实战验证外层/内层双 `Executor` 隔离及统一任务控制面。

计划交付：
1. 新增标准异步接口：`POST /api/tasks`（立刻返回 `taskId`）、`GET /api/tasks/:id`（轮询进度与结果）、`POST /api/tasks/:id/cancel`（中止运行）、`POST /api/tasks/:id/resume`（走 `#resume` 场景增量续跑 / `onlyNodeId` / 放行 `unknown`）。
2. 结合 `createWorkflowDriver({ onEvent })` 提供按 `runId`（`task.remoteId`）订阅的旁路 SSE 实时进度流。

### P2 · 生产级崩溃恢复与高并发部署支持

目标：补齐从单机 SDK 迈向多实例线上服务的最后几块拼图。

计划交付：
1. **重启自动接管在途底层 `taskId`**：当进程重启后发现某 `generate` 节点仍停在 `running` 且记录了底层 `async-exec` `taskId` 时，提供可选恢复器自动 `attach` 到内层 `executor.wait(taskId)` 等待其完成后继续推进下游 DAG（而非一律转人工 `unknown`）。
2. **分布式存储与资产转存参考实现**：补充基于 PostgreSQL / Redis 的 `WorkflowRunStore` 适配器，以及 OSS / S3 `AssetStore` 参考实现（避免大体积 Base64 产物进入快照 JSON）。
3. **队列化 Worker 接入范式**：提供基于 BullMQ / Redis Streams 将 `WorkflowSpec` 任务分发给多 Worker + 失败按 `resumeFrom` 续跑的部署示例文档。

### P3 · 可视化画布生态对接（按需）

- 复用当前已与节点签名隔离的 `WorkflowSpec.ui`（`positions` / `viewport`），按需提供与 React Flow / FlowGram 等前端画布的双向转换适配器（保持核心包零 UI 框架依赖）。
