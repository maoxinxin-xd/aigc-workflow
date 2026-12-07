import { DatabaseSync } from "node:sqlite";
import type {
  WorkflowLibraryStore,
  WorkflowRunListFilter,
  WorkflowRunSnapshot,
  WorkflowRunStore,
  WorkflowSpec,
} from "./types.js";

/**
 * 基于 Node.js 22.13+ 内置 node:sqlite 的零原生编译持久化存储，
 * 同时实现 WorkflowRunStore 与 WorkflowLibraryStore。
 */
export class SqliteWorkflowStore implements WorkflowRunStore, WorkflowLibraryStore {
  private readonly db: DatabaseSync;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        status TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        lease_until INTEGER,
        next_poll_at INTEGER,
        snapshot_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf_updated
        ON workflow_runs(workflow_id, updated_at DESC);
    `);
    this.ensureRunColumns();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_due
        ON workflow_runs(status, next_poll_at, lease_until);
    `);
  }

  private ensureRunColumns(): void {
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(workflow_runs)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!cols.has("version")) {
      this.db.exec("ALTER TABLE workflow_runs ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
    }
    if (!cols.has("lease_until")) {
      this.db.exec("ALTER TABLE workflow_runs ADD COLUMN lease_until INTEGER");
    }
    if (!cols.has("next_poll_at")) {
      this.db.exec("ALTER TABLE workflow_runs ADD COLUMN next_poll_at INTEGER");
    }
  }

  saveWorkflow(spec: WorkflowSpec): void {
    const stmt = this.db.prepare(`
      INSERT INTO workflows (id, name, spec_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        spec_json = excluded.spec_json,
        updated_at = excluded.updated_at
    `);
    stmt.run(spec.meta.id, spec.meta.name, JSON.stringify(spec), Date.now());
  }

  getWorkflow(workflowId: string): WorkflowSpec | undefined {
    const stmt = this.db.prepare("SELECT spec_json FROM workflows WHERE id = ?");
    const row = stmt.get(workflowId) as { spec_json?: string } | undefined;
    if (!row?.spec_json) return undefined;
    return JSON.parse(row.spec_json) as WorkflowSpec;
  }

  listWorkflows(): WorkflowSpec[] {
    const stmt = this.db.prepare("SELECT spec_json FROM workflows ORDER BY updated_at DESC");
    const rows = stmt.all() as Array<{ spec_json: string }>;
    return rows.map((r) => JSON.parse(r.spec_json) as WorkflowSpec);
  }

  deleteWorkflow(workflowId: string): void {
    this.db.prepare("DELETE FROM workflows WHERE id = ?").run(workflowId);
  }

  saveRun(snapshot: WorkflowRunSnapshot): void {
    const version = snapshot.version ?? 1;
    const toSave = snapshot.version === undefined ? { ...snapshot, version } : snapshot;
    const stmt = this.db.prepare(`
      INSERT INTO workflow_runs (
        run_id, workflow_id, status, version, lease_until, next_poll_at, snapshot_json, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        version = excluded.version,
        lease_until = excluded.lease_until,
        next_poll_at = excluded.next_poll_at,
        snapshot_json = excluded.snapshot_json,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      toSave.runId,
      toSave.workflowId,
      toSave.status,
      version,
      toSave.leaseUntil ?? null,
      toSave.nextPollAt ?? null,
      JSON.stringify(toSave),
      toSave.createdAt,
      toSave.updatedAt,
    );
  }

  compareAndSaveRun(snapshot: WorkflowRunSnapshot, expectedVersion: number): boolean {
    if (expectedVersion === 0) {
      const nextVersion = snapshot.version && snapshot.version >= 1 ? snapshot.version : 1;
      const toSave = { ...snapshot, version: nextVersion };
      const res = this.db
        .prepare(`
          INSERT OR IGNORE INTO workflow_runs (
            run_id, workflow_id, status, version, lease_until, next_poll_at, snapshot_json, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          toSave.runId,
          toSave.workflowId,
          toSave.status,
          nextVersion,
          toSave.leaseUntil ?? null,
          toSave.nextPollAt ?? null,
          JSON.stringify(toSave),
          toSave.createdAt,
          toSave.updatedAt,
        );
      if (Number(res.changes) > 0) {
        snapshot.version = nextVersion;
        return true;
      }
      return false;
    }

    const nextVersion =
      snapshot.version !== undefined && snapshot.version > expectedVersion
        ? snapshot.version
        : expectedVersion + 1;
    const toSave = { ...snapshot, version: nextVersion };
    const res = this.db
      .prepare(`
        UPDATE workflow_runs
        SET status = ?,
            version = ?,
            lease_until = ?,
            next_poll_at = ?,
            snapshot_json = ?,
            updated_at = ?
        WHERE run_id = ? AND version = ?
      `)
      .run(
        toSave.status,
        nextVersion,
        toSave.leaseUntil ?? null,
        toSave.nextPollAt ?? null,
        JSON.stringify(toSave),
        toSave.updatedAt,
        toSave.runId,
        expectedVersion,
      );
    if (Number(res.changes) > 0) {
      snapshot.version = nextVersion;
      return true;
    }
    return false;
  }

  getRun(runId: string): WorkflowRunSnapshot | undefined {
    const stmt = this.db.prepare("SELECT snapshot_json FROM workflow_runs WHERE run_id = ?");
    const row = stmt.get(runId) as { snapshot_json?: string } | undefined;
    if (!row?.snapshot_json) return undefined;
    return JSON.parse(row.snapshot_json) as WorkflowRunSnapshot;
  }

  listRuns(workflowId?: string, filter?: WorkflowRunListFilter): WorkflowRunSnapshot[] {
    const rows = workflowId
      ? (this.db
          .prepare(
            "SELECT snapshot_json FROM workflow_runs WHERE workflow_id = ? ORDER BY updated_at DESC",
          )
          .all(workflowId) as Array<{ snapshot_json: string }>)
      : (this.db
          .prepare("SELECT snapshot_json FROM workflow_runs ORDER BY updated_at DESC")
          .all() as Array<{ snapshot_json: string }>);
    const parsed = rows.map((r) => JSON.parse(r.snapshot_json) as WorkflowRunSnapshot);
    const scopeEntries = filter?.scope ? Object.entries(filter.scope) : [];
    if (!scopeEntries.length) return parsed;
    return parsed.filter((snap) => {
      if (!snap.executionScope) return false;
      return scopeEntries.every(([k, v]) => snap.executionScope?.[k] === v);
    });
  }

  listDueRuns(now: number, limit = 50): WorkflowRunSnapshot[] {
    const rows = this.db
      .prepare(`
        SELECT snapshot_json
        FROM workflow_runs
        WHERE status = 'running'
          AND (next_poll_at IS NULL OR next_poll_at <= ?)
          AND (lease_until IS NULL OR lease_until <= ?)
        ORDER BY COALESCE(next_poll_at, updated_at) ASC
        LIMIT ?
      `)
      .all(now, now, Math.max(0, Math.floor(limit))) as Array<{ snapshot_json: string }>;
    return rows.map((r) => JSON.parse(r.snapshot_json) as WorkflowRunSnapshot);
  }

  deleteRun(runId: string): void {
    this.db.prepare("DELETE FROM workflow_runs WHERE run_id = ?").run(runId);
  }

  close(): void {
    this.db.close();
  }
}
