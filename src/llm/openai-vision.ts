import {
  OpenAiCompatibleLlm,
  type LlmCompleteResponse,
  type OpenAiCompatibleOptions,
} from "@miragari/aigc-router";
import { BaseWorkflowLlmClient } from "./base.js";
import type { WorkflowLlmInvokeInput, WorkflowVisionInvokeInput } from "./types.js";

/**
 * OpenAI Compatible 多模态客户端（继承 BaseWorkflowLlmClient）：
 * - 纯文本 / JSON 复用 `@miragari/aigc-router` 的 OpenAiCompatibleLlm（含自动重试与超时）；
 * - 多模态看图通过 `invokeWithImages()` 走标准 `image_url` 内容块。
 */
export class OpenAiVisionLlm extends BaseWorkflowLlmClient {
  readonly name: string;
  private readonly textClient: OpenAiCompatibleLlm;
  private readonly opts: OpenAiCompatibleOptions;

  constructor(opts: OpenAiCompatibleOptions) {
    super();
    this.opts = opts;
    this.textClient = new OpenAiCompatibleLlm(opts);
    this.name = `openai-vision:${opts.model}`;
  }

  protected async invoke(input: WorkflowLlmInvokeInput): Promise<LlmCompleteResponse> {
    return this.textClient.complete({
      system: input.system,
      messages: input.messages,
      jsonMode: input.jsonMode,
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      signal: input.signal,
    });
  }

  protected override async invokeWithImages(
    req: WorkflowVisionInvokeInput,
  ): Promise<LlmCompleteResponse> {
    const base = this.opts.baseURL.replace(/\/+$/, "");
    const url = /\/chat\/completions$/i.test(base)
      ? base
      : /\/v1$/i.test(base)
        ? `${base}/chat/completions`
        : `${base}/v1/chat/completions`;

    const contentParts: Array<Record<string, unknown>> = [
      { type: "text", text: req.userPrompt },
      ...req.images.map((img) => ({
        type: "image_url",
        image_url: { url: img.url },
      })),
    ];

    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: contentParts },
      ],
      temperature: req.temperature ?? 0.2,
      ...(this.opts.extraBody ?? {}),
    };
    if (req.maxTokens) body.max_tokens = req.maxTokens;
    if (req.jsonMode) {
      body.response_format = { type: "json_object" };
    }

    const fetchFn = this.opts.fetch ?? globalThis.fetch;
    const timeoutMs = this.opts.timeoutMs ?? 60_000;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`Vision LLM 超时 (${timeoutMs}ms)`)),
      timeoutMs,
    );
    const onAbort = () => controller.abort(req.signal?.reason ?? new Error("请求已取消"));
    req.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const resp = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
          ...(this.opts.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        throw new Error(`Vision LLM HTTP ${resp.status}: ${text.slice(0, 400)}`);
      }
      const data = JSON.parse(text) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        throw new Error(`Vision LLM 响应缺少 message.content: ${text.slice(0, 300)}`);
      }
      return {
        text: content,
        model: data.model ?? this.opts.model,
        ...(data.usage
          ? {
              usage: {
                inputTokens: data.usage.prompt_tokens,
                outputTokens: data.usage.completion_tokens,
                totalTokens: data.usage.total_tokens,
              },
            }
          : {}),
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
    }
  }
}

export function openaiVisionLlm(opts: OpenAiCompatibleOptions): OpenAiVisionLlm {
  return new OpenAiVisionLlm(opts);
}
