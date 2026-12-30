import { type GeminiLlmOptions, type LlmCompleteResponse } from "@miragari/aigc-router";
import { BaseWorkflowLlmClient } from "./base.js";
import type { WorkflowLlmInvokeInput, WorkflowVisionInvokeInput } from "./types.js";
/**
 * Google Gemini 多模态客户端（继承 BaseWorkflowLlmClient）：
 * - 纯文本 / JSON 复用 `@miragari/aigc-router` 的 GeminiLlm；
 * - 多模态看图通过 `invokeWithImages()` 自动将 Data URL 或 HTTP 图片转为 `inlineData`。
 */
export declare class GeminiVisionLlm extends BaseWorkflowLlmClient {
    readonly name: string;
    private readonly textClient;
    private readonly opts;
    constructor(opts: GeminiLlmOptions);
    protected invoke(input: WorkflowLlmInvokeInput): Promise<LlmCompleteResponse>;
    protected invokeWithImages(req: WorkflowVisionInvokeInput): Promise<LlmCompleteResponse>;
}
export declare function geminiVisionLlm(opts: GeminiLlmOptions): GeminiVisionLlm;
