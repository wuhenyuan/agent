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

function truncate(s: string, max = 2000): string {
  return s.length > max ? `${s.slice(0, max)}…(+${s.length - max} chars)` : s;
}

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
  /** 追踪输出回调（组合根注入；适配器自身不读环境变量） */
  trace?: (message: string) => void;
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  /** SSE 流式累积的思考文本（仅 stream 路径使用） */
  thinking?: string;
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

/** 配置类 HTTP 状态（鉴权/模型 id/请求参数错误）：重试无意义，应与临时不可用区分 */
function isConfigHttpStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 422;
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
  trace?: (message: string) => void;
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
    // 思考型模型的 thinking 与正文共享 max_tokens：4096 会被 thinking 挤爆，
    // 工具入参 JSON 截断 → schema 校验失败（2026-12-22 trace 实测 3/3 首试撞墙）。
    // 上限抬高不增加成本——模型写完即停，max_tokens 只是上限不是目标值。
    maxTokens: options.maxTokens ?? 8192,
    fetchImpl: options.fetchImpl ?? fetch,
    trace: options.trace,
  };
}

export class AnthropicModelPort implements ModelPort {
  private readonly resolved: ReturnType<typeof resolveAnthropicOptions>;

  constructor(options: AnthropicModelPortOptions = {}) {
    this.resolved = resolveAnthropicOptions(options, options.env ?? process.env);
  }

  private trace(message: string): void {
    this.resolved.trace?.(message);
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

    this.trace(
      `→ POST ${baseUrl}/v1/messages model=${model} auth=${authToken !== undefined ? "Bearer" : "x-api-key"} ` +
        `messages=${request.messages.length} tools=${(request.toolDefinitions ?? []).length} ` +
        `schema=${request.structuredOutputSchema !== undefined ? "有(强制工具)" : "无"} maxTokens=${body["max_tokens"]} timeout=${request.timeoutMs}ms`,
    );
    this.trace(`   请求体: ${truncate(JSON.stringify(body), 3000)}`);

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        this.trace(`✗ 请求异常: TimeoutError（${request.timeoutMs}ms 超时）`);
        throw new ModelPortError("timeout", `anthropic: request timed out after ${request.timeoutMs}ms`);
      }
      this.trace(`✗ 请求异常: ${err instanceof Error ? err.message : String(err)}`);
      throw new ModelPortError(
        "unavailable",
        `anthropic: request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.trace(`← HTTP ${response.status} ${response.statusText}`);
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      this.trace(`✗ HTTP 错误响应体: ${truncate(errText, 500)}`);
      // 配置类 HTTP 错误（鉴权/模型 id/参数）不当作临时不可用静默吞掉
      const kind = isConfigHttpStatus(response.status) ? "config" : "unavailable";
      throw new ModelPortError(
        kind,
        `anthropic: HTTP ${response.status} ${response.statusText}${errText !== "" ? `: ${truncate(errText, 200)}` : ""}`,
        { status: response.status, body: errText.slice(0, 500) },
      );
    }

    let raw: AnthropicResponse;
    try {
      raw = (await response.json()) as AnthropicResponse;
    } catch (err) {
      // 响应体阶段超时/中止 → timeout；非 JSON（网关 HTML/SSE 200）→ unavailable；其余 → invalid_output
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new ModelPortError("timeout", `anthropic: response body timed out after ${request.timeoutMs}ms`);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("json")) {
        throw new ModelPortError(
          "unavailable",
          `anthropic: non-JSON response body (content-type: ${contentType || "unknown"})`,
          { raw: err instanceof Error ? err.message : String(err) },
        );
      }
      throw new ModelPortError(
        "invalid_output",
        `anthropic: malformed JSON response body`,
        { raw: err instanceof Error ? err.message : String(err) },
      );
    }
    return this.toModelResponse(raw, request, model);
  }

  /** 解析 Anthropic 响应为 ModelResponse（强制工具判定 + adapter 侧 schema 预校验）。generate 与 stream 共用。 */
  private toModelResponse(
    raw: AnthropicResponse,
    request: ModelRequest,
    model: string,
  ): ModelResponse {
    const blocks = raw.content ?? [];
    const textParts = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "");
    const toolUses = blocks.filter((b) => b.type === "tool_use");
    const usage = {
      inputTokens: raw.usage?.input_tokens ?? 0,
      outputTokens: raw.usage?.output_tokens ?? 0,
    };
    const modelText = textParts.join("\n");
    this.trace(
      `   解析: model=${raw.model ?? "?"} stopReason=${raw.stop_reason} ` +
        `usage=in:${usage.inputTokens}/out:${usage.outputTokens} ` +
        `blocks=[${blocks.map((b) => b.type).join(",")}] textChars=${modelText.length} ` +
        `toolUse=[${toolUses.map((b) => b.name).join(",")}]`,
    );

    // 结构化输出契约下被 max_tokens 截断 → 无效输出（进修复轮），不能当有效结构化结果接受
    if (request.structuredOutputSchema !== undefined && raw.stop_reason === "max_tokens") {
      throw new ModelPortError(
        "invalid_output",
        "anthropic: response truncated by max_tokens before structured output completed",
        { raw: modelText, usage },
      );
    }

    // 结构化输出判定：优先取强制工具入参；未调工具时回退解析纯文本 JSON（弱模型兼容路径）。
    // 两条路径统一过契约层校验器（§6.4：structuredOutput 必须过 schema 才有效；
    // 失败抛 invalid_output 并携带 validationErrors，供内核修复轮精准回喂）。
    let structuredOutput: unknown;
    if (request.structuredOutputSchema !== undefined) {
      const forced = toolUses.find((b) => b.name === FORCED_TOOL_NAME);
      const text = modelText;
      const candidate =
        forced !== undefined ? forced.input : parseTextJsonCandidate(text);
      this.trace(
        `   结构化输出来源: ${forced !== undefined ? "强制工具 structured_output 入参" : "纯文本 JSON 回退解析（弱模型兼容路径）"}`,
      );
      if (candidate === undefined) {
        this.trace("✗ 既无强制工具调用、纯文本也解析不出 JSON → invalid_output");
        throw new ModelPortError(
          "invalid_output",
          "anthropic: forced structured_output tool was not invoked and content is not a JSON object",
          // 回喂模型正文（不截断），供修复轮看到自己的完整回复
          { raw: modelText, usage },
        );
      }
      const issues = validateJsonSchema(request.structuredOutputSchema, candidate);
      this.trace(
        `   adapter 侧 schema 预校验: ${issues.length === 0 ? "通过 ✓" : `失败 ✗ ${issues.length} 项 → invalid_output（validationErrors 供内核修复轮回喂）`}`,
      );
      if (issues.length > 0) {
        throw new ModelPortError(
          "invalid_output",
          `anthropic: structured output failed schema validation (${issues.length} issue(s))`,
          {
            // 回喂完整候选对象（不截断）；无正文时退回候选 JSON
            raw: modelText !== "" ? modelText : JSON.stringify(candidate),
            validationErrors: issues,
            usage,
          },
        );
      }
      structuredOutput = candidate;
    }

    const otherToolCalls = toolUses
      .filter((b) => b.name !== FORCED_TOOL_NAME)
      .map((b) => ({ name: b.name as string, arguments: b.input }));

    return {
      content: modelText,
      structuredOutput,
      toolCalls: otherToolCalls.length > 0 ? otherToolCalls : undefined,
      usage,
      stopReason: this.mapStopReason(raw.stop_reason),
      modelId: raw.model ?? model,
    };
  }

  /**
   * 流式（Messages API SSE）：thinking/text 增量实时产出（仅展示用），最终以 done 携带的
   * 完整 ModelResponse 交付（与 generate 同一套解析与 schema 预校验，§6.4 信任纪律不变）。
   */
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const { baseUrl, model, authToken, apiKey, maxTokens, fetchImpl } = this.resolved;
    if (authToken === undefined && apiKey === undefined) {
      throw new ModelPortError(
        "unavailable",
        "anthropic: no ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY configured",
      );
    }
    const body = this.buildRequestBody(request, model, maxTokens);
    body["stream"] = true;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
    };
    if (authToken !== undefined) headers["authorization"] = `Bearer ${authToken}`;
    else if (apiKey !== undefined) headers["x-api-key"] = apiKey;

    this.trace(`→ POST ${baseUrl}/v1/messages (stream) model=${model} maxTokens=${body["max_tokens"]} timeout=${request.timeoutMs}ms`);
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new ModelPortError("timeout", `anthropic: request timed out after ${request.timeoutMs}ms`);
      }
      throw new ModelPortError(
        "unavailable",
        `anthropic: request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.trace(`← HTTP ${response.status} ${response.statusText} (stream)`);
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const kind = isConfigHttpStatus(response.status) ? "config" : "unavailable";
      throw new ModelPortError(
        kind,
        `anthropic: HTTP ${response.status} ${response.statusText}${errText !== "" ? `: ${truncate(errText, 200)}` : ""}`,
        { status: response.status, body: errText.slice(0, 500) },
      );
    }
    const streamBody = response.body;
    if (streamBody === null || streamBody === undefined) {
      throw new ModelPortError("unavailable", "anthropic: streaming response has no body");
    }

    // SSE 事件处理：累积 blocks/usage/stop_reason，thinking/text 增量即时产出
    const blocks: Array<AnthropicContentBlock & { partialJson?: string }> = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason: string | undefined;
    let modelId = model;
    const handleEvent = (evt: Record<string, unknown>): ModelStreamEvent | undefined => {
      switch (evt["type"]) {
        case "message_start": {
          const message = evt["message"] as { model?: string; usage?: { input_tokens?: number } } | undefined;
          inputTokens = message?.usage?.input_tokens ?? inputTokens;
          modelId = message?.model ?? modelId;
          return undefined;
        }
        case "content_block_start": {
          blocks[evt["index"] as number] = { ...(evt["content_block"] as AnthropicContentBlock) };
          return undefined;
        }
        case "content_block_delta": {
          const delta = evt["delta"] as
            | { type?: string; text?: string; thinking?: string; partial_json?: string }
            | undefined;
          const block = blocks[evt["index"] as number];
          if (delta?.type === "thinking_delta") {
            if (block !== undefined) block.thinking = (block.thinking ?? "") + (delta.thinking ?? "");
            return { type: "thinking_delta", text: delta.thinking ?? "" };
          }
          if (delta?.type === "text_delta") {
            if (block !== undefined) block.text = (block.text ?? "") + (delta.text ?? "");
            return { type: "text_delta", text: delta.text ?? "" };
          }
          if (delta?.type === "input_json_delta" && block !== undefined) {
            block.partialJson = (block.partialJson ?? "") + (delta.partial_json ?? "");
          }
          return undefined;
        }
        case "message_delta": {
          const delta = evt["delta"] as { stop_reason?: string } | undefined;
          stopReason = delta?.stop_reason ?? stopReason;
          const usage = evt["usage"] as { output_tokens?: number } | undefined;
          outputTokens = usage?.output_tokens ?? outputTokens;
          return undefined;
        }
        case "error": {
          const error = evt["error"] as { message?: string } | undefined;
          throw new ModelPortError("unavailable", `anthropic: stream error: ${error?.message ?? "unknown"}`);
        }
        default:
          return undefined;
      }
    };

    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of streamBody) {
        buffer += decoder.decode(chunk, { stream: true });
        let sep = buffer.indexOf("\n\n");
        while (sep >= 0) {
          const rawEvent = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          sep = buffer.indexOf("\n\n");
          const data = rawEvent
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("");
          if (data === "" || data === "[DONE]") continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const out = handleEvent(evt);
          if (out !== undefined) yield out;
        }
      }
    } catch (err) {
      if (err instanceof ModelPortError) throw err;
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new ModelPortError("timeout", `anthropic: stream timed out after ${request.timeoutMs}ms`);
      }
      throw new ModelPortError(
        "unavailable",
        `anthropic: stream read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 组装标准响应形态（tool_use 的入参由 input_json_delta 分片拼装）
    const finalBlocks: AnthropicContentBlock[] = blocks
      .filter((b) => b !== undefined)
      .map((b) => {
        if (b.type === "tool_use" && b.partialJson !== undefined) {
          let input: unknown = b.input;
          try {
            input = b.partialJson === "" ? {} : (JSON.parse(b.partialJson) as unknown);
          } catch {
            input = undefined; // JSON 不完整 → toModelResponse 判 invalid_output
          }
          return { type: "tool_use", name: b.name, input };
        }
        return { type: b.type, text: b.text };
      });
    const raw: AnthropicResponse = {
      model: modelId,
      content: finalBlocks,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      stop_reason: stopReason,
    };
    this.trace(
      `   流式完成: stopReason=${stopReason} usage=in:${inputTokens}/out:${outputTokens} blocks=[${finalBlocks.map((b) => b.type).join(",")}]`,
    );
    const parsed = this.toModelResponse(raw, request, model);
    yield { type: "done", response: parsed };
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

    const requestedMax = request.maxTokens ?? defaultMaxTokens;
    const budgetCap = request.costBudget?.maxTokens;
    const effectiveMax = budgetCap !== undefined ? Math.min(requestedMax, budgetCap) : requestedMax;
    if (effectiveMax <= 0) {
      throw new ModelPortError("budget", "anthropic: costBudget.maxTokens exhausted before call");
    }
    const body: Record<string, unknown> = {
      model,
      max_tokens: effectiveMax,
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
    // 空 assistant content 会被 API 拒收：用占位文本兜底（如修复轮 raw 为空）
    if (m.role === "assistant") {
      return { role: "assistant", content: m.content === "" ? "(empty response)" : m.content };
    }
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
