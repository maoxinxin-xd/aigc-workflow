import {
  GeminiLlm,
  type GeminiLlmOptions,
  type LlmCompleteResponse,
} from "@miragari/aigc-router";
import { BaseWorkflowLlmClient } from "./base.js";
import type { WorkflowLlmInvokeInput, WorkflowVisionInvokeInput } from "./types.js";

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const m = url.match(/^data:([^;]+);base64,(.+)$/i);
  if (!m) return null;
  return { mimeType: m[1]!, data: m[2]! };
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/**
 * Google Gemini 多模态客户端（继承 BaseWorkflowLlmClient）：
 * - 纯文本 / JSON 复用 `@miragari/aigc-router` 的 GeminiLlm；
 * - 多模态看图通过 `invokeWithImages()` 自动将 Data URL 或 HTTP 图片转为 `inlineData`。
 */
export class GeminiVisionLlm extends BaseWorkflowLlmClient {
  readonly name: string;
  private readonly textClient: GeminiLlm;
  private readonly opts: GeminiLlmOptions;

  constructor(opts: GeminiLlmOptions) {
    super();
    this.opts = opts;
    this.textClient = new GeminiLlm(opts);
    this.name = `gemini-vision:${opts.model}`;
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
    const fetchFn = this.opts.fetch ?? globalThis.fetch;
    const base = this.opts.baseURL.replace(/\/+$/, "");
    const timeoutMs = this.opts.timeoutMs ?? 60_000;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`Gemini Vision LLM 超时 (${timeoutMs}ms)`)),
      timeoutMs,
    );
    const onAbort = () => controller.abort(req.signal?.reason ?? new Error("请求已取消"));
    req.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const imageParts: Array<Record<string, unknown>> = [];
      for (const img of req.images) {
        const inline = parseDataUrl(img.url);
        if (inline) {
          imageParts.push({ inlineData: inline });
          continue;
        }
        const imgRes = await fetchFn(img.url, { signal: controller.signal });
        if (!imgRes.ok) {
          throw new Error(`Gemini Vision 拉取参考图失败: HTTP ${imgRes.status}`);
        }
        const mimeType = (imgRes.headers.get("content-type") || "image/png").split(";")[0]!.trim();
        const bytes = new Uint8Array(await imgRes.arrayBuffer());
        imageParts.push({ inlineData: { mimeType, data: bytesToBase64(bytes) } });
      }

      const body: Record<string, unknown> = {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [
          {
            role: "user",
            parts: [{ text: req.userPrompt }, ...imageParts],
          },
        ],
        generationConfig: {
          temperature: req.temperature ?? 0.2,
          ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}),
          ...(req.jsonMode ? { responseMimeType: "application/json" } : {}),
        },
      };

      const url = `${base}/models/${encodeURIComponent(this.opts.model)}:generateContent`;
      const resp = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.opts.apiKey,
          ...(this.opts.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        throw new Error(`Gemini Vision HTTP ${resp.status}: ${text.slice(0, 400)}`);
      }
      const data = JSON.parse(text) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };
      const outText = (data.candidates?.[0]?.content?.parts ?? [])
        .map((p) => p.text ?? "")
        .join("");
      if (!outText) {
        throw new Error(`Gemini Vision 响应缺少文本内容: ${text.slice(0, 300)}`);
      }
      return {
        text: outText,
        model: this.opts.model,
        ...(data.usageMetadata
          ? {
              usage: {
                inputTokens: data.usageMetadata.promptTokenCount,
                outputTokens: data.usageMetadata.candidatesTokenCount,
                totalTokens: data.usageMetadata.totalTokenCount,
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

export function geminiVisionLlm(opts: GeminiLlmOptions): GeminiVisionLlm {
  return new GeminiVisionLlm(opts);
}
