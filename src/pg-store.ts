import type {
  WorkflowLibraryStore,
  WorkflowRunListFilter,
  WorkflowRunSnapshot,
  WorkflowRunStore,
  WorkflowSpec,
} from "./types.js";

/** 能执行参数化查询的对象（`pg.Pool` / `pg.Client` 或任意兼容连接池均满足） */
export interface PgQueryable {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

export interface PgWorkflowStoreOptions {
  /** 数据库连接池或客户端，由调用方自管生命周期 */
  pool: PgQueryable;
  /** PostgreSQL schema，默认 `"public"` */
  schema?: string;
  /** 固化工作流定义表名，默认 `"aigc_workflows"` */
  workflowsTable?: string;
  /** 工作流运行快照表名，默认 `"aigc_workflow_runs"` */
  runsTable?: string;
}

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

function assertIdent(kind: string, value: string): void {
  if (!IDENT.test(value)) {
    throw new Error(
      `PgWorkflowStore: invalid ${kind} "${value}" (must match /^[a-z_][a-z0-9_]{0,62}$/)`,
    );
  }
}

function parseJsonColumn<T>(raw: unknown): T {
  if (typeof raw === "string") return JSON.parse(raw) as T;
  return structuredClone(raw) as T;
}

function toBigint(v: number | undefined): number | null {
  if (v === undefined || !Number.isFinite(v)) return null;
  return Math.round(v);
}

/**
 * 基于 PostgreSQL 的无状态多实例持久化存储，同时实现 `WorkflowRunStore` 与 `WorkflowLibraryStore`。
 *
 * - 零 `pg` 运行时依赖：接收任意满足 `PgQueryable` 的连接池（如 `new pg.Pool(...)`）；
 * - 原子 CAS（`WHERE run_id = $1 AND version = $expectedVersion`）：支持多实例 CloudRun / Serverless 并发安全推进；
 * - 原生 JSONB `execution_scope` 下推过滤与 `WHERE status = 'running'` 部分索引，支撑多租户查询与 60s Cron 扫盘。
 */
export class PgWorkflowStore implements WorkflowRunStore, WorkflowLibraryStore {
  private readonly pool: PgQueryable;
  private readonly schema: string;
  private readonly workflowsTableName: string;
  private readonly runsTableName: string;
  private readonly wfTable: string;
  private readonly runsTable: string;

  constructor(opts: PgWorkflowStoreOptions) {
    const schema = opts.schema ?? "public";
    const workflowsTable = opts.workflowsTable ?? "aigc_workflows";
    const runsTable = opts.runsTable ?? "aigc_workflow_runs";
    assertIdent("schema", schema);
    assertIdent("workflowsTable", workflowsTable);
    assertIdent("runsTable", runsTable);

    this.pool = opts.pool;
    this.schema = schema;
    this.workflowsTableName = workflowsTable;
    this.runsTableName = runsTable;
    this.wfTable = `"${schema}"."${workflowsTable}"`;
    this.runsTable = `"${schema}"."${runsTable}"`;
  }

  /** 便捷工厂：实例化并自动幂等初始化表与索引 */
  static async open(opts: PgWorkflowStoreOptions): Promise<PgWorkflowStore> {
    const store = new PgWorkflowStore(opts);
    await store.init();
    return store;
  }

  /** 幂等建表、补列与建索引（支持多实例启动时并发调用） */
  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.wfTable} (
        id text PRIMARY KEY,
        name text NOT NULL,
        spec_json json NOT NULL,
        updated_at bigint NOT NULL
      )
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.runsTable} (
        run_id text PRIMARY KEY,
        workflow_id text NOT NULL,
        status text NOT NULL,
        execution_scope jsonb,
        version integer NOT NULL DEFAULT 1,
        lease_until bigint,
        next_poll_at bigint,
        snapshot_json json NOT NULL,
        created_at bigint NOT NULL,
        updated_at bigint NOT NULL
      )
    `);

    // 兼容存量表的幂等补列
    await this.pool.query(`ALTER TABLE ${this.runsTable} ADD COLUMN IF NOT EXISTS execution_scope jsonb`);
    await this.pool.query(
      `ALTER TABLE ${this.runsTable} ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1`,
    );
    await this.pool.query(`ALTER TABLE ${this.runsTable} ADD COLUMN IF NOT EXISTS lease_until bigint`);
    await this.pool.query(`ALTER TABLE ${this.runsTable} ADD COLUMN IF NOT EXISTS next_poll_at bigint`);

    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS "${this.runsTableName}_wf_updated_idx" ON ${this.runsTable} (workflow_id, updated_at DESC)`,
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS "${this.runsTableName}_due_idx" ON ${this.runsTable} (next_poll_at, lease_until) WHERE status = 'running'`,
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS "${this.runsTableName}_scope_gin_idx" ON ${this.runsTable} USING GIN (execution_scope)`,
    );
  }

  // ---- WorkflowLibraryStore ----

  async saveWorkflow(spec: WorkflowSpec): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.wfTable} (id, name, spec_json, updated_at)
       VALUES ($1, $2, $3::json, $4)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         spec_json = EXCLUDED.spec_json,
         updated_at = EXCLUDED.updated_at`,
      [spec.meta.id, spec.meta.name, JSON.stringify(spec), Date.now()],
    );
  }

  async getWorkflow(workflowId: string): Promise<WorkflowSpec | undefined> {
    const { rows } = await this.pool.query(
      `SELECT spec_json::text AS spec_json FROM ${this.wfTable} WHERE id = $1`,
      [workflowId],
    );
    if (!rows[0]?.spec_json) return undefined;
    return parseJsonColumn<WorkflowSpec>(rows[0].spec_json);
  }

  async listWorkflows(): Promise<WorkflowSpec[]> {
    const { rows } = await this.pool.query(
      `SELECT spec_json::text AS spec_json FROM ${this.wfTable} ORDER BY updated_at DESC`,
    );
    return rows.map((r) => parseJsonColumn<WorkflowSpec>(r.spec_json));
  }

  async deleteWorkflow(workflowId: string): Promise<void> {
    await this.pool.query(`DELETE FROM ${this.wfTable} WHERE id = $1`, [workflowId]);
  }

  // ---- WorkflowRunStore ----

  async saveRun(snapshot: WorkflowRunSnapshot): Promise<void> {
    const version = snapshot.version ?? 1;
    const toSave = snapshot.version === undefined ? { ...snapshot, version } : snapshot;
    await this.pool.query(
      `INSERT INTO ${this.runsTable} (
         run_id, workflow_id, status, execution_scope, version,
         lease_until, next_poll_at, snapshot_json, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::json, $9, $10)
       ON CONFLICT (run_id) DO UPDATE SET
         status = EXCLUDED.status,
         execution_scope = EXCLUDED.execution_scope,
         version = EXCLUDED.version,
         lease_until = EXCLUDED.lease_until,
         next_poll_at = EXCLUDED.next_poll_at,
         snapshot_json = EXCLUDED.snapshot_json,
         updated_at = EXCLUDED.updated_at`,
      [
        toSave.runId,
        toSave.workflowId,
        toSave.status,
        toSave.executionScope ? JSON.stringify(toSave.executionScope) : null,
        version,
        toBigint(toSave.leaseUntil),
        toBigint(toSave.nextPollAt),
        JSON.stringify(toSave),
        Math.round(toSave.createdAt),
        Math.round(toSave.updatedAt),
      ],
    );
  }

  async compareAndSaveRun(
    snapshot: WorkflowRunSnapshot,
    expectedVersion: number,
  ): Promise<boolean> {
    if (expectedVersion === 0) {
      const nextVersion = snapshot.version && snapshot.version >= 1 ? snapshot.version : 1;
      const toSave = { ...snapshot, version: nextVersion };
      const { rows } = await this.pool.query(
        `INSERT INTO ${this.runsTable} (
           run_id, workflow_id, status, execution_scope, version,
           lease_until, next_poll_at, snapshot_json, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::json, $9, $10)
         ON CONFLICT (run_id) DO NOTHING
         RETURNING version`,
        [
          toSave.runId,
          toSave.workflowId,
          toSave.status,
          toSave.executionScope ? JSON.stringify(toSave.executionScope) : null,
          nextVersion,
          toBigint(toSave.leaseUntil),
          toBigint(toSave.nextPollAt),
          JSON.stringify(toSave),
          Math.round(toSave.createdAt),
          Math.round(toSave.updatedAt),
        ],
      );
      if (rows.length > 0) {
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
    const { rows } = await this.pool.query(
      `UPDATE ${this.runsTable}
       SET status = $2,
           execution_scope = $3::jsonb,
           version = $4,
           lease_until = $5,
           next_poll_at = $6,
           snapshot_json = $7::json,
           updated_at = $8
       WHERE run_id = $1 AND version = $9
       RETURNING version`,
      [
        toSave.runId,
        toSave.status,
        toSave.executionScope ? JSON.stringify(toSave.executionScope) : null,
        nextVersion,
        toBigint(toSave.leaseUntil),
        toBigint(toSave.nextPollAt),
        JSON.stringify(toSave),
        Math.round(toSave.updatedAt),
        expectedVersion,
      ],
    );
    if (rows.length > 0) {
      snapshot.version = nextVersion;
      return true;
    }
    return false;
  }

  async getRun(runId: string): Promise<WorkflowRunSnapshot | undefined> {
    const { rows } = await this.pool.query(
      `SELECT snapshot_json::text AS snapshot_json FROM ${this.runsTable} WHERE run_id = $1`,
      [runId],
    );
    if (!rows[0]?.snapshot_json) return undefined;
    return parseJsonColumn<WorkflowRunSnapshot>(rows[0].snapshot_json);
  }

  async listRuns(
    workflowId?: string,
    filter?: WorkflowRunListFilter,
  ): Promise<WorkflowRunSnapshot[]> {
    const where: string[] = [];
    const vals: unknown[] = [];

    if (workflowId) {
      vals.push(workflowId);
      where.push(`workflow_id = $${vals.length}`);
    }
    if (filter?.scope && Object.keys(filter.scope).length > 0) {
      vals.push(JSON.stringify(filter.scope));
      where.push(`execution_scope @> $${vals.length}::jsonb`);
    }

    const sql =
      `SELECT snapshot_json::text AS snapshot_json FROM ${this.runsTable}` +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY updated_at DESC`;
    const { rows } = await this.pool.query(sql, vals);
    return rows.map((r) => parseJsonColumn<WorkflowRunSnapshot>(r.snapshot_json));
  }

  async listDueRuns(now: number, limit = 50): Promise<WorkflowRunSnapshot[]> {
    const capped = Math.max(0, Math.floor(limit));
    if (capped === 0) return [];
    const { rows } = await this.pool.query(
      `SELECT snapshot_json::text AS snapshot_json
       FROM ${this.runsTable}
       WHERE status = 'running'
         AND (next_poll_at IS NULL OR next_poll_at <= $1)
         AND (lease_until IS NULL OR lease_until <= $1)
       ORDER BY COALESCE(next_poll_at, updated_at) ASC
       LIMIT $2`,
      [Math.round(now), capped],
    );
    return rows.map((r) => parseJsonColumn<WorkflowRunSnapshot>(r.snapshot_json));
  }

  async deleteRun(runId: string): Promise<void> {
    await this.pool.query(`DELETE FROM ${this.runsTable} WHERE run_id = $1`, [runId]);
  }
}

/** 语义别名，方便只需要运行态 Store 的调用方按 `PgWorkflowRunStore` 引用 */
export { PgWorkflowStore as PgWorkflowRunStore };
