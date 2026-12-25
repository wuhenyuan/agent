/**
 * ModelPort 契约 —— LLM 集成（规范 §6.4 / D8）。
 * Agent Runtime 只 import 本契约，不绑定厂商；厂商 SDK 在适配器里。
 * 信任纪律：模型原始响应不是可信业务结果——structuredOutput 必须过 schema 校验，
 * toolCalls 必须过 Policy 与计划校验链，才允许进入 State。
 */
import type { ToolDefinition } from "./tool.js";

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** role=tool 时对应的调用 id */
  toolCallId?: string;
  /** role=assistant 时携带的调用请求 */
  toolCalls?: ModelToolCall[];
}

export interface ModelToolCall {
  name: string;
  arguments: unknown;
}

export interface CostBudget {
  maxTokens?: number;
  maxCostUsd?: number;
}

export interface ModelRequest {
  messages: ModelMessage[];
  systemPrompt?: string;
  toolDefinitions?: ToolDefinition[];
  /** 结构化输出契约（JSON Schema）；响应必须通过校验才算有效 */
  structuredOutputSchema?: Record<string, unknown>;
  maxTokens?: number;
  temperature?: number;
  timeoutMs: number;
  /** 本次调用 token/成本上限，超出抛 ModelPortError("budget") */
  costBudget?: CostBudget;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelResponse {
  content: string;
  /** 已通过 structuredOutputSchema 校验的结构化输出 */
  structuredOutput?: unknown;
  toolCalls?: ModelToolCall[];
  usage: ModelUsage;
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "timeout" | (string & {});
  /** 实际使用的模型，进运行记录 */
  modelId: string;
}

/**
 * 流式事件。thinking/text 增量仅用于实时展示与观测（§6.4 信任纪律不变：
 * 增量不落 State、不参与决策——最终结果以 done 携带的完整 ModelResponse 为准）。
 */
export type ModelStreamEvent =
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "done"; response: ModelResponse };

export interface ModelPort {
  generate(request: ModelRequest): Promise<ModelResponse>;
  stream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

/** Port 失败类型化：适配器必须把一切失败映射到 kind，禁止裸抛（§6.4） */
export type ModelFailureKind =
  | "timeout"
  | "unavailable"
  /** 配置类错误（401/403/404 等）：不可重试，不应被当作临时不可用静默吞掉 */
  | "config"
  | "invalid_output"
  | "budget"
  | "tool_execution"
  /** 适配器自身 bug / 非类型化异常（内核归类，不让其伪装成 llm_unavailable） */
  | "internal";

export class ModelPortError extends Error {
  readonly kind: ModelFailureKind;
  /** invalid_output 时携带 { raw, validationErrors }；供修复轮回喂 */
  readonly detail?: unknown;

  constructor(kind: ModelFailureKind, message: string, detail?: unknown) {
    super(message);
    this.name = "ModelPortError";
    this.kind = kind;
    this.detail = detail;
  }
}
