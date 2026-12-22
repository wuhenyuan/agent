/**
 * DetectionPlan 的标准 JSON Schema（D9 落地物）。
 * plan/propose 的 AgentNode 强制使用本 schema 作为 structuredOutputSchema；
 * step.input 的逐项校验在计划校验链第 ① 步用对应 capability 的 inputSchema 完成。
 */
export const DETECTION_PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    rationale: { type: "string", description: "为什么提这些步骤；仅说明性，平台不据此决策" },
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: {
          capabilityId: { type: "string", description: "只能引用 Registry 中已注册的 capability" },
          input: { description: "该步骤的 capability 输入；需通过其 inputSchema 校验" },
          purpose: { type: "string" },
        },
        required: ["capabilityId", "input", "purpose"],
        additionalProperties: false,
      },
    },
  },
  required: ["rationale", "steps"],
  additionalProperties: false,
};
