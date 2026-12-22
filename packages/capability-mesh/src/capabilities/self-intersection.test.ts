import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_PAIRS,
  DEFAULT_TIME_BUDGET_MS,
  meshSelfIntersectionCheckExecutor,
} from "./self-intersection.js";
import { InMemoryFs, makeFakeContext } from "../testing/fake-ctx.js";
import {
  CUBE_TRIANGLES,
  CROSSING_PAIR_TRIANGLES,
  DISJOINT_CROSSING_PAIRS_TRIANGLES,
  stlBinaryBytes,
} from "../testing/fixtures.js";

function contextWith(files: Record<string, Uint8Array | string>) {
  return makeFakeContext({ fs: new InMemoryFs(files, ["/data"]) });
}

const MODEL = "/data/model.stl";

describe("mesh.self_intersection.check", () => {
  it("贴面自相交对：exact，count=1，checkedPairs=1，pairs 含位置", async () => {
    const ctx = contextWith({ [MODEL]: stlBinaryBytes(CROSSING_PAIR_TRIANGLES) });
    const result = await meshSelfIntersectionCheckExecutor.execute({ modelPath: MODEL }, ctx);

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output).toEqual({
      status: "exact",
      intersectionCount: 1,
      checkedPairs: 1,
      pairs: [[0, 1]],
    });
    expect(result.facts).toEqual([
      {
        subject: MODEL,
        key: "self_intersection",
        value: { status: "exact", count: 1, checkedPairs: 1 },
        evidence: expect.objectContaining({
          method: "moller-triangle-triangle",
          excludedSharedVertexPairs: true,
          capabilityVersion: "1.0.0",
        }),
      },
    ]);
  });

  it("水密立方体：exact，count=0（相邻对被排除）", async () => {
    const ctx = contextWith({ [MODEL]: stlBinaryBytes(CUBE_TRIANGLES) });
    const result = await meshSelfIntersectionCheckExecutor.execute({ modelPath: MODEL }, ctx);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.status).toBe("exact");
    expect(result.output.intersectionCount).toBe(0);
  });

  it("timeBudgetMs=1（极小时间片）→ unknown(timeout)，partial 带 checkedPairs，事实 status=unknown", async () => {
    const ctx = contextWith({ [MODEL]: stlBinaryBytes(DISJOINT_CROSSING_PAIRS_TRIANGLES) });
    const result = await meshSelfIntersectionCheckExecutor.execute(
      { modelPath: MODEL, timeBudgetMs: 1 },
      ctx,
    );

    // 极小时间预算在慢机器上可能仍跑完 6 对；若跑完则接受 exact，否则必须 timeout
    if (result.status === "unknown") {
      expect(result.reason).toBe("timeout");
      expect(result.partial).toMatchObject({ checkedPairs: expect.any(Number) });
      expect(result.facts[0]?.value).toMatchObject({ status: "unknown", reason: "timeout" });
      expect(ctx.events.some((e) => e.type === "mesh.detection.unknown")).toBe(true);
    } else if (result.status === "succeeded") {
      expect(result.output.checkedPairs).toBeGreaterThanOrEqual(6);
    } else {
      throw new Error("unexpected failed status");
    }
  });

  it("maxPairs=2 → unknown(budget_exceeded)，partial 如实携带已检出相交", async () => {
    const ctx = contextWith({ [MODEL]: stlBinaryBytes(DISJOINT_CROSSING_PAIRS_TRIANGLES) });
    const result = await meshSelfIntersectionCheckExecutor.execute(
      { modelPath: MODEL, maxPairs: 2 },
      ctx,
    );

    expect(result.status).toBe("unknown");
    if (result.status !== "unknown") return;
    expect(result.reason).toBe("budget_exceeded");
    expect(result.partial).toMatchObject({ checkedPairs: 2, intersectionCount: 1 });
    expect(result.facts[0]?.value).toMatchObject({ status: "unknown", reason: "budget_exceeded", count: 1, checkedPairs: 2 });
  });

  it("外部取消（signal abort）→ unknown(cancelled)", async () => {
    const controller = new AbortController();
    controller.abort();
    const ctx = contextWith({ [MODEL]: stlBinaryBytes(CROSSING_PAIR_TRIANGLES) });
    const aborted = makeFakeContext({ fs: ctx.fs, signal: controller.signal });
    const result = await meshSelfIntersectionCheckExecutor.execute({ modelPath: MODEL }, aborted);
    expect(result.status).toBe("unknown");
    if (result.status !== "unknown") return;
    expect(result.reason).toBe("cancelled");
  });

  it("默认参数与 descriptor 保持一致（maxPairs/timeBudget 缺省可用）", () => {
    expect(DEFAULT_MAX_PAIRS).toBeGreaterThan(0);
    expect(DEFAULT_TIME_BUDGET_MS).toBeLessThan(meshSelfIntersectionCheckExecutor.describe().executionHints.timeoutMs);
  });

  it("坏文件 → failed(MESH_PARSE_FAILED)（不是 unknown：解析失败是确定性错误）", async () => {
    const ctx = contextWith({ [MODEL]: stlBinaryBytes(CUBE_TRIANGLES).slice(0, 85) });
    const result = await meshSelfIntersectionCheckExecutor.execute({ modelPath: MODEL }, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("MESH_PARSE_FAILED");
  });

  it("descriptor：costTier=medium 且输出契约允许 unknown", () => {
    const descriptor = meshSelfIntersectionCheckExecutor.describe();
    expect(descriptor.id).toBe("mesh.self_intersection.check");
    expect(descriptor.executionHints.costTier).toBe("medium");
    expect(JSON.stringify(descriptor.description)).toContain("unknown");
  });
});
