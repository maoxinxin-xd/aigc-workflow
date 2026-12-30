function matchesRunScope(actual, filterScope) {
    if (!filterScope)
        return true;
    const entries = Object.entries(filterScope);
    if (!entries.length)
        return true;
    if (!actual)
        return false;
    return entries.every(([k, v]) => actual[k] === v);
}
export class MemoryRunStore {
    runs = new Map();
    saveRun(snapshot) {
        const copy = structuredClone(snapshot);
        if (copy.version === undefined)
            copy.version = 1;
        this.runs.set(copy.runId, copy);
    }
    compareAndSaveRun(snapshot, expectedVersion) {
        const existing = this.runs.get(snapshot.runId);
        if (expectedVersion === 0) {
            if (existing)
                return false;
            const nextVersion = snapshot.version && snapshot.version >= 1 ? snapshot.version : 1;
            const copy = structuredClone(snapshot);
            copy.version = nextVersion;
            snapshot.version = nextVersion;
            this.runs.set(copy.runId, copy);
            return true;
        }
        if (!existing)
            return false;
        const currentVersion = existing.version ?? 1;
        if (currentVersion !== expectedVersion)
            return false;
        const nextVersion = snapshot.version !== undefined && snapshot.version > expectedVersion
            ? snapshot.version
            : expectedVersion + 1;
        const copy = structuredClone(snapshot);
        copy.version = nextVersion;
        snapshot.version = nextVersion;
        this.runs.set(copy.runId, copy);
        return true;
    }
    getRun(runId) {
        const found = this.runs.get(runId);
        return found ? structuredClone(found) : undefined;
    }
    listRuns(workflowId, filter) {
        const all = [...this.runs.values()].filter((r) => (!workflowId || r.workflowId === workflowId) && matchesRunScope(r.executionScope, filter?.scope));
        all.sort((a, b) => b.updatedAt - a.updatedAt);
        return all.map((r) => structuredClone(r));
    }
    listDueRuns(now, limit = 50) {
        const due = [...this.runs.values()].filter((r) => r.status === "running" &&
            (r.nextPollAt === undefined || r.nextPollAt <= now) &&
            (r.leaseUntil === undefined || r.leaseUntil <= now));
        due.sort((a, b) => (a.nextPollAt ?? a.updatedAt) - (b.nextPollAt ?? b.updatedAt));
        return due.slice(0, Math.max(0, limit)).map((r) => structuredClone(r));
    }
    deleteRun(runId) {
        this.runs.delete(runId);
    }
}
export class MemoryWorkflowStore {
    workflows = new Map();
    saveWorkflow(spec) {
        this.workflows.set(spec.meta.id, structuredClone(spec));
    }
    getWorkflow(workflowId) {
        const found = this.workflows.get(workflowId);
        return found ? structuredClone(found) : undefined;
    }
    listWorkflows() {
        return [...this.workflows.values()].map((w) => structuredClone(w));
    }
    deleteWorkflow(workflowId) {
        this.workflows.delete(workflowId);
    }
}
