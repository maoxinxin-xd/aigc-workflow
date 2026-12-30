# AGENTS.md — `@miragari/aigc-workflow`

本文件供人类与 AI 协作者维护和扩展 `@miragari/aigc-workflow` 时遵循。

## 架构边界（不可打破）

1. **只做编排层**：单步能力路由、参数编译、强校验自修归 `@miragari/aigc-router`；异步任务状态机与厂商 HTTP 协议归 `@miragari/async-exec` 与 `@miragari/aigc-capabilities`。本仓库不重复实现单步参数校验或厂商协议细节。
2. **主入口零 `node:*` 依赖**：除专用子入口 `src/sqlite-store.ts`（`./sqlite`）、`src/pg-store.ts`（`./pg`）与 `src/bundle.ts`（`./bundle`）外，`src/` 下任何文件禁止引入 `node:*` 模块，确保主包 `.`、`./driver` 和 `./llm` 可在 Node 20+、浏览器与插件沙箱三端运行。
3. **节点类型保持克制**：仅支持 `start`、`llm`、`generate`、`end` 4 种节点，不引入 `condition` / `loop` / `transform` 编程节点；一变多并行生成通过 `llm(mode="json", outputFields)` + 并行 `generate` 表达。
4. **`unknown` 熔断不可绕过**：任何节点出现 `status === "unknown"` 或 `submissionUncertain === true` 时，必须立即中止并保留 `taskId`，在调用方未显式传入 `acknowledgeUnknownNodeIds` 前绝不允许静默重试。
5. **展示字段与执行签名隔离**：`ui`、`title`、`meta.name`、`meta.summary`、`description` 等纯展示字段绝不可进入 `computeNodeSignatures()` 哈希计算。
6. **开源卫生红线**：严禁在代码、demo 或测试中硬编码内网 IP、公司代理域名、API Key 或真实凭据；`demo/` 配置仅通过环境变量读取。

## 验证命令

提交或发版前必须全部通过：

```bash
npm run typecheck
npm test
npm run build
npm pack --dry-run
```
