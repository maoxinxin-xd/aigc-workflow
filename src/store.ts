import type { TaskScope } from "@miragari/async-exec/core";
import type {
  WorkflowLibraryStore,
  WorkflowRunListFilter,
  WorkflowRunSnapshot,
  WorkflowRunStore,
  WorkflowSpec,
} from "./types.js";

function matchesRunScope(actual: TaskScope | undefined, filterScope: TaskScope | undefined): boolean {
  if (!filterScope) return true;
  const entries = Object.entries(filterScope);
  if (!entries.length) return true;
  if (!actual) return false;
  return entries.every(([k, v]) => actual[k] === v);
}

export class MemoryRunStore implements WorkflowRunStore {
  private readonly runs = new Map<string, WorkflowRunSnapshot>();

  saveRun(snapshot: WorkflowRunSnapshot): void {
    this.runs.set(snapshot.runId, structuredClone(snapshot));
  }

  getRun(runId: string): WorkflowRunSnapshot | undefined {
    const found = this.runs.get(runId);
    return found ? structuredClone(found) : undefined;
  }

  listRuns(workflowId?: string, filter?: WorkflowRunListFilter): WorkflowRunSnapshot[] {
    const all = [...this.runs.values()].filter(
      (r) => (!workflowId || r.workflowId === workflowId) && matchesRunScope(r.executionScope, filter?.scope),
    );
    all.sort((a, b) => b.updatedAt - a.updatedAt);
    return all.map((r) => structuredClone(r));
  }

  deleteRun(runId: string): void {
    this.runs.delete(runId);
  }
}

export class MemoryWorkflowStore implements WorkflowLibraryStore {
  private readonly workflows = new Map<string, WorkflowSpec>();

  saveWorkflow(spec: WorkflowSpec): void {
    this.workflows.set(spec.meta.id, structuredClone(spec));
  }

  getWorkflow(workflowId: string): WorkflowSpec | undefined {
    const found = this.workflows.get(workflowId);
    return found ? structuredClone(found) : undefined;
  }

  listWorkflows(): WorkflowSpec[] {
    return [...this.workflows.values()].map((w) => structuredClone(w));
  }

  deleteWorkflow(workflowId: string): void {
    this.workflows.delete(workflowId);
  }
}
