# Changelog

All notable changes to `@miragari/aigc-workflow` will be documented in this file.

## [0.6.0] - 2026-12-07

### Added
- **Workflow lifecycle hooks (`src/hooks.ts`, `src/runner.ts`, `src/stateless.ts`, `src/engine.ts`)**:
  - Added `WorkflowEngineOptions.hooks?: WorkflowHooks | WorkflowHooks[]` and exported `composeWorkflowHooks()` alongside types `BeforeNodeContext`, `BeforeNodeDecision`, `AfterNodeContext`, `RunFinishedContext`, `WorkflowHooks`.
  - `beforeNode`: runs before executing each `llm` or `generate` node (in both `worker` and `stateless` modes), supporting budget/policy `abort`, cache/mock `skipWithOutput`, per-node `llm` override, and per-node `executionScopePatch` (propagating down through `aigc-router.beforeDispatch` and `async-exec.transformRequest`).
  - `afterNode`: fires after each node completes/fails/skips (exception-isolated) for metrics, billing, and observability.
  - `onRunFinished`: fires once when a run reaches terminal state (`succeeded` / `failed` / `cancelled` / `unknown`); in `stateless` mode, strictly gated on winning the optimistic CAS terminal write so multi-pod instances never duplicate billing or webhooks.
- **Async spec resolution for stateless multi-pod deployments (`src/engine.ts`)**:
  - Added `WorkflowEngineOptions.libraryStore?: WorkflowLibraryStore` and `WorkflowEngineOptions.resolveSpec?: WorkflowSpecResolver` (priority: in-memory `catalog > resolveSpec > libraryStore`), allowing stateless pods to resolve workflow specs dynamically from PostgreSQL/SQLite/remote stores without preloading all workflows into memory.

## [0.5.0] - 2026-12-07

### Added
- **Stateless multi-instance single-step workflow advancement (`src/stateless.ts`, `src/engine.ts`, `src/driver.ts`, `src/runner.ts`)**:
  - Added `startRun()`, `advanceRun()`, `sweepDueRuns()`, and `cancelRun()` for stateless multi-pod / serverless deployments (e.g., CloudRun + PostgreSQL + Cron).
  - `WorkflowRunSnapshot` persists `version` (optimistic CAS lock), `leaseUntil` (short multi-pod lease), `nextPollAt`, `specSnapshot`, and non-secret `runConfig`; `NodeRunState` adds `submitting?: boolean` with strict crash-recovery anti-double-billing guard (`SUBMISSION_UNCERTAIN_CRASH` → `unknown`, never re-submitting uncertain upstream calls).
  - `WorkflowRunStore` adds optional `compareAndSaveRun(snapshot, expectedVersion)` and `listDueRuns(now, limit)` (implemented in `MemoryRunStore`, `SqliteWorkflowStore`, and `PgWorkflowStore`).
  - Added `WorkflowEngineOptions.mode?: "worker" | "stateless"`, `leaseMs`, and `defaultPollIntervalMs`; in `"stateless"` mode, the outer `Executor` and `x-workflow` driver advance runs without in-memory `activeRuns` handles and expose `submitNow()`, `pollOnce()`, and `sweepDueTasks()`.
- **PostgreSQL store (`src/pg-store.ts`, sub-export `@miragari/aigc-workflow/pg`)**:
  - Zero-dependency duck-typed `PgWorkflowStore` (also exported as `PgWorkflowRunStore`) implementing both `WorkflowRunStore` and `WorkflowLibraryStore`, with atomic SQL CAS, JSONB `execution_scope` filtering, partial index on running due runs, and real PostgreSQL integration tests (`npm run test:pg`).
  - Updated `scripts/check-portable.ts` to keep `.`, `./driver`, and `./llm` strictly free of Node/server-only modules.

## [0.4.0] - 2026-12-07

### Added
- **Multi-tenant / BYOK scope passthrough & cache isolation (`src/engine.ts`, `src/driver.ts`, `src/runner.ts`, `src/store.ts`, `src/sqlite-store.ts`)**:
  - `SubmitWorkflowOptions`, `SubmitByIntentOptions`, and `DagRunOptions` accept `executionScope?: TaskScope`, `enabledCapabilityIds?: string[]`, and per-run `llm?: WorkflowLlmAdapter` override.
  - `WorkflowRunSnapshot.executionScope` persists non-sensitive scope (excluded from `computeNodeSignatures()`), flows into outer `async-exec` `Executor` and every inner `generate` node's `router.run()` / `router.replay()`, and enforces strict cross-tenant `resumeFrom` isolation when `tenantId` differs.
  - `WorkflowRunStore.listRuns(workflowId?, filter?)` supports subset filtering by `executionScope`.
- **Dynamic exploration → pinned 0-LLM template closed loop (`src/pin.ts`, `src/refs.ts`, `src/validator.ts`, `src/ai-contract.ts`)**:
  - `WorkflowSlot` supports `number` and `boolean` kinds, typed `SlotOption.value` / `default` (`string | number | boolean`), and numeric `SlotConstraints` (`min`, `max`, `integer`), reflected across `resolveSlotInputs()`, `workflowToTool()`, `workflowToUiSchema()`, and `workflowToCapability()`.
  - `resolvePinnedTemplate()` preserves raw scalar types (`number` / `boolean` / `string` / media URL arrays) on single-reference values and supports optional references (`{{start.slots.seed?}}`) that omit missing keys/items cleanly.
  - Added browser-portable node templatization toolkit (`src/pin.ts`): `inspectPinCandidates()`, `templatizePinnedNode()` (auto-rebinds upstream refs, strips scenario `fixed` fields, applies `fixedValues` and promotes `exposeFields` into typed `WorkflowSlot`s with validated enums), `unpinNode()`, and `validatePinnedWorkflow()` (zero-cost pre-release static sweep across defaults, all enum options, and omitted optional slots).
- **Portable browser gate**: added `npm run check:portable` to `prepublishOnly` verifying `.`, `./driver`, and `./llm` remain zero `node:*`.

## [0.3.0] - 2026-12-04

### Changed
- **Native `unknown` status passthrough (`src/driver.ts`)**: `defaultWorkflowCompletion()` now maps workflow `"unknown"` status directly to `@miragari/async-exec` native `"unknown"` terminal status (`OUTCOME_UNKNOWN` + `workflow-unknown-guard`), preserving end-to-end anti-double-billing guard semantics across outer `Executor` and `aigc-router`.
- **Enhanced generic artifact extraction (`src/artifact.ts`)**: `defaultExtractArtifacts()` now supports plain URL string arrays (`images`, `videos`, `audios`, `modelFiles` / `model_files`) as well as `downloadUrl` / `download_url` / `file_url` fields without hardcoding any vendor logic.

### Added
- **Portable `x-routing` and `x-ui` extensions on `workflowToCapability()` (`src/driver.ts`)**: emits standard `x-routing` (`whenToUse` / `whenNotToUse`) and `x-ui` (`title` / `tagline` / `hiddenFields` / `fields`) alongside existing `x-workflow-*` extensions so outer `@miragari/aigc-router` instances consume compiled workflow capabilities with zero coupling.

## [0.2.0] - 2026-12-04

### Changed
- **Unified workflow execution under `@miragari/async-exec` (`src/engine.ts`, `src/runner.ts`)**:
  - Consolidated `createWorkflowEngine()` onto a built-in, isolated outer `@miragari/async-exec` `Executor` mounted with the `x-workflow` driver, replacing the legacy raw blocking `engine.run()` / `engine.runByIntent()` entry points.
  - Unified engine control-plane API: `submit()`, `submitByIntent()`, `getTask()`, `listTasks()`, `waitTask()`, `cancelTask()`, `subscribe()` (replay-safe side-channel event hub), `registerWorkflow()`, `start()`, `stop()`, and direct access to `engine.executor`.
- **Migrated interactive Demo (`demo/server.ts`, `demo/index.html`) to `async-exec`**:
  - Replaced legacy `/api/run/stream` and `/api/run-by-intent/stream` with the unified async task API (`POST /api/tasks`, `GET /api/tasks`, `GET /api/tasks/:id`, `GET /api/tasks/:id/stream` replay-safe side-channel SSE, `POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/resume`) backed by separated inner/outer `Executor` instances.

### Added
- **Portable shareable workflow bundles & cross-environment `pinned` compatibility (`src/bundle-core.ts`, `src/bundle.ts`, sub-export `./bundle`)**:
  - `packWorkflowBundle()` exporting plaintext `workflow.json + assets/` with SHA-256 asset deduplication, optional `downloadRemoteAssets`, and `stripPinned`.
  - `loadWorkflowBundle()` with path-traversal protection, pluggable `assetResolver` / `assetStore` (or zero-config Data URL fallback), and load-time `availableCapabilities` / `strictPin` checking.
  - `inspectBundleDependencies()` (portable, zero `node:*`) and `inspectBundleDir()` scanning required media kinds, Vision usage, `pinned` / `target` capabilities, and missing local asset files.
  - Runtime cross-environment `pinned` fallback in `src/runner.ts` (`WorkflowEngineOptions.strictPin`, default `false`): automatically falls back to `router.run()` with a `node_pin_fallback` event and `NodeRunState.pinFallback` metadata when a pinned capability is unregistered, or fails with `PINNED_CAPABILITY_MISSING` in strict mode.
- **`x-workflow` Driver for `@miragari/async-exec` (`src/driver.ts`, sub-export `./driver`)**:
  - `createWorkflowDriver()` implementing `submit` / `poll` / `cancel` (with brief snapshot-flush wait) / `validate` / `templates` / `pollTiming` with side-channel `onEvent` streaming and orphaned `running` snapshot detection (`WORKFLOW_ORPHANED` → `unknown`).
  - `workflowToCapability()` compiling pure `WorkflowSpec` JSON into a zero-warning `CapabilityDef` with isolated `#run` (business slots only) and `#resume` (`resumeFrom` / `onlyNodeId` / `acknowledgeUnknownNodeIds`) scenarios, `unknown` → `nextAction: "ask_user"` error mapping, and `x-workflow-ui` / `x-workflow-meta` / `x-workflow-spec` extensions.
  - `createExecuteWorkflowCapability()` (`wf.execute#run` & `#resume`, with optional `onlyNodeId` & `maxConcurrency`), `defaultWorkflowCapabilityId()`, and `registerWorkflowCapability()` helper.
- **Architecture & Roadmap documentation (`docs/ARCHITECTURE_AND_ROADMAP.md`)**: records the unified `async-exec` control-plane architecture, contract boundaries, dual-Executor isolation rule, and planned roadmap (portable workflow bundle, crash recovery attach, and optional canvas adapters).

## [0.1.0] - 2026-12-03

### Added
- **Unified `WorkflowSpec` v1 JSON protocol** (`start` / `llm` / `generate` / `end`), strict static DAG validator (`validateWorkflowSpec`), and slot/preset/option resolver (`resolveSlotInputs`).
- **Dynamic workflow planner (`planWorkflow`)**: generate or conversationally edit `WorkflowSpec` JSON from natural language with static validation and automatic repair loop.
- **AI-First manifest & plugin contract (`src/ai-contract.ts`)**: `WorkflowCatalog`, `workflowToTool()` (Function Calling / MCP schema), `workflowToUiSchema()`, and `fillSlots()` with Vault-protected URLs and `need_input` prompts.
- **Parallel DAG execution engine (`createWorkflowEngine`)**:
  - Content-hashed node signatures (`computeNodeSignatures` / `reconcileRunSnapshot`) ignoring display-only fields (`ui`, `title`) for zero-cost upstream caching on resume.
  - Strict `unknown` / `submissionUncertain` guard preventing double-charging retries unless explicitly acknowledged.
  - One-click deterministic pinning (`pinNodeFromSnapshot`) via `aigc-router`'s zero-LLM `replay()`.
  - Dual-layer live event stream forwarding nested `aigc-router` `RouterEvent`s.
  - Multi-vendor artifact extraction (`defaultExtractArtifacts`, `ArtifactExtractorRegistry`) and pluggable `AssetStore`.
- **Extensible LLM abstraction (`src/llm/`, sub-export `./llm`)**: `BaseWorkflowLlmClient` (extending `@miragari/aigc-router`'s `BaseLlmClient`), `createWorkflowLlmClient`, `WorkflowLlmTaskMeta` for programmatic/hybrid rule implementations, plus built-in `OpenAiVisionLlm` and `GeminiVisionLlm`.
- **Pluggable storage**: zero-dependency `MemoryRunStore` / `MemoryWorkflowStore` in the core entry and built-in `node:sqlite` `SqliteWorkflowStore` in `@miragari/aigc-workflow/sqlite`.
- **Interactive local demo (`demo/`)**: SSE dual-layer streaming server and Manus-inspired single-file UI showcasing dynamic planning, conversational edits, preset slots, AI slot filling, and Tool Schema export.
