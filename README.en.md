# @miragari/aigc-workflow

> [简体中文](./README.md) · MIT License

**AI-First multi-step AIGC workflow engine** — unify **one-sentence dynamic planning / iterative editing → unified `@miragari/async-exec` task control plane → parallel DAG execution → content-hashed node caching & resume → `unknown` double-charge guard → portable JSON sharing → Agent / MCP tool export** on top of a single portable `WorkflowSpec` JSON format.

All workflow executions are unified under `@miragari/async-exec` (`x-workflow` driver):

```text
Layer 4 · Apps / Studio / CLI / Plugins
                 │  submit() -> taskId -> get / wait / cancel + subscribe()
Layer 3 · Orchestration   @miragari/aigc-workflow  ◄── this package (built-in isolated outer async-exec Executor)
                 │  Each generate node = 1 aigc-router call (or 0-LLM replay)
Layer 2 · Single-step AI  @miragari/aigc-router
                 │  Validated (capability#scenario, input)
Layer 1 · Execution Base  @miragari/async-exec (inner Executor) + @miragari/aigc-capabilities
```

## Highlights

- **Unified `async-exec` Control Plane**: `createWorkflowEngine()` embeds an isolated outer `@miragari/async-exec` `Executor` (automatically separated from the inner atomic-capability `Executor` to prevent nested concurrency deadlocks). Both saved and dynamic workflows execute via `submit()` / `submitByIntent()` → instant `taskId` & `runId` → `getTask()` / `listTasks()` / `waitTask()` / `cancelTask()` and replay-safe side-channel `subscribe()` events.
- **Restrained 4-node DAG**: `start`, `llm` (text or typed JSON `outputFields`, optional multimodal Vision with graceful text fallback), `generate` (powered by `@miragari/aigc-router`), and `end`.
- **Dynamic & Saved Workflows Unified**: `planWorkflow()` generates a validated `WorkflowSpec v1` JSON (with static DAG validation + auto-repair loop), and accepts `existingSpec` for conversational graph edits.
- **AI-First Manifest Contract**:
  - `meta` (`summary`, `whenToUse`, `whenNotToUse`, `examples`), `slots` (constrained `options`, media `presets`, `allowUpload` lock, `default`), `constants` (immutable internal recipe), and named `outputs`.
  - `engine.registerWorkflow(spec)` / `workflowToCapability(spec)` → compiles pure `WorkflowSpec` JSON into dual-scenario `#run` (business slots only) and `#resume` (`resumeFrom` / `onlyNodeId` / `acknowledgeUnknownNodeIds`) `CapabilityDef`s with `x-workflow-ui` and plaintext `x-workflow-spec` passed through `executor.describe()`.
  - `workflowToTool(spec)` / `workflowToUiSchema(spec)` → standard Function Calling / MCP JSON Schema and headless UI form schema.
  - `fillSlots()` / `submitByIntent()` → natural language slot filling with structured `need_input` prompts at zero submission / generation cost.
  - `WorkflowCatalog` → compact catalog prompt for progressive disclosure.
- **Production Safety**:
  - **Content-hashed node signatures**: display-only metadata (`ui`, `title`) never busts cache; editing a downstream node reuses all unchanged upstream results.
  - **`unknown` submission guard**: if an upstream call returns `unknown` or an orphaned `running` snapshot is detected after restart, the workflow halts immediately with `nextAction: "ask_user"` and blocks accidental retries unless explicitly acknowledged via `acknowledgeUnknownNodeIds`.
  - **Two-level freezing**: semantic specs stay portable across model upgrades and vendors; individual nodes can also be pinned via `pinNodeFromSnapshot()` for deterministic zero-LLM `replay()`.
  - **Dual-layer event stream**: live DAG node status plus nested `aigc-router` reasoning, compilation, and repair events buffered for replay-safe `subscribe(taskId)`.
- **Runtime Agnostic**: main entry `.`, `./driver`, and `./llm` have **zero `node:*` imports** (Node 20+, browsers, sandboxes); SQLite persistence lives in `@miragari/aigc-workflow/sqlite` (Node 22.13+ built-in `node:sqlite`).

## Install

```bash
npm install @miragari/aigc-workflow @miragari/aigc-router @miragari/async-exec @miragari/aigc-capabilities
```

### GitHub builds

```bash
pnpm add "@miragari/aigc-workflow@github:maoxinxin-xd/aigc-workflow#dist"
```

After each push to `main`, GitHub Actions runs the release checks and publishes the compiled package to [`dist`](https://github.com/maoxinxin-xd/aigc-workflow/tree/dist). Failed checks leave the previous build in place. Install peer dependencies as described above. Update the dependency explicitly and commit the lockfile to pick up a newer build. The package’s `gitHead` identifies its source commit. Stable npm releases remain independent.

## Quick Start

```ts
import { createExecutor, MemoryStore } from "@miragari/async-exec";
import { seedream55 } from "@miragari/aigc-capabilities";
import { createRouter } from "@miragari/aigc-router";
import {
  createWorkflowEngine,
  openaiVisionLlm,
} from "@miragari/aigc-workflow";

const llm = openaiVisionLlm({
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: process.env.QWEN_API_KEY!,
  model: "qwen3.8-flash",
});

// Inner Executor for atomic AIGC capabilities (isolated from workflow outer Executor)
const innerExecutor = await createExecutor(
  { store: new MemoryStore(), secrets: (k) => process.env[k] },
  [seedream55],
);
const router = createRouter({ executor: innerExecutor, capabilities: [seedream55], llm });
const engine = createWorkflowEngine({ router, llm });

const planned = await engine.plan({
  intent:
    "Split a topic into foreground and lighting prompts via an LLM node, generate 2 images in parallel, then merge them into a 16:9 poster.",
});

if (planned.status === "ready") {
  const cap = engine.registerWorkflow(planned.spec);
  console.log("Public card:", engine.executor.describe(`${cap.id}#run`));

  const { taskId, runId } = await engine.submit(planned.spec.meta.id, {
    slots: { [planned.spec.slots[0]!.name]: "A titanium mechanical watch under aurora" },
    onEvent: (ev) => console.log(ev.type),
  });
  const done = await engine.waitTask(taskId);
  console.log(done?.task.status, done?.snapshot?.outputs);

  // Incremental resume reusing unchanged upstream nodes via #resume
  const resumed = await engine.submit(planned.spec.meta.id, {
    slots: { [planned.spec.slots[0]!.name]: "A titanium mechanical watch under aurora" },
    resumeFrom: runId,
  });
  await engine.waitTask(resumed.taskId);
}

engine.stop();
innerExecutor.stop();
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

## Advanced: Custom Outer `Executor` (`@miragari/aigc-workflow/driver`)

When mounting workflows alongside other custom `x-*` drivers inside your own outer `@miragari/async-exec` `Executor`, use `createWorkflowDriver({ engine, onEvent })`, `workflowToCapability(spec)`, `createExecuteWorkflowCapability()`, and `registerWorkflowCapability()`. Always keep the outer `Executor` separate from the inner atomic-capability `Executor` used by `aigc-router`.

See [docs/ARCHITECTURE_AND_ROADMAP.md](./docs/ARCHITECTURE_AND_ROADMAP.md) for architecture details and the roadmap.

## Portable Shareable Bundles (`@miragari/aigc-workflow/bundle`)

Pack any `WorkflowSpec` and its referenced assets into a plaintext, remixable directory (`workflow.json + assets/`) and load it cleanly across environments:

```ts
import {
  inspectBundleDir,
  loadWorkflowBundle,
  packWorkflowBundle,
} from "@miragari/aigc-workflow/bundle";

await packWorkflowBundle(mySpec, "./poster-maker");
const report = await inspectBundleDir("./poster-maker");
const loaded = await loadWorkflowBundle("./poster-maker", {
  availableCapabilities: router.catalog, // auto-degrades missing pinned capabilities unless strictPin: true
});
engine.registerWorkflow(loaded.spec);
```

At runtime, `createWorkflowEngine({ router, llm, strictPin: false })` also gracefully falls back to `router.run()` with a `node_pin_fallback` event when a pinned capability is missing (or fails with `PINNED_CAPABILITY_MISSING` when `strictPin: true`).

## Entry Points

| Entry | Description | Runtime |
| --- | --- | --- |
| `@miragari/aigc-workflow` | Unified engine (built-in outer `async-exec` control plane), planner, validator, signature cache, AI contracts, `x-workflow` driver, bundle dependency helpers, memory store, LLM base | Node >= 20 / Browser / Sandbox (zero `node:*`) |
| `@miragari/aigc-workflow/driver` | `createWorkflowDriver`, `workflowToCapability`, `createExecuteWorkflowCapability`, `registerWorkflowCapability`, `defaultWorkflowCapabilityId` | Node >= 20 / Browser / Sandbox (zero `node:*`) |
| `@miragari/aigc-workflow/bundle` | `packWorkflowBundle`, `loadWorkflowBundle`, `inspectBundleDir`, `inspectBundleDependencies`, `reconcilePinnedNodes` | Node >= 20 |
| `@miragari/aigc-workflow/llm` | `BaseWorkflowLlmClient`, `createWorkflowLlmClient`, `OpenAiVisionLlm`, `GeminiVisionLlm` | Node >= 20 / Browser / Sandbox |
| `@miragari/aigc-workflow/sqlite` | `SqliteWorkflowStore` powered by built-in `node:sqlite` | Node >= 22.13 |

## License

[MIT](./LICENSE) © 2026 maoxinxin-xd
