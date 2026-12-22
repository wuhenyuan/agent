/**
 * AnthropicModelPort —— Anthropic Messages API 直连（规范 §6.4 / D8）。
 *
 * 鉴权与网关口径对齐 Claude Code 环境变量：
 *   - ANTHROPIC_BASE_URL → options.baseUrl（内网网关；缺省 https://api.anthropic.com）
 *   - ANTHROPIC_AUTH_TOKEN → Authorization: Bearer（网关口径）
 *   - ANTHROPIC_API_KEY → x-api-key（官方 API 口径）
 * 零新增依赖：使用 Node 内置 fetch。
 *
 * 结构化输出：强制工具调用法——把 structuredOutputSchema 作为合成工具的 input_schema 并锁定
 * tool_choice；模型未按强制工具返回时映射 ModelPortError("invalid_output")（进内核修复轮）。
 * schema 的最终校验权在内核边界（AgentRuntime），适配器只负责形状判定与类型化失败映射。
 */
import type {
  ModelMessage,
  ModelPort,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ToolDefinition,
} from "@agent-platform/contracts";
import { ModelPortError, validateJsonSchema } from "@agent-platform/contracts";

const FORCED_TOOL_NAME = "structured_output";
const DEFAULT_MODEL = "claude-sonnet-5-5";
const ANTHROPIC_VERSION = "2023-06-01";

export interface AnthropicModelPortOptions {
  /** API 根地址；缺省 ANTHROPIC_BASE_URL，再缺省 https://api.anthropic.com */
  baseUrl?: string;
  /** Bearer 令牌（Claude Code 网关口径，ANTHROPIC_AUTH_TOKEN） */
  authToken?: string;
  /** x-api-key（官方 API 口径，ANTHROPIC_API_KEY）；与 authToken 同时给出时优先 authToken */
  apiKey?: string;
  /** 模型 id；缺省 ANTHROPIC_MODEL，再缺省 claude-sonnet-5-5 */
  model?: string;
  /** 未指定 request.maxTokens 时的默认输出上限 */
  maxTokens?: number;
  /** fetch 注入点（测试用）；缺省全局 fetch */
  fetchImpl?: typeof fetch;
  /** 环境变量来源（测试用）；缺省 process.env */
  env?: Record<string, string | undefined>;
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  model?: string;
  content?: AnthropicContentBlock[];
  usage?: { input_tokens?: number; output_tokens?: number };
  stop_reason?: string;
}

interface AnthropicErrorResponse {
  error?: { type?: string; message?: string };
}

function normalizeBaseUrl(raw: string | undefined): string {
  let url = raw ?? "https://api.anthropic.com";
  if (!/^https?:\/\//.test(url)) url = `https://${url}`;
  return url.replace(/\/+$/, "");
}

/** 弱模型兼容：未调强制工具时，尝试把纯文本当 JSON 候选（容忍 ```json 围栏与前后解释文本） */
function parseTextJsonCandidate(text: string): unknown {
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  if (fence !== null && fence[1] !== undefined) t = (fence[1] as string).trim();
  const firstOpen = t.search(/[{[]/);
  if (firstOpen < 0) return undefined;
  const lastClose = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (lastClose <= firstOpen) return undefined;
  try {
    return JSON.parse(t.slice(firstOpen, lastClose + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/** 内部：组合最终配置（环境变量作缺省，显式参数优先） */
export function resolveAnthropicOptions(
  options: AnthropicModelPortOptions = {},
  env: Record<string, string | undefined> = process.env,
): Required<Pick<AnthropicModelPortOptions, "baseUrl" | "model">> & {
  authToken?: string;
  apiKey?: string;
  maxTokens: number;
  fetchImpl: typeof fetch;
} {
  const authToken = options.authToken ?? env.ANTHROPIC_AUTH_TOKEN;
  const apiKey = options.apiKey ?? env.ANTHROPIC_API_KEY;
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? env.ANTHROPIC_BASE_URL);
  const model = options.model ?? env.ANTHROPIC_MODEL ?? DEFAULT_MODEL;
  return {
    baseUrl,
    model,
    authToken,
    apiKey,
    maxTokens: options.maxTokens ?? 4096,
    fetchImpl: options.fetchImpl ?? fetch,
  };
}

export class AnthropicModelPort implements ModelPort {
  private readonly resolved: ReturnType<typeof resolveAnthropicOptions>;

  constructor(options: AnthropicModelPortOptions = {}) {
    this.resolved = resolveAnthropicOptions(options, options.env ?? process.env);
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const { baseUrl, model, authToken, apiKey, maxTokens, fetchImpl } = this.resolved;
    if (authToken === undefined && apiKey === undefined) {
      throw new ModelPortError(
        "unavailable",
        "anthropic: no ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY configured",
      );
    }

    const body = this.buildRequestBody(request, model, maxTokens);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
    };
    if (authToken !== undefined) headers["authorization"] = `Bearer ${authToken}`;
    else if (apiKey !== undefined) headers["x-api-key"] = apiKey;

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new ModelPortError("timeout", `anthropic: request timed out after ${request.timeoutMs}ms`);
      }
      throw new ModelPortError(
        "unavailable",
        `anthropic: request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new ModelPortError(
        "unavailable",
        `anthropic: HTTP ${response.status} ${response.statusText}`,
        { status: response.status, body: text.slice(0, 500) },
      );
    }

    let raw: AnthropicResponse;
    try {
      raw = (await response.json()) as AnthropicResponse;
    } catch (err) {
      throw new ModelPortError(
        "invalid_output",
        `anthropic: non-JSON response body`,
        { raw: String(err) },
      );
    }

    const blocks = raw.content ?? [];
    const textParts = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "");
    const toolUses = blocks.filter((b) => b.type === "tool_use");

    // 结构化输出判定：优先取强制工具入参；未调工具时回退解析纯文本 JSON（弱模型兼容路径）。
    // 两条路径统一过契约层校验器（§6.4：structuredOutput 必须过 schema 才有效；
    // 失败抛 invalid_output 并携带 validationErrors，供内核修复轮精准回喂）。
    let structuredOutput: unknown;
    if (request.structuredOutputSchema !== undefined) {
      const forced = toolUses.find((b) => b.name === FORCED_TOOL_NAME);
      const text = textParts.join("\n");
      const candidate =
        forced !== undefined ? forced.input : parseTextJsonCandidate(text);
      if (candidate === undefined) {
        throw new ModelPortError(
          "invalid_output",
          "anthropic: forced structured_output tool was not invoked and content is not a JSON object",
          { raw: JSON.stringify(raw).slice(0, 500) },
        );
      }
      const issues = validateJsonSchema(request.structuredOutputSchema, candidate);
      if (issues.length > 0) {
        throw new ModelPortError(
          "invalid_output",
          `anthropic: structured output failed schema validation (${issues.length} issue(s))`,
          {
            raw: JSON.stringify(candidate).slice(0, 800),
            validationErrors: issues,
          },
        );
      }
      structuredOutput = candidate;
    }

    const otherToolCalls = toolUses
      .filter((b) => b.name !== FORCED_TOOL_NAME)
      .map((b) => ({ name: b.name as string, arguments: b.input }));

    return {
      content: textParts.join("\n"),
      structuredOutput,
      toolCalls: otherToolCalls.length > 0 ? otherToolCalls : undefined,
      usage: {
        inputTokens: raw.usage?.input_tokens ?? 0,
        outputTokens: raw.usage?.output_tokens ?? 0,
      },
      stopReason: this.mapStopReason(raw.stop_reason),
      modelId: raw.model ?? model,
    };
  }

  /** V1 不实现流式（接口可选）；后续按 Messages API SSE 补齐 */
  stream?(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    throw new ModelPortError("unavailable", "anthropic adapter: streaming not implemented in V1");
  }

  private buildRequestBody(
    request: ModelRequest,
    model: string,
    defaultMaxTokens: number,
  ): Record<string, unknown> {
    const systemParts: string[] = [];
    if (request.systemPrompt !== undefined) systemParts.push(request.systemPrompt);
    const messages = request.messages
      .filter((m) => m.role !== "system")
      .map((m) => this.mapMessage(m));
    for (const m of request.messages) {
      if (m.role === "system") systemParts.push(m.content);
    }

    const body: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? defaultMaxTokens,
      messages,
    };
    if (systemParts.length > 0) body["system"] = systemParts.join("\n\n");
    if (request.temperature !== undefined) body["temperature"] = request.temperature;

    const tools = (request.toolDefinitions ?? []).map((t: ToolDefinition) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));
    if (request.structuredOutputSchema !== undefined) {
      tools.push({
        name: FORCED_TOOL_NAME,
        description: "按给定 JSON Schema 输出结构化结果（强制调用）",
        input_schema: request.structuredOutputSchema,
      });
      body["tool_choice"] = { type: "tool", name: FORCED_TOOL_NAME };
    }
    if (tools.length > 0) body["tools"] = tools;
    return body;
  }

  private mapMessage(m: ModelMessage): Record<string, unknown> {
    // V1 内核只发 user 文本；tool/assistant 角色保守映射为带前缀的 user 文本（注释声明）
    if (m.role === "assistant") return { role: "assistant", content: m.content };
    const prefix = m.role === "tool" ? `[tool result for ${m.toolCallId ?? "?"}] ` : "";
    return { role: "user", content: `${prefix}${m.content}` };
  }

  private mapStopReason(raw: string | undefined): ModelResponse["stopReason"] {
    switch (raw) {
      case "end_turn":
        return "end_turn";
      case "tool_use":
        return "tool_use";
      case "max_tokens":
        return "max_tokens";
      default:
        return raw ?? "end_turn";
    }
  }
}
