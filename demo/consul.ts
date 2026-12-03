/**
 * 仅用于本地 demo：优先从环境变量读取配置，也支持显式设置 CONSUL_KV_URL 在运行期内存拉取配置。
 * 密钥绝不落盘、绝不输出到日志或前端。
 */
export interface DemoConsulConfig {
  arkApiKey: string;
  arkBaseUrl: string;
  qwen?: {
    apiKey: string;
    baseUrl: string;
    model: string;
  };
  gemini?: {
    apiKey: string;
    baseUrl: string;
    model: string;
  };
  consulLoaded: boolean;
}

function getYamlField(yaml: string, section: string, field: string): string {
  const re = new RegExp(`^${section}:\\s*\\n([\\s\\S]*?)(?=^[a-zA-Z0-9_-]+:|\\Z)`, "m");
  const m = yaml.match(re);
  if (!m) return "";
  const fm = m[1]!.match(new RegExp(`^\\s+${field}:\\s*(.+)$`, "m"));
  if (!fm) return "";
  return fm[1]!.split(/\s+#/)[0]!.trim().replace(/^["']|["']$/g, "");
}

export async function loadConsulDemoConfig(
  consulUrl = process.env.CONSUL_KV_URL || "",
): Promise<DemoConsulConfig> {
  let yaml = "";
  let consulLoaded = false;

  if (consulUrl && consulUrl !== "off") {
    const res = await fetch(consulUrl, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      throw new Error(`拉取 Consul KV 失败: HTTP ${res.status}`);
    }
    yaml = await res.text();
    consulLoaded = Boolean(yaml.trim());
  }

  const arkApiKey =
    process.env.ARK_API_KEY ||
    getYamlField(yaml, "volcengineARK", "sd2_api_key") ||
    getYamlField(yaml, "volcengineARK", "api_key");
  const arkBaseUrl =
    process.env.ARK_BASE_URL ||
    getYamlField(yaml, "volcengineARK", "base_url") ||
    "https://ark.cn-beijing.volces.com/api/v3";

  const qwenKey =
    process.env.WORKFLOW_LLM_API_KEY ||
    process.env.QWEN_API_KEY ||
    process.env.ROUTER_LLM_API_KEY ||
    process.env.OPENAI_API_KEY ||
    getYamlField(yaml, "qwen", "api_key");
  const qwenBase =
    process.env.WORKFLOW_LLM_BASE_URL ||
    process.env.QWEN_BASE_URL ||
    process.env.ROUTER_LLM_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const qwenModel =
    process.env.WORKFLOW_LLM_MODEL ||
    process.env.QWEN_MODEL ||
    process.env.ROUTER_LLM_MODEL ||
    getYamlField(yaml, "qwen", "model") ||
    "qwen3.8-flash";

  const geminiKey =
    process.env.GEMINI_API_KEY ||
    getYamlField(yaml, "gemini", "api_key") ||
    getYamlField(yaml, "gemini_proxy", "api_key");
  const geminiProxyBase = getYamlField(yaml, "gemini_proxy", "base_url");
  const geminiBaseRaw =
    process.env.GEMINI_BASE_URL ||
    (geminiProxyBase ? `${geminiProxyBase.replace(/\/+$/, "")}/v1beta` : "") ||
    "https://generativelanguage.googleapis.com/v1beta";
  const geminiModel =
    process.env.GEMINI_MODEL ||
    getYamlField(yaml, "gemini", "prompt_model") ||
    "gemini-2.5-flash";

  if (!arkApiKey && !qwenKey && !geminiKey) {
    throw new Error(
      "未配置环境变量（ARK_API_KEY / WORKFLOW_LLM_API_KEY / QWEN_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY）或 CONSUL_KV_URL",
    );
  }

  return {
    arkApiKey,
    arkBaseUrl: arkBaseUrl.replace(/\/+$/, ""),
    consulLoaded,
    ...(qwenKey
      ? {
          qwen: {
            apiKey: qwenKey,
            baseUrl: qwenBase.replace(/\/+$/, ""),
            model: qwenModel,
          },
        }
      : {}),
    ...(geminiKey
      ? {
          gemini: {
            apiKey: geminiKey,
            baseUrl: geminiBaseRaw.replace(/\/+$/, ""),
            model: geminiModel,
          },
        }
      : {}),
  };
}
