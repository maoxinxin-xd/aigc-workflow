import { type LlmCompleteResponse, type OpenAiCompatibleOptions } from "@miragari/aigc-router";
import { BaseWorkflowLlmClient } from "./base.js";
import type { WorkflowLlmInvokeInput, WorkflowVisionInvokeInput } from "./types.js";
/**
 * OpenAI Compatible 多模态客户端（继承 BaseWorkflowLlmClient）：
 * - 纯文本 / JSON 复用 `@miragari/aigc-router` 的 OpenAiCompatibleLlm（含自动重试与超时）；
 * - 多模态看图通过 `invokeWithImages()` 走标准 `image_url` 内容块。
 */
export declare class OpenAiVisionLlm extends BaseWorkflowLlmClient {
    readonly name: string;
    private readonly textClient;
    private readonly opts;
    constructor(opts: OpenAiCompatibleOptions);
    protected invoke(input: WorkflowLlmInvokeInput): Promise<LlmCompleteResponse>;
    protected invokeWithImages(req: WorkflowVisionInvokeInput): Promise<LlmCompleteResponse>;
}
export declare function openaiVisionLlm(opts: OpenAiCompatibleOptions): OpenAiVisionLlm;
