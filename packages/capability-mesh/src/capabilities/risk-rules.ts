/**
 * mesh.risk.assess —— 风险规则引擎（规范 §12.1 / §8.2）。
 * 确定性规则表驱动；风险等级绝不由 LLM 计算（§8.2：风险等级计算属于 Rule Engine）。
 *
 * 输入：{subject, facts:[{key, value}], rules?}。facts 是内核对 FactRecord 的 {key, value} 投影；
 * rules 可选，提供后**整体替换**内置规则表（数组配置覆盖）。
 * 规则：内置表见 BUILT_IN_RISK_RULES（boundary_edges>0 → 1、non_manifold_edges>0 → 2、
 * self_intersection exact 且 count>0 → 3、manifold_import failed → 3、boolean_difference failed → 2 等）。
 * 等级：累计权重 0 → low，1-2 → medium，≥3 → high。
 * 输出：{level, totalWeight, reasons:[{ruleId, matched, weight, evidence}], rulesEvaluated}。
 * 事实：{risk_level, risk_reasons}。
 */
import type { CapabilityContext, CapabilityDescriptor, FactRecord } from "@agent-platform/contracts";
import { defineExecutor, inputObject, stringField } from "./base.js";

export const MESH_RISK_ASSESS_ID = "mesh.risk.assess";
export const MESH_RISK_ASSESS_VERSION = "1.0.0";

export type RiskLevel = "low" | "medium" | "high" | "unknown";

/** 规则匹配器：单一对象形态（平台的 JSON Schema 子集无 anyOf，用 type enum + 可选字段表达分支） */
export type RiskMatcher =
  | { kind: "number_gt"; threshold: number }
  | { kind: "field_equals"; field: string; equals: unknown }
  | { kind: "field_not_equals"; field: string; equals: unknown }
  | { kind: "field_gt"; field: string; threshold: number }
  | { kind: "exists" }
  /** 事实缺失（factFound=false）时命中：关键检测没跑/没产出 → 风险未知而非低风险 */
  | { kind: "absent" }
  | { kind: "and"; all: Array<Exclude<RiskMatcher, { kind: "and" | "absent" }>> };

export interface RiskRuleConfig {
  ruleId: string;
  /** 要评估的事实键 */
  factKey: string;
  matcher: RiskMatcher;
  weight: number;
  message: string;
  /** 命中表示"关键检测未得出结论"（unknown/缺失）：无更高权重结论时风险等级为 unknown */
  indeterminate?: boolean;
}

export interface RiskFactInput {
  key: string;
  value?: unknown;
}

export interface RiskAssessInput {
  subject: string;
  facts: RiskFactInput[];
  /** 提供后整体替换内置规则表 */
  rules?: RiskRuleConfig[];
}

export interface RiskReason {
  ruleId: string;
  matched: boolean;
  weight: number;
  message: string;
  indeterminate?: boolean;
  evidence: { factKey: string; factFound: boolean; observedValue?: unknown };
}

export interface RiskAssessOutput {
  level: RiskLevel;
  totalWeight: number;
  rulesEvaluated: number;
  reasons: RiskReason[];
}

export const BUILT_IN_RISK_RULES: readonly RiskRuleConfig[] = [
  {
    ruleId: "risk.boundary_edges",
    factKey: "boundary_edges",
    matcher: { kind: "number_gt", threshold: 0 },
    weight: 1,
    message: "存在边界边：网格不水密（可能有孔洞或开放面）",
  },
  {
    ruleId: "risk.non_manifold_edges",
    factKey: "non_manifold_edges",
    matcher: { kind: "number_gt", threshold: 0 },
    weight: 2,
    message: "存在非流形边：一条边被超过两个面共享",
  },
  {
    ruleId: "risk.degenerate_triangles",
    factKey: "degenerate_triangles",
    matcher: { kind: "number_gt", threshold: 0 },
    weight: 1,
    message: "存在零面积退化三角形",
  },
  {
    ruleId: "risk.thin_wall",
    factKey: "thin_wall",
    matcher: {
      kind: "and",
      all: [
        { kind: "field_equals", field: "status", equals: "exact" },
        { kind: "field_gt", field: "thinFaces", threshold: 0 },
      ],
    },
    weight: 2,
    message: "存在薄壁区域：低于可打印壁厚阈值（3D 打印可能失效/变形）",
  },
  {
    ruleId: "risk.self_intersection",
    factKey: "self_intersection",
    matcher: {
      kind: "and",
      all: [
        { kind: "field_equals", field: "status", equals: "exact" },
        { kind: "field_gt", field: "count", threshold: 0 },
      ],
    },
    weight: 3,
    message: "自相交检测确认存在三角形相交（manifold3d 对自交输入会静默输出垃圾）",
  },
  {
    ruleId: "risk.self_intersection_unknown",
    factKey: "self_intersection",
    matcher: { kind: "field_equals", field: "status", equals: "unknown" },
    weight: 1,
    message: "自相交检测未得出结论（超时/预算超限），风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.manifold_import_failed",
    factKey: "manifold_import",
    matcher: { kind: "field_equals", field: "status", equals: "failed" },
    weight: 3,
    message: "Manifold 导入测试失败：该模型不被 Manifold 接受",
  },
  {
    ruleId: "risk.boolean_difference_failed",
    factKey: "boolean_difference",
    matcher: {
      kind: "and",
      all: [
        { kind: "field_equals", field: "status", equals: "failed" },
        // 导入阶段失败已由 manifold_import_failed 计分，避免同一根因重复计分
        { kind: "field_not_equals", field: "stage", equals: "import" },
      ],
    },
    weight: 2,
    message: "布尔差测试失败：布尔运算管线对该模型不可用",
  },
  // ---- 未得出结论（unknown / 缺失）→ 风险等级不能答 low/medium（indeterminate） ----
  {
    ruleId: "risk.self_intersection_unknown_with_findings",
    factKey: "self_intersection",
    matcher: {
      kind: "and",
      all: [
        { kind: "field_equals", field: "status", equals: "unknown" },
        { kind: "field_gt", field: "count", threshold: 0 },
      ],
    },
    weight: 3,
    message: "自相交检测未完成但已确认存在相交：已发现缺陷即按高风险处理",
  },
  {
    ruleId: "risk.self_intersection_missing",
    factKey: "self_intersection",
    matcher: { kind: "absent" },
    weight: 0,
    message: "自相交检测未产出结论（事实缺失）：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.thin_wall_unknown",
    factKey: "thin_wall",
    matcher: { kind: "field_equals", field: "status", equals: "unknown" },
    weight: 0,
    message: "薄壁检测未得出结论：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.thin_wall_missing",
    factKey: "thin_wall",
    matcher: { kind: "absent" },
    weight: 0,
    message: "薄壁检测未产出结论（事实缺失）：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.manifold_import_unknown",
    factKey: "manifold_import",
    matcher: { kind: "field_equals", field: "status", equals: "unknown" },
    weight: 0,
    message: "Manifold 导入测试未得出结论：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.manifold_import_missing",
    factKey: "manifold_import",
    matcher: { kind: "absent" },
    weight: 0,
    message: "Manifold 导入测试未产出结论（事实缺失）：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.boolean_difference_unknown",
    factKey: "boolean_difference",
    matcher: { kind: "field_equals", field: "status", equals: "unknown" },
    weight: 0,
    message: "布尔差测试未得出结论：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.boolean_difference_missing",
    factKey: "boolean_difference",
    matcher: { kind: "absent" },
    weight: 0,
    message: "布尔差测试未产出结论（事实缺失）：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.boundary_edges_missing",
    factKey: "boundary_edges",
    matcher: { kind: "absent" },
    weight: 0,
    message: "拓扑检测未产出边界边事实：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.non_manifold_edges_missing",
    factKey: "non_manifold_edges",
    matcher: { kind: "absent" },
    weight: 0,
    message: "拓扑检测未产出非流形边事实：风险未知",
    indeterminate: true,
  },
  {
    ruleId: "risk.degenerate_triangles_missing",
    factKey: "degenerate_triangles",
    matcher: { kind: "absent" },
    weight: 0,
    message: "拓扑检测未产出退化三角形事实：风险未知",
    indeterminate: true,
  },
];

export function riskLevelForWeight(totalWeight: number, indeterminate = false): RiskLevel {
  if (totalWeight >= 3) return "high";
  if (indeterminate) return "unknown";
  if (totalWeight >= 1) return "medium";
  return "low";
}

export const meshRiskAssessDescriptor: CapabilityDescriptor = {
  id: MESH_RISK_ASSESS_ID,
  version: MESH_RISK_ASSESS_VERSION,
  domain: "mesh",
  title: "风险规则引擎",
  description:
    "基于结构化事实按规则表计算风险等级（确定性，等级绝不由 LLM 计算）。" +
    "内置规则：boundary_edges>0 → 1；non_manifold_edges>0 → 2；self_intersection{status:exact,count>0} → 3；" +
    "manifold_import{status:failed} → 3；boolean_difference{status:failed} → 2；degenerate_triangles>0 → 1；" +
    "self_intersection{status:unknown} → 1。累计权重 0/1-2/≥3 映射 low/medium/high。" +
    "输入 facts 为 FactRecord 的 {key, value} 投影；可选 rules 整体替换内置表。",
  inputSchema: riskAssessInputSchema(),
  outputSchema: {
    type: "object",
    properties: {
      level: { enum: ["low", "medium", "high", "unknown"] },
      totalWeight: { type: "number", minimum: 0 },
      rulesEvaluated: { type: "number", minimum: 0 },
      reasons: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ruleId: { type: "string" },
            matched: { type: "boolean" },
            weight: { type: "number", minimum: 0 },
            message: { type: "string" },
            indeterminate: { type: "boolean" },
            evidence: { type: "object" },
          },
          required: ["ruleId", "matched", "weight", "evidence"],
          additionalProperties: false,
        },
      },
    },
    required: ["level", "totalWeight", "rulesEvaluated", "reasons"],
    additionalProperties: false,
  },
  executionHints: {
    timeoutMs: 10_000,
    idempotent: true,
    sideEffects: [],
    costTier: "cheap",
    concurrency: "parallel",
  },
  stability: "stable",
};

function matcherSchema(leafKinds: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      kind: { enum: leafKinds },
      threshold: { type: "number" },
      field: { type: "string" },
      equals: {},
      all: {
        type: "array",
        items: matcherSchemaLeaf(),
      },
    },
    required: ["kind"],
    additionalProperties: false,
  };
}

function matcherSchemaLeaf(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      kind: { enum: ["number_gt", "field_equals", "field_not_equals", "field_gt", "exists", "absent"] },
      threshold: { type: "number" },
      field: { type: "string" },
      equals: {},
    },
    required: ["kind"],
    additionalProperties: false,
  };
}

function riskAssessInputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      subject: { type: "string" },
      facts: {
        type: "array",
        items: {
          type: "object",
          properties: { key: { type: "string" }, value: {} },
          required: ["key"],
          additionalProperties: false,
        },
      },
      rules: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ruleId: { type: "string" },
            factKey: { type: "string" },
            matcher: matcherSchema(["number_gt", "field_equals", "field_not_equals", "field_gt", "exists", "absent", "and"]),
            weight: { type: "number", minimum: 0, maximum: 100 },
            message: { type: "string" },
          },
          required: ["ruleId", "factKey", "matcher", "weight", "message"],
          additionalProperties: false,
        },
      },
    },
    required: ["subject", "facts"],
    additionalProperties: false,
  };
}

// ---------- 匹配器求值（确定性） ----------

export function evaluateMatcher(matcher: RiskMatcher, value: unknown): boolean {
  switch (matcher.kind) {
    case "exists":
      return value !== undefined;
    case "absent":
      return value === undefined;
    case "number_gt":
      return typeof value === "number" && Number.isFinite(value) && value > matcher.threshold;
    case "field_equals":
      return objectField(value, matcher.field) === matcher.equals;
    case "field_not_equals":
      return objectField(value, matcher.field) !== matcher.equals;
    case "field_gt": {
      const field = objectField(value, matcher.field);
      return typeof field === "number" && Number.isFinite(field) && field > matcher.threshold;
    }
    case "and":
      return matcher.all.every((subMatcher) => evaluateMatcher(subMatcher, value));
  }
}

function objectField(value: unknown, field: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  return (value as Record<string, unknown>)[field];
}

/**
 * 同 key 多条事实（主流程检测 + PlanGate 补充检测）取**最后一条**（最新结论）：
 * facts 按追加序投影，补充检测在 risk.assess 之前执行，因此其结论覆盖主流程同 key 事实。
 */
function findFact(facts: RiskFactInput[], key: string): RiskFactInput | undefined {
  for (let i = facts.length - 1; i >= 0; i--) {
    const fact = facts[i] as RiskFactInput;
    if (fact.key === key) return fact;
  }
  return undefined;
}

export const meshRiskAssessExecutor = defineExecutor<RiskAssessInput, RiskAssessOutput>(
  meshRiskAssessDescriptor,
  async (input, ctx) => {
    const args = inputObject(MESH_RISK_ASSESS_ID, input);
    const subject = stringField(MESH_RISK_ASSESS_ID, args, "subject");
    const facts = requireFacts(args);
    const rules = args.rules === undefined ? BUILT_IN_RISK_RULES : requireRules(args.rules);

    const reasons: RiskReason[] = [];
    let totalWeight = 0;
    let indeterminate = false;
    for (const rule of rules) {
      const fact = findFact(facts, rule.factKey);
      const factFound = fact !== undefined;
      const valid = isValidMatcher(rule.matcher);
      const matched =
        valid &&
        (rule.matcher.kind === "absent"
          ? !factFound
          : factFound && evaluateMatcher(rule.matcher, fact!.value));
      if (matched) {
        totalWeight += rule.weight;
        if (rule.indeterminate === true) indeterminate = true;
      }
      reasons.push({
        ruleId: rule.ruleId,
        matched,
        weight: rule.weight,
        message: rule.message,
        ...(rule.indeterminate === true ? { indeterminate: true } : {}),
        evidence: {
          factKey: rule.factKey,
          factFound,
          ...(factFound ? { observedValue: fact!.value } : {}),
        },
      });
    }

    const level = riskLevelForWeight(totalWeight, indeterminate);
    const matchedRuleIds = reasons.filter((r) => r.matched).map((r) => r.ruleId);
    const factsOut: FactRecord[] = [
      {
        subject,
        key: "risk_level",
        value: level,
        evidence: {
          totalWeight,
          matchedRuleIds,
          rulesEvaluated: rules.length,
          ruleSet: args.rules === undefined ? "builtin" : "custom",
          capabilityVersion: MESH_RISK_ASSESS_VERSION,
        },
      },
      {
        subject,
        key: "risk_reasons",
        value: reasons,
        evidence: {
          ruleSet: args.rules === undefined ? "builtin" : "custom",
          capabilityVersion: MESH_RISK_ASSESS_VERSION,
        },
      },
    ];
    ctx.reportProgress({ percent: 100, message: `风险等级 ${level}（权重 ${totalWeight}）` });

    return {
      status: "succeeded",
      output: { level, totalWeight, rulesEvaluated: rules.length, reasons },
      facts: factsOut,
    };
  },
);

function requireFacts(args: Record<string, unknown>): RiskFactInput[] {
  const facts = args.facts;
  if (!Array.isArray(facts)) {
    throw invalidInput("facts 必须是 [{key, value}] 数组");
  }
  return facts.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalidInput("facts 项必须是对象");
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.key !== "string") throw invalidInput("facts 项缺少字符串 key");
    return { key: record.key, value: record.value };
  });
}

function requireRules(raw: unknown): RiskRuleConfig[] {
  if (!Array.isArray(raw)) throw invalidInput("rules 必须是数组");
  return raw.map((entry) => {
    if (entry === null || typeof entry !== "object") throw invalidInput("rules 项必须是对象");
    const record = entry as Record<string, unknown>;
    if (typeof record.ruleId !== "string") throw invalidInput("ruleId 必须是字符串");
    if (typeof record.factKey !== "string") throw invalidInput("factKey 必须是字符串");
    if (typeof record.weight !== "number" || !Number.isFinite(record.weight) || record.weight < 0) {
      throw invalidInput("weight 必须是 ≥ 0 的数字");
    }
    if (typeof record.message !== "string") throw invalidInput("message 必须是字符串");
    const matcher = record.matcher;
    if (!isValidMatcher(matcher)) throw invalidInput("matcher 形态非法");
    return {
      ruleId: record.ruleId,
      factKey: record.factKey,
      matcher,
      weight: record.weight,
      message: record.message,
      ...(record.indeterminate === true ? { indeterminate: true } : {}),
    };
  });
}

/** 运行期 matcher 形态校验（wire 侧另有 schema 校验，这里是执行器自保） */
export function isValidMatcher(value: unknown): value is RiskMatcher {
  if (value === null || typeof value !== "object") return false;
  const matcher = value as Record<string, unknown>;
  switch (matcher.kind) {
    case "number_gt":
      return typeof matcher.threshold === "number";
    case "field_equals":
    case "field_not_equals":
      return typeof matcher.field === "string" && "equals" in matcher;
    case "field_gt":
      return typeof matcher.field === "string" && typeof matcher.threshold === "number";
    case "exists":
    case "absent":
      return true;
    case "and":
      return Array.isArray(matcher.all) && matcher.all.every((entry) => isValidMatcher(entry) && (entry as RiskMatcher).kind !== "and");
    default:
      return false;
  }
}

function invalidInput(message: string): Error {
  return new Error(`${MESH_RISK_ASSESS_ID}: ${message}`);
}
