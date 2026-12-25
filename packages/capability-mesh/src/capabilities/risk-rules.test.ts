import { describe, expect, it } from "vitest";
import {
  BUILT_IN_RISK_RULES,
  MESH_RISK_ASSESS_VERSION,
  evaluateMatcher,
  meshRiskAssessExecutor,
  riskLevelForWeight,
} from "./risk-rules.js";
import { makeFakeContext } from "../testing/fake-ctx.js";

const SUBJECT = "models/cube.stl";

async function assess(facts: Array<{ key: string; value: unknown }>, rules?: unknown) {
  const ctx = makeFakeContext();
  const input: Record<string, unknown> = { subject: SUBJECT, facts };
  if (rules !== undefined) input.rules = rules;
  return {
    ctx,
    result: await meshRiskAssessExecutor.execute(input as never, ctx),
  };
}

const CLEAN_FACTS: Array<{ key: string; value: unknown }> = [
  { key: "boundary_edges", value: 0 },
  { key: "non_manifold_edges", value: 0 },
  { key: "connected_components", value: 1 },
  { key: "degenerate_triangles", value: 0 },
  { key: "self_intersection", value: { status: "exact", count: 0, checkedPairs: 66 } },
  { key: "manifold_import", value: { status: "succeeded", imported: true } },
  { key: "boolean_difference", value: { status: "succeeded", success: true } },
  { key: "thin_wall", value: { status: "exact", thinFaces: 0, sampledFaces: 100 } },
];

/** 在干净事实基线之上覆盖若干键（避免部分事实测试因缺失 indeterminate 规则命中而永远 unknown） */
function withClean(overrides: Array<{ key: string; value: unknown }>): Array<{ key: string; value: unknown }> {
  const map = new Map(CLEAN_FACTS.map((f) => [f.key, f] as const));
  for (const o of overrides) map.set(o.key, o);
  return [...map.values()];
}

describe("mesh.risk.assess 规则逐条命中", () => {
  it("全干净事实 → low，无命中", async () => {
    const { result } = await assess(CLEAN_FACTS);
    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output.level).toBe("low");
    expect(result.output.totalWeight).toBe(0);
    expect(result.output.rulesEvaluated).toBe(BUILT_IN_RISK_RULES.length);
    expect(result.output.reasons.every((r) => !r.matched)).toBe(true);
  });

  it("boundary_edges>0 → weight 1 命中（risk.boundary_edges）", async () => {
    const { result } = await assess(withClean([{ key: "boundary_edges", value: 4 }]));
    if (result.status !== "succeeded") throw new Error(String(result));
    const hit = result.output.reasons.find((r) => r.ruleId === "risk.boundary_edges");
    expect(hit).toMatchObject({ matched: true, weight: 1 });
    expect(result.output.level).toBe("medium"); // 1 → medium
    expect(result.output.totalWeight).toBe(1);
  });

  it("non_manifold_edges>0 → weight 2（risk.non_manifold_edges）", async () => {
    const { result } = await assess(withClean([{ key: "non_manifold_edges", value: 1 }]));
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.non_manifold_edges")).toMatchObject({
      matched: true,
      weight: 2,
    });
    expect(result.output.level).toBe("medium");
  });

  it("self_intersection{status:'exact',count>0} → weight 3", async () => {
    const { result } = await assess([{ key: "self_intersection", value: { status: "exact", count: 3 } }]);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.self_intersection")).toMatchObject({
      matched: true,
      weight: 3,
    });
    expect(result.output.level).toBe("high");
  });

  it("self_intersection{status:'exact',count:0} 不命中", async () => {
    const { result } = await assess(withClean([{ key: "self_intersection", value: { status: "exact", count: 0 } }]));
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.self_intersection")?.matched).toBe(false);
    expect(result.output.level).toBe("low");
  });

  it("self_intersection{status:'unknown',count:0} → 命中 unknown 规则（weight 1），等级 unknown（不得答 medium/low）", async () => {
    const { result } = await assess(withClean([
      { key: "self_intersection", value: { status: "unknown", reason: "timeout", count: 0 } },
    ]));
    if (result.status !== "succeeded") throw new Error(String(result));
    const byId = new Map(result.output.reasons.map((r) => [r.ruleId, r]));
    expect(byId.get("risk.self_intersection")?.matched).toBe(false);
    expect(byId.get("risk.self_intersection_unknown")).toMatchObject({ matched: true, weight: 1 });
    expect(result.output.level).toBe("unknown");
  });

  it("self_intersection{status:'unknown',count>0} → 已确认多处相交按 high（不因 unknown 降级）", async () => {
    const { result } = await assess(withClean([
      { key: "self_intersection", value: { status: "unknown", reason: "budget_exceeded", count: 50 } },
    ]));
    if (result.status !== "succeeded") throw new Error(String(result));
    const byId = new Map(result.output.reasons.map((r) => [r.ruleId, r]));
    expect(byId.get("risk.self_intersection_unknown_with_findings")).toMatchObject({ matched: true, weight: 3 });
    expect(result.output.level).toBe("high");
  });

  it("manifold_import{status:'failed'} → weight 3", async () => {
    const { result } = await assess(withClean([{ key: "manifold_import", value: { status: "failed" } }]));
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.manifold_import_failed")).toMatchObject({
      matched: true,
      weight: 3,
    });
    expect(result.output.level).toBe("high");
  });

  it("boolean_difference{status:'failed'} → weight 2", async () => {
    const { result } = await assess(withClean([
      { key: "boolean_difference", value: { status: "failed", stage: "difference" } },
    ]));
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.boolean_difference_failed")).toMatchObject({
      matched: true,
      weight: 2,
    });
    expect(result.output.level).toBe("medium");
  });

  it("degenerate_triangles>0 → weight 1", async () => {
    const { result } = await assess(withClean([{ key: "degenerate_triangles", value: 2 }]));
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.degenerate_triangles")?.matched).toBe(true);
  });

  it("关键事实缺失 → 不得答 low/medium；absent 规则命中且等级 unknown", async () => {
    const { result } = await assess([]);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.level).toBe("unknown");
    const absent = result.output.reasons.filter((r) => r.ruleId.endsWith("_missing"));
    expect(absent.length).toBeGreaterThan(0);
    expect(absent.every((r) => r.matched && r.evidence.factFound === false && r.indeterminate === true)).toBe(true);
    expect(result.output.totalWeight).toBe(0);
  });

  it("boolean_difference 导入阶段失败不重复计分（由 manifold_import_failed 计 3 分）", async () => {
    const { result } = await assess(withClean([
      { key: "manifold_import", value: { status: "failed" } },
      { key: "boolean_difference", value: { status: "failed", stage: "import" } },
    ]));
    if (result.status !== "succeeded") throw new Error(String(result));
    const byId = new Map(result.output.reasons.map((r) => [r.ruleId, r]));
    expect(byId.get("risk.boolean_difference_failed")?.matched).toBe(false);
    expect(result.output.totalWeight).toBe(3);
    expect(result.output.level).toBe("high");
  });

  it("同 key 多条事实取最后一条（补充检测结论覆盖主流程）", async () => {
    const facts = withClean([
      { key: "thin_wall", value: { status: "exact", thinFaces: 0, sampledFaces: 100 } },
    ]);
    facts.push({ key: "thin_wall", value: { status: "exact", thinFaces: 12, sampledFaces: 200 } });
    const { result } = await assess(facts);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.thin_wall")?.matched).toBe(true);
    expect(result.output.level).toBe("medium");
  });

  it("关键检测 unknown（如薄壁无采样）→ 等级 unknown", async () => {
    const { result } = await assess(withClean([
      { key: "thin_wall", value: { status: "unknown", thinFaces: 0, sampledFaces: 0 } },
    ]));
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.reasons.find((r) => r.ruleId === "risk.thin_wall_unknown")?.matched).toBe(true);
    expect(result.output.level).toBe("unknown");
  });
});

describe("mesh.risk.assess 等级映射（确定性）", () => {
  it.each([
    [0, "low"],
    [1, "medium"],
    [2, "medium"],
    [3, "high"],
    [7, "high"],
  ])("累计权重 %i → %s", (weight, level) => {
    expect(riskLevelForWeight(weight)).toBe(level);
  });

  it("存在 indeterminate 命中且权重 < 3 → unknown", () => {
    expect(riskLevelForWeight(1, true)).toBe("unknown");
    expect(riskLevelForWeight(0, true)).toBe("unknown");
    expect(riskLevelForWeight(3, true)).toBe("high");
  });

  it("多条命中叠加：boundary(1) + nonManifold(2) + 退化(1) = 4 → high", async () => {
    const { result } = await assess([
      { key: "boundary_edges", value: 3 },
      { key: "non_manifold_edges", value: 2 },
      { key: "degenerate_triangles", value: 5 },
    ]);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.totalWeight).toBe(4);
    expect(result.output.level).toBe("high");
  });

  it("同输入两次执行输出完全一致（确定性）", async () => {
    const facts = [
      { key: "boundary_edges", value: 2 },
      { key: "self_intersection", value: { status: "exact", count: 1 } },
    ];
    const a = await assess(facts);
    const b = await assess(facts);
    if (a.result.status !== "succeeded" || b.result.status !== "succeeded") throw new Error("bad");
    expect(b.result.output).toEqual(a.result.output);
    expect(b.result.facts).toEqual(a.result.facts);
  });
});

describe("mesh.risk.assess 自定义规则表（整体覆盖）与 facts 输出", () => {
  it("rules 覆盖内置表：只评估自定义规则", async () => {
    const custom = [
      {
        ruleId: "custom.too_many_components",
        factKey: "connected_components",
        matcher: { kind: "number_gt", threshold: 1 },
        weight: 2,
        message: "连通分量过多",
      },
    ];
    const { result } = await assess([{ key: "connected_components", value: 3 }], custom);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.rulesEvaluated).toBe(1);
    expect(result.output.reasons[0]).toMatchObject({ ruleId: "custom.too_many_components", matched: true, weight: 2 });
    expect(result.output.level).toBe("medium");
    const riskLevelFact = result.facts.find((f) => f.key === "risk_level");
    expect(riskLevelFact).toMatchObject({
      subject: SUBJECT,
      value: "medium",
      evidence: { ruleSet: "custom", capabilityVersion: MESH_RISK_ASSESS_VERSION },
    });
    expect(result.facts.some((f) => f.key === "risk_reasons")).toBe(true);
  });

  it("and 匹配器在自定义规则中可用", async () => {
    const custom = [
      {
        ruleId: "custom.combo",
        factKey: "self_intersection",
        matcher: {
          kind: "and",
          all: [
            { kind: "field_equals", field: "status", equals: "exact" },
            { kind: "field_gt", field: "checkedPairs", threshold: 10 },
          ],
        },
        weight: 5,
        message: "组合条件",
      },
    ];
    const { result } = await assess([{ key: "self_intersection", value: { status: "exact", checkedPairs: 66 } }], custom);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.totalWeight).toBe(5);
    expect(result.output.level).toBe("high");
  });

  it("非法 rules 形态 → failed（确定性拒绝，不静默跳过）", async () => {
    const { result } = await assess([{ key: "boundary_edges", value: 1 }], [{ ruleId: "x" }]);
    expect(result.status).toBe("failed");
  });
});

describe("evaluateMatcher / 内置表不变量", () => {
  it("number_gt 仅对超阈值的有限数字命中", () => {
    expect(evaluateMatcher({ kind: "number_gt", threshold: 0 }, 1)).toBe(true);
    expect(evaluateMatcher({ kind: "number_gt", threshold: 0 }, 0)).toBe(false);
    expect(evaluateMatcher({ kind: "number_gt", threshold: 0 }, "1")).toBe(false);
    expect(evaluateMatcher({ kind: "number_gt", threshold: 0 }, Number.NaN)).toBe(false);
  });

  it("field_equals 严格相等；field_gt/exists", () => {
    expect(evaluateMatcher({ kind: "field_equals", field: "status", equals: "exact" }, { status: "exact" })).toBe(true);
    expect(evaluateMatcher({ kind: "field_equals", field: "status", equals: "exact" }, { status: "unknown" })).toBe(false);
    expect(evaluateMatcher({ kind: "field_gt", field: "count", threshold: 0 }, { count: 2 })).toBe(true);
    expect(evaluateMatcher({ kind: "exists" }, undefined)).toBe(false);
    expect(evaluateMatcher({ kind: "exists" }, 0)).toBe(true);
  });

  it("内置规则权重与简报一致：1 / 2 / 3 / 3 / 2 / 1 / 1", () => {
    const weights = new Map(BUILT_IN_RISK_RULES.map((rule) => [rule.ruleId, rule.weight]));
    expect(weights.get("risk.boundary_edges")).toBe(1);
    expect(weights.get("risk.non_manifold_edges")).toBe(2);
    expect(weights.get("risk.self_intersection")).toBe(3);
    expect(weights.get("risk.manifold_import_failed")).toBe(3);
    expect(weights.get("risk.boolean_difference_failed")).toBe(2);
    expect(weights.get("risk.degenerate_triangles")).toBe(1);
    expect(weights.get("risk.self_intersection_unknown")).toBe(1);
  });
});
