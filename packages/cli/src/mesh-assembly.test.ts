import { describe, expect, it } from "vitest";
import type { PersistedFact } from "@agent-platform/contracts";
import { meshRefSources } from "./mesh-assembly.js";

function fact(over: Partial<PersistedFact>): PersistedFact {
  return {
    runId: "run-1",
    nodeId: "parse",
    capabilityId: "mesh.parse",
    capabilityVersion: "1.0.0",
    subject: "a.obj",
    key: "mesh.triangle_count",
    value: 12,
    evidence: {},
    recordedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("meshRefSources.report_input（补充检测回流 & 单模型披露）", () => {
  it("gate.supplement.* 合成节点进入确定性报告 detections；只列实际评估模型并披露未覆盖清单", () => {
    const registry = {
      get: (id: string) =>
        id === "mesh.self_intersection.check" ? { descriptor: { version: "1.2.3" } } : undefined,
    } as never;
    const sources = meshRefSources(registry);
    const provider = sources["report_input"]!;
    const view = {
      runId: "run-1",
      workflowId: "mesh-assessment",
      workflowVersion: "1.0.0",
      input: {},
      outputs: {
        scan: { models: [{ path: "a.obj" }, { path: "b.stl" }] },
        parse: { format: "obj", triangleCount: 12 },
        "gate.supplement.0": { status: "exact", intersectionCount: 2 },
      },
      facts: [
        fact({}),
        fact({
          nodeId: "gate.supplement.0",
          capabilityId: "mesh.self_intersection.check",
          capabilityVersion: "1.2.3",
          key: "self_intersection",
          value: { status: "exact", count: 2 },
        }),
      ],
      nodeStates: {
        parse: { status: "succeeded", attempts: 1 },
        "gate.supplement.0": { status: "succeeded", attempts: 1 },
      },
    };
    const out = provider(view as never) as {
      models: string[];
      unevaluatedModels?: string[];
      detections: Array<{ capabilityId: string; version: string; status: string }>;
    };
    expect(out.models).toEqual(["a.obj"]);
    expect(out.unevaluatedModels).toEqual(["b.stl"]);
    expect(out.detections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ capabilityId: "mesh.parse", status: "succeeded" }),
        expect.objectContaining({
          capabilityId: "mesh.self_intersection.check",
          version: "1.2.3",
          status: "succeeded",
        }),
      ]),
    );
    expect(out.detections).toHaveLength(2);
  });
});
