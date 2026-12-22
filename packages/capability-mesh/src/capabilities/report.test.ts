import { describe, expect, it } from "vitest";
import { reportGenerateExecutor } from "./report.js";
import type { ReportInput } from "./report.js";
import { makeFakeContext } from "../testing/fake-ctx.js";

function buildInput(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    runLabel: "mesh-assessment run-001",
    models: ["models/a.stl", "models/b.obj"],
    detections: [
      {
        capabilityId: "mesh.parse",
        version: "1.0.0",
        subject: "models/a.stl",
        status: "succeeded",
        summary: "解析为 stl-binary，12 个三角形",
      },
      {
        capabilityId: "mesh.parse",
        version: "1.0.0",
        subject: "models/b.obj",
        status: "succeeded",
        summary: "解析为 obj，12 个三角形",
      },
      {
        capabilityId: "mesh.topology.inspect",
        version: "1.0.0",
        subject: "models/a.stl",
        status: "succeeded",
        summary: "边界边 4，非流形边 0",
      },
      {
        capabilityId: "mesh.self_intersection.check",
        version: "1.0.0",
        subject: "models/a.stl",
        status: "unknown",
        summary: "检测超时：考察 512 对",
      },
      {
        capabilityId: "mesh.manifold.import_test",
        version: "1.0.0",
        subject: "models/b.obj",
        status: "failed",
        summary: "MANIFOLD_IMPORT_FAILED",
      },
      {
        capabilityId: "mesh.boolean.difference_test",
        version: "1.0.0",
        subject: "models/b.obj",
        status: "skipped",
        summary: "依赖的导入测试失败",
      },
    ],
    riskResults: [
      {
        subject: "models/a.stl",
        level: "medium",
        reasons: [
          { ruleId: "risk.boundary_edges", matched: true, weight: 1, message: "m", evidence: { factKey: "boundary_edges", factFound: true, observedValue: 4 } },
          { ruleId: "risk.non_manifold_edges", matched: false, weight: 2, message: "m", evidence: { factKey: "non_manifold_edges", factFound: true, observedValue: 0 } },
        ],
      },
      {
        subject: "models/b.obj",
        level: "high",
        reasons: [
          { ruleId: "risk.manifold_import_failed", matched: true, weight: 3, message: "m", evidence: { factKey: "manifold_import", factFound: true } },
        ],
      },
    ],
    generatedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

describe("report.generate（确定性层 §8.3）", () => {
  it("产出全部字段：清单/逐检测项/计数/风险/版本表/generatedAt", async () => {
    const ctx = makeFakeContext();
    const result = await reportGenerateExecutor.execute(buildInput(), ctx);

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    const report = result.output;
    expect(report.schemaVersion).toBe("1");
    expect(report.runLabel).toBe("mesh-assessment run-001");
    expect(report.generatedAt).toBe("2026-12-21T00:00:00.000Z");
    expect(report.models).toEqual(["models/a.stl", "models/b.obj"]);
    expect(report.modelCount).toBe(2);
    expect(report.detections).toHaveLength(6);
    // 失败/超时/未知/跳过如实呈现
    expect(report.statusCounts).toEqual({ succeeded: 3, unknown: 1, failed: 1, skipped: 1 });
    expect(report.unresolvedDetections.map((d) => d.status).sort()).toEqual(["failed", "skipped", "unknown"]);
    expect(report.unresolvedDetections.find((d) => d.status === "unknown")?.summary).toContain("超时");
    // 缺陷计数来自规则引擎结果
    expect(report.defectCounts).toEqual([
      { subject: "models/a.stl", matchedRules: 1, level: "medium" },
      { subject: "models/b.obj", matchedRules: 1, level: "high" },
    ]);
    expect(report.overallRiskLevel).toBe("high");
    // 版本表：同版本合并 + 执行次数
    expect(report.capabilityVersions).toEqual([
      { capabilityId: "mesh.boolean.difference_test", version: "1.0.0", invocationCount: 1 },
      { capabilityId: "mesh.manifold.import_test", version: "1.0.0", invocationCount: 1 },
      { capabilityId: "mesh.parse", version: "1.0.0", invocationCount: 2 },
      { capabilityId: "mesh.self_intersection.check", version: "1.0.0", invocationCount: 1 },
      { capabilityId: "mesh.topology.inspect", version: "1.0.0", invocationCount: 1 },
    ]);
    expect(report.risk).toHaveLength(2);
  });

  it("不含任何 LLM 内容：analysisLayer 仅占位标记", async () => {
    const result = await reportGenerateExecutor.execute(buildInput(), makeFakeContext());
    if (result.status !== "succeeded") throw new Error(String(result));
    const report = JSON.parse(JSON.stringify(result.output)) as Record<string, unknown>;
    expect(report.analysisLayer).toEqual({
      included: false,
      producer: "compose",
      note: expect.any(String),
    });
    // 序列化报告里不允许出现分析性字段
    expect(Object.keys(report).sort()).toEqual([
      "analysisLayer",
      "capabilityVersions",
      "defectCounts",
      "detections",
      "generatedAt",
      "modelCount",
      "models",
      "overallRiskLevel",
      "risk",
      "runLabel",
      "schemaVersion",
      "statusCounts",
      "unresolvedDetections",
    ]);
  });

  it("逐检测项原样保留（不加工不丢弃）", async () => {
    const input = buildInput();
    const result = await reportGenerateExecutor.execute(input, makeFakeContext());
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.detections).toEqual(input.detections);
  });

  it("无风险评估结果 → overallRiskLevel=unknown（不假装有结论）", async () => {
    const result = await reportGenerateExecutor.execute(
      buildInput({ riskResults: [] }),
      makeFakeContext(),
    );
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.overallRiskLevel).toBe("unknown");
    expect(result.output.defectCounts).toEqual([]);
  });

  it("多版本共存：版本表按 capabilityId+version 区分", async () => {
    const input = buildInput({
      detections: [
        { capabilityId: "mesh.parse", version: "1.0.0", subject: "a", status: "succeeded", summary: "" },
        { capabilityId: "mesh.parse", version: "1.1.0", subject: "b", status: "succeeded", summary: "" },
      ],
    });
    const result = await reportGenerateExecutor.execute(input, makeFakeContext());
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.capabilityVersions).toEqual([
      { capabilityId: "mesh.parse", version: "1.0.0", invocationCount: 1 },
      { capabilityId: "mesh.parse", version: "1.1.0", invocationCount: 1 },
    ]);
  });

  it("facts：版本表与计数（subject=runLabel）", async () => {
    const result = await reportGenerateExecutor.execute(buildInput(), makeFakeContext());
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.facts).toEqual([
      {
        subject: "mesh-assessment run-001",
        key: "report",
        value: {
          capabilityVersions: expect.any(Array),
          capabilityVersionCount: 5,
          modelCount: 2,
          detectionCount: 6,
          statusCounts: { succeeded: 3, unknown: 1, failed: 1, skipped: 1 },
        },
        evidence: { schemaVersion: "1", capabilityVersion: "1.0.0" },
      },
    ]);
  });

  it("非法输入（缺 generatedAt）→ failed(INVALID_INPUT)", async () => {
    const ctx = makeFakeContext();
    const bad = buildInput() as unknown as Record<string, unknown>;
    delete bad.generatedAt;
    const result = await reportGenerateExecutor.execute(bad as unknown as ReportInput, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("INVALID_INPUT");
    expect(result.error.category).toBe("permanent");
  });
});
