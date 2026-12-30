import type { WorkflowLibraryStore, WorkflowRunListFilter, WorkflowRunSnapshot, WorkflowRunStore, WorkflowSpec } from "./types.js";
/**
 * 基于 Node.js 22.13+ 内置 node:sqlite 的零原生编译持久化存储，
 * 同时实现 WorkflowRunStore 与 WorkflowLibraryStore。
 */
export declare class SqliteWorkflowStore implements WorkflowRunStore, WorkflowLibraryStore {
    private readonly db;
    constructor(dbPath?: string);
    private ensureRunColumns;
    saveWorkflow(spec: WorkflowSpec): void;
    getWorkflow(workflowId: string): WorkflowSpec | undefined;
    listWorkflows(): WorkflowSpec[];
    deleteWorkflow(workflowId: string): void;
    saveRun(snapshot: WorkflowRunSnapshot): void;
    compareAndSaveRun(snapshot: WorkflowRunSnapshot, expectedVersion: number): boolean;
    getRun(runId: string): WorkflowRunSnapshot | undefined;
    listRuns(workflowId?: string, filter?: WorkflowRunListFilter): WorkflowRunSnapshot[];
    listDueRuns(now: number, limit?: number): WorkflowRunSnapshot[];
    deleteRun(runId: string): void;
    close(): void;
}
