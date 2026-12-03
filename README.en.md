# @miragari/aigc-workflow

> [简体中文](./README.md) · MIT License

**AI-First multi-step AIGC workflow engine** — unify **one-sentence dynamic planning / iterative editing → parallel DAG execution → content-hashed node caching & resume → `unknown` double-charge guard → portable JSON sharing → Agent / MCP tool export** on top of a single portable `WorkflowSpec` JSON format.

```text
Layer 4 · Apps / Studio / CLI / Plugins
                 │  WorkflowSpec v1 (pure JSON, zero secrets)
Layer 3 · Orchestration   @miragari/aigc-workflow  ◄── this package
                 │  Each generate node = 1 aigc-router call (or 0-LLM replay)
Layer 2 · Single-step AI  @miragari/aigc-router
                 │  Validated (capability#scenario, input)
Layer 1 · Execution Base  @miragari/async-exec + @miragari/aigc-capabilities
```

## Highlights

- **Restrained 4-node DAG**: `start`, `llm` (text or typed JSON `outputFields`, optional multimodal Vision with graceful text fallback), `generate` (powered by `@miragari/aigc-router`), and `end`.
- **Dynamic & Saved Workflows Unified**: `planWorkflow()` generates a validated `WorkflowSpec v1` JSON (with static DAG validation + auto-repair loop), and accepts `existingSpec` for conversational graph edits.
- **AI-First Manifest Contract**:
  - `meta` (`summary`, `whenToUse`, `whenNotToUse`, `examples`), `slots` (constrained `options`, media `presets`, `allowUpload` lock, `default`), `constants` (immutable internal recipe), and named `outputs`.
  - `workflowToTool(spec)` → standard Function Calling / MCP JSON Schema.
  - `workflowToUiSchema(spec)` → headless slot form schema for UIs.
  - `fillSlots()` / `runByIntent()` → natural language slot filling with structured `need_input` prompts at zero generation cost.
  - `WorkflowCatalog` → compact catalog prompt for progressive disclosure.
- **Production Safety**:
  - **Content-hashed node signatures**: display-only metadata (`ui`, `title`) never busts cache; editing a downstream node reuses all unchanged upstream results.
  - **`unknown` submission guard**: if an upstream call returns `unknown`, the workflow halts immediately, preserves `taskId` and `submissionUncertain`, and blocks accidental retries unless explicitly acknowledged via `acknowledgeUnknownNodeIds`.
  - **Two-level freezing**: semantic specs stay portable across model upgrades and vendors; individual nodes can also be pinned via `pinNodeFromSnapshot()` for deterministic zero-LLM `replay()`.
  - **Dual-layer event stream**: live DAG node status plus nested `aigc-router` reasoning, compilation, and repair events.
- **Runtime Agnostic**: main entry `.` and `./llm` have **zero `node:*` imports** (Node 20+, browsers, sandboxes); SQLite persistence lives in `@miragari/aigc-workflow/sqlite` (Node 22.13+ built-in `node:sqlite`).

## Install

```bash
npm install @miragari/aigc-workflow @miragari/aigc-router @miragari/async-exec @miragari/aigc-capabilities
```

## Quick Start

```ts
import { createExecutor, MemoryStore } from "@miragari/async-exec";
import { seedream55 } from "@miragari/aigc-capabilities";
import { createRouter } from "@miragari/aigc-router";
import {
  createWorkflowEngine,
  openaiVisionLlm,
  workflowToTool,
} from "@miragari/aigc-workflow";

const llm = openaiVisionLlm({
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: process.env.QWEN_API_KEY!,
  model: "qwen3.8-flash",
});

const executor = await createExecutor(
  { store: new MemoryStore(), secrets: (k) => process.env[k] },
  [seedream55],
);
const router = createRouter({ executor, capabilities: [seedream55], llm });
const engine = createWorkflowEngine({ router, llm });

const planned = await engine.plan({
  intent:
    "Split a topic into foreground and lighting prompts via an LLM node, generate 2 images in parallel, then merge them into a 16:9 poster.",
});

if (planned.status === "ready") {
  const tool = workflowToTool(planned.spec);
  const res = await engine.run(planned.spec, {
    slots: { [planned.spec.slots[0]!.name]: "A titanium mechanical watch under aurora" },
    onEvent: (ev) => console.log(ev.type),
  });
  console.log(tool.name, res.status);
}
```

## Custom, Non-Standard, or Programmatic LLM Clients

`BaseWorkflowLlmClient` extends `@miragari/aigc-router`'s `BaseLlmClient`, so **one instance works for both `createRouter` and `createWorkflowEngine`**:

```ts
import {
  BaseWorkflowLlmClient,
  type WorkflowLlmInvokeInput,
} from "@miragari/aigc-workflow";

class ProgrammaticOrRpcClient extends BaseWorkflowLlmClient {
  readonly name = "programmatic-or-rpc";

  protected async invoke(input: WorkflowLlmInvokeInput) {
    // Route specific workflow nodes to deterministic code with zero LLM cost
    if (input.task?.kind === "llm_node" && input.task.nodeId === "director") {
      return { hero_prompt: "Minimalist studio lighting...", detail_prompt: "Macro lens detail..." };
    }
    return await callCustomRpc(input.prompt);
  }
}
```

Override `invokeWithImages(input)` to enable multimodal vision (`supportsVision` automatically becomes `true`), or use `createWorkflowLlmClient()`, `openaiVisionLlm()`, and `geminiVisionLlm()`.

## Running as an `async-exec` `x-workflow` Driver

You can mount saved or dynamic workflows onto an outer `@miragari/async-exec` Executor via `@miragari/aigc-workflow/driver` to expose a unified **`submit() -> instant taskId -> get/wait/cancel`** control plane:

- `workflowToCapability(spec)` compiles pure `WorkflowSpec` JSON into a `CapabilityDef` at registration time with zero boilerplate stored in shared workflow files.
- Clean `#run` (business slots only) vs `#resume` (`resumeFrom`, `onlyNodeId`, `acknowledgeUnknownNodeIds`) dual-scenario isolation.
- Rich UI metadata (`x-workflow-ui`) and plaintext spec (`x-workflow-spec`) pass through `executor.describe()` via `CapabilityCard.extensions`.
- Always use a dedicated outer `Executor` instance isolated from the inner atomic-capability `Executor` used by `aigc-router` to avoid concurrency slot deadlocks.

See [docs/ARCHITECTURE_AND_ROADMAP.md](./docs/ARCHITECTURE_AND_ROADMAP.md) for architecture details and the roadmap.

## Entry Points

| Entry | Description | Runtime |
| --- | --- | --- |
| `@miragari/aigc-workflow` | Core engine, planner, validator, signature cache, AI contracts, `x-workflow` driver, memory store, LLM base | Node >= 20 / Browser / Sandbox (zero `node:*`) |
| `@miragari/aigc-workflow/driver` | `createWorkflowDriver`, `workflowToCapability`, `createExecuteWorkflowCapability`, `registerWorkflowCapability` | Node >= 20 / Browser / Sandbox (zero `node:*`) |
| `@miragari/aigc-workflow/llm` | `BaseWorkflowLlmClient`, `createWorkflowLlmClient`, `OpenAiVisionLlm`, `GeminiVisionLlm` | Node >= 20 / Browser / Sandbox |
| `@miragari/aigc-workflow/sqlite` | `SqliteWorkflowStore` powered by built-in `node:sqlite` | Node >= 22.13 |

## License

[MIT](./LICENSE) © 2026 maoxinxin-xd
