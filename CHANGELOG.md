# Changelog

All notable changes to `@miragari/aigc-workflow` will be documented in this file.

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
