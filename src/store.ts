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
    const copy = structuredClone(snapshot);
    if (copy.version === undefined) copy.version = 1;
    this.runs.set(copy.runId, copy);
  }

  compareAndSaveRun(snapshot: WorkflowRunSnapshot, expectedVersion: number): boolean {
    const existing = this.runs.get(snapshot.runId);
    if (expectedVersion === 0) {
      if (existing) return false;
      const nextVersion = snapshot.version && snapshot.version >= 1 ? snapshot.version : 1;
      const copy = structuredClone(snapshot);
      copy.version = nextVersion;
      snapshot.version = nextVersion;
      this.runs.set(copy.runId, copy);
      return true;
    }
    if (!existing) return false;
    const currentVersion = existing.version ?? 1;
    if (currentVersion !== expectedVersion) return false;
    const nextVersion =
      snapshot.version !== undefined && snapshot.version > expectedVersion
        ? snapshot.version
        : expectedVersion + 1;
    const copy = structuredClone(snapshot);
    copy.version = nextVersion;
    snapshot.version = nextVersion;
    this.runs.set(copy.runId, copy);
    return true;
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

  listDueRuns(now: number, limit = 50): WorkflowRunSnapshot[] {
    const due = [...this.runs.values()].filter(
      (r) =>
        r.status === "running" &&
        (r.nextPollAt === undefined || r.nextPollAt <= now) &&
        (r.leaseUntil === undefined || r.leaseUntil <= now),
    );
    due.sort((a, b) => (a.nextPollAt ?? a.updatedAt) - (b.nextPollAt ?? b.updatedAt));
    return due.slice(0, Math.max(0, limit)).map((r) => structuredClone(r));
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
