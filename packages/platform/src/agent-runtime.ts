/**
 * Agent Runtime（规范 §8 / D6 / D7 / D8）：
 * LLM 只产出决策，不执行任何副作用。interpret/compose 产出 annotation；
 * plan/propose 产出 DetectionPlan（内置 schema，交由 WorkflowRuntime 的计划校验链）。
 *
 * 纪律（冻结）：
 *   - 只 import ModelPort 契约，不绑定任何厂商 SDK；
 *   - 模型原始响应不是可信业务结果：structuredOutput 必须过内核 schema 校验（本包唯一边界校验器）；
 *   - 每次 ModelPort 调用前过 G4 policy（point="model.call"）；
 *   - invalid_output 允许一次修复轮（原始响应 + 校验错误回喂），仍失败按 node.degradation 处理；
 *   - denied / timeout / unavailable / budget → 按 §8.3 降级矩阵处理（行为由 node.degradation 声明）。
 */
import type {
  ApprovalRequest,
  BudgetHandle,
  CapabilityRegistry,
  ModelFailureKind,
  ModelMessage,
  ModelPort,
  ModelRequest,
  ModelResponse,
  PersistedAnnotation,
  PolicyEngine,
} from "@agent-platform/contracts";
import { ModelPortError } from "@agent-platform/contracts";
import type { AgentNode } from "@agent-platform/contracts";
import type { RunEventEmitter } from "./events.js";
import type { KernelObservability } from "./observability.js";
import { DETECTION_PLAN_JSON_SCHEMA } from "./plan-schema.js";
import type { SchemaIssue } from "./schema.js";
import { validateJsonSchema } from "./schema.js";
import type { StateManager } from "./state.js";
import { nowIso, tryParseJson } from "./util.js";

export { DETECTION_PLAN_JSON_SCHEMA };

export const DEFAULT_MODEL_TIMEOUT_MS = 30_000;

export interface AgentRuntimeOptions {
  modelPorts: Record<string, ModelPort>;
  policy: PolicyEngine;
  /** plan/propose 提示需要已注册能力目录 */
  registry: CapabilityRegistry;
  clock: () => string;
  observability?: KernelObservability;
  /** G4 require_approval 时调用；未配置时内核自动 deny（默认拒绝原则） */
  requestApproval(request: ApprovalRequest): Promise<"approve" | "deny">;
  /** 内核扩展：模型流式增量回调。配置后，实现 stream 的 ModelPort 走 SSE 流式（增量仅展示，结果仍以 done 为准） */
  onModelStreamDelta?: (delta: { node: string; kind: "thinking" | "text"; text: string }) => void;
  /** 追踪输出回调（组合根注入；内核自身不读环境变量、不写 stderr） */
  trace?: (message: string) => void;
}

export interface AgentRunArgs {
  runId: string;
  nodeId: string;
  nodeName: string;
  node: AgentNode;
  state: StateManager;
  budget: BudgetHandle;
  emit: RunEventEmitter;
  /** 计划被拒后的修复回喂文本（PlanGate 校验链使用） */
  extraContext?: string;
}

export type AgentNodeOutcome =
  | { status: "ok"; output: unknown; modelId: string; annotation?: PersistedAnnotation }
  | { status: "degraded"; reason: string }
  | { status: "reject_run"; reason: string };

type CallFailure = {
  ok: false;
  /** "policy"/"budget" 为内核侧判定；其余与 ModelPortError.kind 对齐 */
  kind: "policy" | "budget" | ModelFailureKind;
  message: string;
  raw?: string;
  validationErrors?: SchemaIssue[];
};

type CallResult =
  | { ok: true; output: unknown; response: ModelResponse }
  | CallFailure;

export class AgentRuntime {
  constructor(private readonly options: AgentRuntimeOptions) {}

  private trace(msg: string): void {
    this.options.trace?.(msg);
  }

  async runNode(args: AgentRunArgs): Promise<AgentNodeOutcome> {
    const planLike = args.node.agentKind === "plan" || args.node.agentKind === "propose";
    // plan/propose 必须产出 DetectionPlan：强制使用内置 schema（契约注释如此）
    const schema = planLike
      ? DETECTION_PLAN_JSON_SCHEMA
      : args.node.structuredOutputSchema ?? undefined;

    const baseMessages = this.buildMessages(args, planLike);
    this.trace(
      `runNode "${args.nodeName}" agentKind=${args.node.agentKind} modelRef=${args.node.modelRef} ` +
        `schema=${planLike ? "DetectionPlan(内核内置)" : schema !== undefined ? "node.structuredOutputSchema" : "无"} ` +
        `degradation=${args.node.degradation} timeoutMs=${args.node.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS}`,
    );
    this.trace(`   prompt 组装: ${baseMessages.length} 条消息 / ${baseMessages[0]?.content.length ?? 0} chars`);
    let result = await this.callModel(args, baseMessages, schema, 1);
    if (!result.ok && result.kind === "invalid_output") {
      // 修复轮（仅一次）：原始响应 + 校验错误回喂模型（§6.4）
      this.trace("↻ invalid_output → 进入修复轮 attempt=2（回喂：assistant 原始回复 + 校验错误指令）");
      const repairMessages: ModelMessage[] = [
        ...baseMessages,
        { role: "assistant", content: result.raw ?? "" },
        { role: "user", content: this.repairInstruction(result) },
      ];
      result = await this.callModel(args, repairMessages, schema, 2);
    }
    if (!result.ok) {
      return await this.degrade(args, `${result.kind}: ${result.message}`, result.kind);
    }

    if (planLike) {
      return { status: "ok", output: result.output, modelId: result.response.modelId };
    }
    // interpret/compose：输出进 annotations（PersistedAnnotation 带 modelId）
    const annotation: PersistedAnnotation = {
      runId: args.runId,
      nodeId: args.nodeId,
      key: args.node.annotationKey ?? args.nodeName,
      content: result.output,
      modelId: result.response.modelId,
      createdAt: nowIso(this.options.clock),
    };
    await args.state.recordAnnotation(annotation);
    return {
      status: "ok",
      output: result.output,
      modelId: result.response.modelId,
      annotation,
    };
  }

  // ------------------------------------------------------------------

  private async callModel(
    args: AgentRunArgs,
    messages: ModelMessage[],
    schema: Record<string, unknown> | undefined,
    attempt: number,
  ): Promise<CallResult> {
    const port = this.options.modelPorts[args.node.modelRef];
    if (port === undefined) {
      throw new Error(
        `model port "${args.node.modelRef}" is not configured (KernelConfig.modelPorts)`,
      );
    }

    // G4 前置：token / 调用次数预算已耗尽 → 预算降级路径（不再发起调用）
    const snap = args.budget.snapshot();
    const tokensLeft = snap.model_tokens;
    if (tokensLeft !== undefined && tokensLeft <= 0) {
      await args.emit(
        "budget.exceeded",
        { node: args.nodeName, dimension: "model_tokens", remaining: tokensLeft },
        { nodeId: args.nodeId },
      );
      return { ok: false, kind: "budget", message: "model token budget exhausted" };
    }
    const callsLeft = snap.model_calls;
    if (callsLeft !== undefined && callsLeft <= 0) {
      await args.emit(
        "budget.exceeded",
        { node: args.nodeName, dimension: "model_calls", remaining: callsLeft },
        { nodeId: args.nodeId },
      );
      return { ok: false, kind: "budget", message: "model call budget exhausted" };
    }

    // G4：每次 ModelPort 调用前过 policy（subject 用 { tool: modelRef }，内核约定）
    const budgetWithin =
      (tokensLeft === undefined || tokensLeft > 0) && (callsLeft === undefined || callsLeft > 0);
    const decision = this.options.policy.evaluate("model.call", {
      subject: { tool: args.node.modelRef },
      budgetWithin,
    });
    await args.emit(
      "policy.evaluated",
      {
        point: "model.call",
        effect: decision.effect,
        matchedRule: decision.matchedRule,
        subject: args.node.modelRef,
      },
      { nodeId: args.nodeId },
    );
    if (decision.effect === "deny") {
      await args.emit(
        "policy.denied",
        { point: "model.call", subject: args.node.modelRef, reason: decision.reason },
        { nodeId: args.nodeId },
      );
      return {
        ok: false,
        kind: "policy",
        message: `model.call denied by policy: ${decision.reason}`,
      };
    }
    if (decision.effect === "require_approval") {
      const verdict = await this.options.requestApproval({
        runId: args.runId,
        subject: { tool: args.node.modelRef },
        reason: decision.reason,
        point: "model.call",
      });
      if (verdict === "deny") {
        return {
          ok: false,
          kind: "policy",
          message: `model.call denied by approval: ${decision.reason}`,
        };
      }
    }

    await args.emit(
      "model.invoked",
      {
        node: args.nodeName,
        agentKind: args.node.agentKind,
        modelRef: args.node.modelRef,
        attempt,
      },
      { nodeId: args.nodeId },
    );
    const spanId =
      this.options.observability?.beginLeaf(
        args.runId,
        args.nodeId,
        "model",
        args.node.modelRef,
      ) ?? `leaf:${args.runId}:${args.nodeId}:model:${attempt}`;
    const startedMs = Date.now();
    const timeoutMs = args.node.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;

    // 事前约束：把剩余 token 额度作为 costBudget 下传，适配器据此限制 max_tokens 并在超限时抛 budget
    const request: ModelRequest = {
      messages,
      structuredOutputSchema: schema,
      timeoutMs,
      ...(tokensLeft !== undefined ? { costBudget: { maxTokens: tokensLeft } } : {}),
    };

    let response: ModelResponse;
    try {
      // port.stream 存在且组合根配置了增量回调 → 走 SSE 流式（增量仅展示，结果仍以 done 为准）
      const useStream = port.stream !== undefined && this.options.onModelStreamDelta !== undefined;
      const upstream = useStream
        ? this.consumeModelStream(port, args.nodeName, request)
        : port.generate(request);
      response = await withModelTimeout(upstream, timeoutMs);
    } catch (err) {
      const kind: CallFailure["kind"] =
        err instanceof ModelPortError ? err.kind : "internal";
      const message =
        err instanceof Error
          ? err instanceof ModelPortError
            ? err.message
            : `${err.name}: ${err.message}`
          : String(err);
      // §6.4 精准回喂：ModelPortError.detail 约定携带 { raw, validationErrors, usage }，
      // 必须带回 CallFailure——修复轮靠它们把「原始回复 + 具体校验错误」喂回模型，
      // 否则修复轮退化为无信息量的原样重试（2026-12-22 trace 发现的缺陷）。
      const failure: CallFailure = { ok: false, kind, message };
      const detail = err instanceof ModelPortError ? err.detail : undefined;
      if (detail !== undefined && typeof detail === "object") {
        const d = detail as {
          raw?: unknown;
          validationErrors?: unknown;
          usage?: { inputTokens?: unknown; outputTokens?: unknown };
        };
        if (typeof d.raw === "string") failure.raw = d.raw;
        if (Array.isArray(d.validationErrors)) {
          failure.validationErrors = d.validationErrors as SchemaIssue[];
        }
        // 失败但网关已返回 usage：同样计入预算（输出不合法也烧了 token，不能成为绕过预算的通道）
        if (d.usage !== undefined && typeof d.usage === "object") {
          this.chargeUsage(args, {
            inputTokens: typeof d.usage.inputTokens === "number" ? d.usage.inputTokens : 0,
            outputTokens: typeof d.usage.outputTokens === "number" ? d.usage.outputTokens : 0,
          });
        }
      }
      await args.emit(
        "model.failed",
        { node: args.nodeName, kind, message, attempt },
        { nodeId: args.nodeId },
      );
      this.options.observability?.endLeaf(spanId, "failed");
      return failure;
    }

    const durationMs = Date.now() - startedMs;
    // 成本记账：按网关返回的 usage 对已收到响应的调用记账（含后续 schema 校验失败的调用）
    this.chargeUsage(args, response.usage);
    const totalTokens = response.usage.inputTokens + response.usage.outputTokens;
    args.state.addUsedModel(response.modelId);
    await args.emit(
      "model.completed",
      { node: args.nodeName, modelId: response.modelId, usage: response.usage, durationMs, attempt },
      { nodeId: args.nodeId },
    );
    this.options.observability?.endLeaf(spanId, "succeeded", { modelId: response.modelId });
    this.options.observability?.metric("model.tokens", totalTokens, {
      modelId: response.modelId,
      node: args.nodeName,
    });
    this.options.observability?.metric("model.duration_ms", durationMs, {
      modelId: response.modelId,
    });

    // 信任纪律（§6.4）：内核边界再次校验 structuredOutput
    if (schema === undefined) {
      return {
        ok: true,
        output: response.structuredOutput ?? response.content,
        response,
      };
    }
    let candidate = response.structuredOutput;
    if (candidate === undefined) candidate = tryParseJson(response.content);
    const issues = validateJsonSchema(schema, candidate);
    if (issues.length === 0) {
      return { ok: true, output: candidate, response };
    }
    return {
      ok: false,
      kind: "invalid_output",
      message: `structured output failed schema validation (${issues.length} issue(s))`,
      raw: response.content,
      validationErrors: issues,
    };
  }

  /** 收到响应后统一记账：model_calls + model_tokens（成功与失败响应同口径） */
  private chargeUsage(
    args: AgentRunArgs,
    usage: { inputTokens: number; outputTokens: number },
  ): void {
    args.budget.charge("model_calls", 1);
    const totalTokens = usage.inputTokens + usage.outputTokens;
    if (totalTokens > 0) args.budget.charge("model_tokens", totalTokens);
  }

  /** 流式消费：增量转发回调，返回 done 携带的完整 ModelResponse。无 done 视为 unavailable。 */
  private async consumeModelStream(
    port: ModelPort,
    nodeName: string,
    request: ModelRequest,
  ): Promise<ModelResponse> {
    const onDelta = this.options.onModelStreamDelta;
    if (port.stream === undefined || onDelta === undefined) {
      return await port.generate(request);
    }
    let response: ModelResponse | undefined;
    for await (const evt of port.stream(request)) {
      if (evt.type === "done") {
        response = evt.response;
        continue;
      }
      onDelta({ node: nodeName, kind: evt.type === "thinking_delta" ? "thinking" : "text", text: evt.text });
    }
    if (response === undefined) {
      throw new ModelPortError("unavailable", "model stream ended without a done event");
    }
    return response;
  }

  /** 降级标记如实反映真实原因（不再一律 llm_unavailable） */
  private degradeMarker(kind: CallFailure["kind"]): string {
    switch (kind) {
      case "policy":
        return "policy_denied";
      case "budget":
        return "budget_exhausted";
      case "timeout":
        return "llm_timeout";
      case "invalid_output":
        return "invalid_output";
      case "config":
        return "llm_config_error";
      case "internal":
        return "adapter_error";
      case "tool_execution":
        return "tool_execution_failed";
      case "unavailable":
      default:
        return "llm_unavailable";
    }
  }

  /** §8.3 降级矩阵：行为由 node.degradation 声明 */
  private async degrade(
    args: AgentRunArgs,
    reason: string,
    kind: CallFailure["kind"],
  ): Promise<AgentNodeOutcome> {
    if (args.node.degradation === "reject_run") {
      return { status: "reject_run", reason };
    }
    // interpret/compose：skip_with_marker → 带标记的空 annotation（报告标注"无分析解读"）
    // default_branch 在线性节点上没有分支语义，按 skip_with_marker 处理（决定由 WorkflowRuntime 记录）
    // fallback_workflow 由入口（组合根）负责，内核按 skip_with_marker 处理并在 reason 标注
    if (args.node.agentKind === "interpret" || args.node.agentKind === "compose") {
      const annotation: PersistedAnnotation = {
        runId: args.runId,
        nodeId: args.nodeId,
        key: args.node.annotationKey ?? args.nodeName,
        content: { degraded: true, marker: this.degradeMarker(kind), reason },
        createdAt: nowIso(this.options.clock),
      };
      await args.state.recordAnnotation(annotation);
    }
    return { status: "degraded", reason };
  }

  private buildMessages(args: AgentRunArgs, planLike: boolean): ModelMessage[] {
    const sections: string[] = [args.node.instructions];
    if (args.state.facts.length > 0) {
      sections.push(
        "# Facts（不可变检测事实，只读，你无写入通道）\n" +
          JSON.stringify(
            args.state.facts.map((f) => ({
              subject: f.subject,
              key: f.key,
              value: f.value,
              evidence: f.evidence,
            })),
            null,
            2,
          ),
      );
    }
    if (args.state.annotations.length > 0) {
      sections.push(
        "# Prior annotations（此前的解读）\n" +
          JSON.stringify(
            args.state.annotations.map((a) => ({ key: a.key, content: a.content })),
            null,
            2,
          ),
      );
    }
    if (planLike) {
      // 仅暴露显式 allowInPlan 的检测类能力；结论层能力（风险/报告）不进入 LLM 目录
      const catalog = this.options.registry.list().filter((d) => d.allowInPlan === true).map((d) => ({
        capabilityId: d.id,
        version: d.version,
        title: d.title,
        description: d.description,
        stability: d.stability,
        inputSchema: d.inputSchema,
      }));
      sections.push(
        "# Registered capabilities（steps[].capabilityId 只能引用以下 id）\n" +
          JSON.stringify(catalog, null, 2),
      );
      sections.push(
        "# Output contract\n输出必须是符合 DetectionPlan JSON Schema 的单个 JSON 对象：{ rationale: string, steps: [{ capabilityId: string, input: unknown, purpose: string }] }",
      );
    }
    if (args.extraContext !== undefined) {
      sections.push(args.extraContext);
    }
    // 输出纪律（模型无关的协议要求，弱模型尤需明示）：结构化结果必须经 structured_output
    // 工具提交，禁止纯文本作答——文本回答会被适配器判 invalid_output 进入修复轮。
    if (planLike || args.node.structuredOutputSchema !== undefined) {
      sections.push(
        "# 输出纪律（必须遵守）\n" +
          "必须调用 structured_output 工具提交结果：工具参数就是结构化输出本身，" +
          "必须完全符合给定的 JSON Schema（不得添加额外字段）；不要用纯文本回答。",
      );
    }
    return [{ role: "user", content: sections.join("\n\n") }];
  }

  private repairInstruction(failure: CallFailure): string {
    const errors =
      failure.validationErrors !== undefined && failure.validationErrors.length > 0
        ? failure.validationErrors.map((i) => `${i.path}: ${i.message}`).join("\n")
        : failure.message;
    // 原始回复由修复轮的 assistant 消息承载（CallFailure.raw），不在指令里重复
    return `你上一次的回复未通过 schema 校验。\n校验错误：\n${errors}\n请严格按 schema 重新输出（只输出 JSON，不要附加说明）。`;
  }
}

/** generate 挂死时的本地兜底超时（真正的超时语义由 ModelPortError(kind=timeout) 表达） */
function withModelTimeout(p: Promise<ModelResponse>, timeoutMs: number): Promise<ModelResponse> {
  return new Promise<ModelResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ModelPortError("timeout", `model call exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
