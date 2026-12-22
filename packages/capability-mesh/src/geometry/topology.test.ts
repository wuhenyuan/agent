import { describe, expect, it } from "vitest";
import { analyzeTopology } from "./topology.js";
import { weldVertices } from "./mesh.js";
import {
  CUBE_TRIANGLES,
  CROSSING_PAIR_TRIANGLES,
  DEGENERATE_CUBE_TRIANGLES,
  EDGE_GLUED_TETRAHEDRA_TRIANGLES,
  OPEN_CUBE_TRIANGLES,
  meshFromTriangles,
} from "../testing/fixtures.js";

function weldedTopology(triangles: Parameters<typeof meshFromTriangles>[0]) {
  // 领域语义：拓扑统计永远在焊点后的网格上做
  const welded = weldVertices(meshFromTriangles(triangles), 1e-6);
  return analyzeTopology(welded.mesh);
}

describe("analyzeTopology（焊点后逐边统计）", () => {
  it("水密立方体：0 边界边 / 0 非流形边 / 1 连通分量 / 0 退化", () => {
    expect(weldedTopology(CUBE_TRIANGLES)).toEqual({
      boundaryEdges: 0,
      nonManifoldEdges: 0,
      degenerateTriangles: 0,
      connectedComponents: 1,
    });
  });

  it("开洞立方体（去掉顶面）：4 条边界边", () => {
    const stats = weldedTopology(OPEN_CUBE_TRIANGLES);
    expect(stats.boundaryEdges).toBe(4);
    expect(stats.nonManifoldEdges).toBe(0);
    expect(stats.connectedComponents).toBe(1);
  });

  it("两张贴面三角片（自相交对）：2 个连通分量，6 条边界边", () => {
    const stats = weldedTopology(CROSSING_PAIR_TRIANGLES);
    expect(stats.connectedComponents).toBe(2);
    expect(stats.boundaryEdges).toBe(6);
    expect(stats.nonManifoldEdges).toBe(0);
  });

  it("退化三角形：立方体 + 共线三角形 → degenerateTriangles = 1 且不污染边统计", () => {
    const stats = weldedTopology(DEGENERATE_CUBE_TRIANGLES);
    expect(stats.degenerateTriangles).toBe(1);
    expect(stats.boundaryEdges).toBe(0);
    expect(stats.nonManifoldEdges).toBe(0);
    expect(stats.connectedComponents).toBe(1);
  });

  it("非流形构造（两个四面体贴边，4 面共享一边）：nonManifoldEdges = 1", () => {
    const stats = weldedTopology(EDGE_GLUED_TETRAHEDRA_TRIANGLES);
    expect(stats.nonManifoldEdges).toBe(1);
    expect(stats.boundaryEdges).toBe(0);
    expect(stats.connectedComponents).toBe(1);
  });

  it("面积阈值参数生效：阈值放大后大三角形也可判退化（构造验证）", () => {
    const mesh = {
      positions: Float64Array.from([0, 0, 0, 2, 0, 0, 0, 2, 0]),
      indices: Uint32Array.from([0, 1, 2]),
    };
    // 面积 = 1，叉积范数 = 2×面积 = 4；areaEpsilon ≥ 4 时判退化
    expect(analyzeTopology(mesh, 4).degenerateTriangles).toBe(1);
    expect(analyzeTopology(mesh, 1e-12).degenerateTriangles).toBe(0);
  });
});
