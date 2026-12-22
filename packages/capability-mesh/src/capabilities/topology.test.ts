import { describe, expect, it } from "vitest";
import { DEFAULT_WELD_EPSILON, meshTopologyInspectExecutor } from "./topology.js";
import { InMemoryFs, makeFakeContext } from "../testing/fake-ctx.js";
import {
  CUBE_TRIANGLES,
  EDGE_GLUED_TETRAHEDRA_TRIANGLES,
  OPEN_CUBE_TRIANGLES,
  stlBinaryBytes,
} from "../testing/fixtures.js";

function contextWith(files: Record<string, Uint8Array | string>) {
  return makeFakeContext({ fs: new InMemoryFs(files, ["/data"]) });
}

describe("mesh.topology.inspect", () => {
  it("水密立方体：0/0/1/0，evidence 含方法、焊点阈值与版本", async () => {
    const ctx = contextWith({ "/data/cube.stl": stlBinaryBytes(CUBE_TRIANGLES) });
    const result = await meshTopologyInspectExecutor.execute({ modelPath: "/data/cube.stl" }, ctx);

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output).toEqual({
      boundaryEdges: 0,
      nonManifoldEdges: 0,
      connectedComponents: 1,
      degenerateTriangles: 0,
    });
    expect(result.facts.map((f) => f.key).sort()).toEqual([
      "boundary_edges",
      "connected_components",
      "degenerate_triangles",
      "non_manifold_edges",
    ]);
    for (const fact of result.facts) {
      expect(fact.subject).toBe("/data/cube.stl");
      expect(fact.evidence).toEqual({
        method: "edge-adjacency",
        weldEpsilon: DEFAULT_WELD_EPSILON,
        capabilityVersion: "1.0.0",
      });
    }
  });

  it("开洞立方体：4 条边界边；显式 weldEpsilon 覆盖默认值", async () => {
    const ctx = contextWith({ "/data/open.stl": stlBinaryBytes(OPEN_CUBE_TRIANGLES) });
    const result = await meshTopologyInspectExecutor.execute(
      { modelPath: "/data/open.stl", weldEpsilon: 1e-5 },
      ctx,
    );
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.boundaryEdges).toBe(4);
    const boundary = result.facts.find((f) => f.key === "boundary_edges");
    expect(boundary?.evidence).toMatchObject({ weldEpsilon: 1e-5 });
  });

  it("贴边四面体（非流形）：nonManifoldEdges=1、boundaryEdges=0、1 分量", async () => {
    const ctx = contextWith({ "/data/glued.stl": stlBinaryBytes(EDGE_GLUED_TETRAHEDRA_TRIANGLES) });
    const result = await meshTopologyInspectExecutor.execute({ modelPath: "/data/glued.stl" }, ctx);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.nonManifoldEdges).toBe(1);
    expect(result.output.boundaryEdges).toBe(0);
    expect(result.output.connectedComponents).toBe(1);
  });

  it("坏文件 → failed(MESH_PARSE_FAILED)", async () => {
    const bad = stlBinaryBytes(CUBE_TRIANGLES).slice(0, 90);
    const ctx = contextWith({ "/data/bad.stl": bad });
    const result = await meshTopologyInspectExecutor.execute({ modelPath: "/data/bad.stl" }, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("MESH_PARSE_FAILED");
  });

  it("weldEpsilon 非法输入 → failed(INVALID_INPUT)", async () => {
    const ctx = contextWith({ "/data/cube.stl": stlBinaryBytes(CUBE_TRIANGLES) });
    const result = await meshTopologyInspectExecutor.execute(
      { modelPath: "/data/cube.stl", weldEpsilon: -1 },
      ctx,
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("INVALID_INPUT");
  });

  it("descriptor：medium（禁止 inprocess Binding）、exclusive", () => {
    const hints = meshTopologyInspectExecutor.describe().executionHints;
    expect(hints.costTier).toBe("medium");
    expect(hints.concurrency).toBe("exclusive");
    expect(hints.timeoutMs).toBeGreaterThan(0);
  });
});
