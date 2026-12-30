import type { WorkflowLibraryStore, WorkflowRunListFilter, WorkflowRunSnapshot, WorkflowRunStore, WorkflowSpec } from "./types.js";
/** 能执行参数化查询的对象（`pg.Pool` / `pg.Client` 或任意兼容连接池均满足） */
export interface PgQueryable {
    query(text: string, values?: unknown[]): Promise<{
        rows: Array<Record<string, unknown>>;
        rowCount?: number | null;
    }>;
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
/**
 * 基于 PostgreSQL 的无状态多实例持久化存储，同时实现 `WorkflowRunStore` 与 `WorkflowLibraryStore`。
 *
 * - 零 `pg` 运行时依赖：接收任意满足 `PgQueryable` 的连接池（如 `new pg.Pool(...)`）；
 * - 原子 CAS（`WHERE run_id = $1 AND version = $expectedVersion`）：支持多实例 CloudRun / Serverless 并发安全推进；
 * - 原生 JSONB `execution_scope` 下推过滤与 `WHERE status = 'running'` 部分索引，支撑多租户查询与 60s Cron 扫盘。
 */
export declare class PgWorkflowStore implements WorkflowRunStore, WorkflowLibraryStore {
    private readonly pool;
    private readonly schema;
    private readonly workflowsTableName;
    private readonly runsTableName;
    private readonly wfTable;
    private readonly runsTable;
    constructor(opts: PgWorkflowStoreOptions);
    /** 便捷工厂：实例化并自动幂等初始化表与索引 */
    static open(opts: PgWorkflowStoreOptions): Promise<PgWorkflowStore>;
    /** 幂等建表、补列与建索引（支持多实例启动时并发调用） */
    init(): Promise<void>;
    saveWorkflow(spec: WorkflowSpec): Promise<void>;
    getWorkflow(workflowId: string): Promise<WorkflowSpec | undefined>;
    listWorkflows(): Promise<WorkflowSpec[]>;
    deleteWorkflow(workflowId: string): Promise<void>;
    saveRun(snapshot: WorkflowRunSnapshot): Promise<void>;
    compareAndSaveRun(snapshot: WorkflowRunSnapshot, expectedVersion: number): Promise<boolean>;
    getRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
    listRuns(workflowId?: string, filter?: WorkflowRunListFilter): Promise<WorkflowRunSnapshot[]>;
    listDueRuns(now: number, limit?: number): Promise<WorkflowRunSnapshot[]>;
    deleteRun(runId: string): Promise<void>;
}
/** 语义别名，方便只需要运行态 Store 的调用方按 `PgWorkflowRunStore` 引用 */
export { PgWorkflowStore as PgWorkflowRunStore };
