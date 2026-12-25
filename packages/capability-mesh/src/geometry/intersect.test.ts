import { describe, expect, it } from "vitest";
import { findTriangleIntersections, trianglesIntersect } from "./intersect.js";
import { weldVertices } from "./mesh.js";
import {
  CUBE_TRIANGLES,
  CROSSING_PAIR_TRIANGLES,
  DEGENERATE_CUBE_TRIANGLES,
  DISJOINT_CROSSING_PAIRS_TRIANGLES,
  SHARED_VERTEX_CROSSING_TRIANGLES,
  EDGE_GLUED_TETRAHEDRA_TRIANGLES,
  meshFromTriangles,
} from "../testing/fixtures.js";
import type { Triangles } from "../testing/fixtures.js";

function welded(triangles: Triangles) {
  return weldVertices(meshFromTriangles(triangles), 1e-6).mesh;
}

describe("findTriangleIntersections", () => {
  it("贴面自相交对被检出：exact，count=1，含对索引与位置", () => {
    const stats = findTriangleIntersections(welded(CROSSING_PAIR_TRIANGLES));
    expect(stats.status).toBe("exact");
    expect(stats.checkedPairs).toBe(1);
    expect(stats.intersectionCount).toBe(1);
    expect(stats.pairs).toEqual([[0, 1]]);
    expect(stats.stopReason).toBeUndefined();
  });

  it("水密立方体：相邻对（共享焊点）全部排除，0 相交", () => {
    const stats = findTriangleIntersections(welded(CUBE_TRIANGLES));
    expect(stats.status).toBe("exact");
    // C(12,2)=66 对，除去共享焊点的相邻对后剩 20 对进入检查
    expect(stats.checkedPairs).toBe(20);
    expect(stats.intersectionCount).toBe(0);
    expect(stats.pairs).toEqual([]);
  });

  it("共享焊点但几何上穿越的三角形对被排除", () => {
    const stats = findTriangleIntersections(welded(SHARED_VERTEX_CROSSING_TRIANGLES));
    expect(stats.status).toBe("exact");
    expect(stats.checkedPairs).toBe(0);
    expect(stats.intersectionCount).toBe(0);
  });

  it("贴面退化网格（含共线三角形）无误报", () => {
    const stats = findTriangleIntersections(welded(DEGENERATE_CUBE_TRIANGLES));
    expect(stats.intersectionCount).toBe(0);
  });

  it("贴边四面体（非流形但无相交）无误报", () => {
    const stats = findTriangleIntersections(welded(EDGE_GLUED_TETRAHEDRA_TRIANGLES));
    expect(stats.intersectionCount).toBe(0);
  });

  it("两组互不相交的贴面对：C(4,2)=6 对，2 处相交", () => {
    const stats = findTriangleIntersections(welded(DISJOINT_CROSSING_PAIRS_TRIANGLES));
    expect(stats.checkedPairs).toBe(6);
    expect(stats.intersectionCount).toBe(2);
    expect(stats.pairs).toEqual([
      [0, 1],
      [2, 3],
    ]);
  });

  it("共面重叠三角形对被检出", () => {
    const triangles: Triangles = [
      [[0, 0, 0], [2, 0, 0], [0, 2, 0]],
      [[0.5, 0.5, 0], [2, 0.5, 0], [0.5, 2, 0]],
    ];
    const stats = findTriangleIntersections(welded(triangles));
    expect(stats.status).toBe("exact");
    expect(stats.intersectionCount).toBe(1);
  });

  it("共面容差按归一化平面距离（5e-6mm 量级噪声不导致漏检）", () => {
    // 100mm 尺度斜面 A 与位于其内部、沿法向整体偏移 5e-6 的平行面 B（AABB 相交，仅平面距离区分）
    const p0: [number, number, number] = [0, 0, 0];
    const p1: [number, number, number] = [100, 0, 10];
    const p2: [number, number, number] = [0, 100, 20];
    const u: [number, number, number] = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const v: [number, number, number] = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const n: [number, number, number] = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ];
    const len = Math.hypot(n[0], n[1], n[2]);
    const off = 5e-6;
    const shift: [number, number, number] = [(n[0] / len) * off, (n[1] / len) * off, (n[2] / len) * off];
    const mix = (a: number, b: number, c: number): [number, number, number] => [
      p0[0] * a + p1[0] * b + p2[0] * c + shift[0],
      p0[1] * a + p1[1] * b + p2[1] * c + shift[1],
      p0[2] * a + p1[2] * b + p2[2] * c + shift[2],
    ];
    const triangles: Triangles = [
      [p0, p1, p2],
      [mix(0.5, 0.3, 0.2), mix(0.1, 0.5, 0.4), mix(0.2, 0.2, 0.6)],
    ];
    const stats = findTriangleIntersections(welded(triangles));
    expect(stats.status).toBe("exact");
    expect(stats.intersectionCount).toBe(1);
  });

  it("timeBudgetMs=0（deadline 已过）→ timeout + stopReason=deadline", () => {
    const stats = findTriangleIntersections(welded(DISJOINT_CROSSING_PAIRS_TRIANGLES), {
      deadlineMs: Date.now() - 1,
    });
    expect(stats.status).toBe("timeout");
    expect(stats.stopReason).toBe("deadline");
    expect(stats.checkedPairs).toBe(0);
  });

  it("maxPairs=2 → budget_exceeded，partial 带已考察对数", () => {
    const stats = findTriangleIntersections(welded(DISJOINT_CROSSING_PAIRS_TRIANGLES), { maxPairs: 2 });
    expect(stats.status).toBe("timeout");
    expect(stats.stopReason).toBe("budget_exceeded");
    expect(stats.checkedPairs).toBe(2);
    expect(stats.intersectionCount).toBe(1); // 第一对 (0,1) 已检出
  });

  it("AbortSignal 已取消 → cancelled", () => {
    const controller = new AbortController();
    controller.abort();
    const stats = findTriangleIntersections(welded(CROSSING_PAIR_TRIANGLES), { signal: controller.signal });
    expect(stats.status).toBe("timeout");
    expect(stats.stopReason).toBe("cancelled");
  });

  it("maxReportedPairs 限制报告条数但不影响计数", () => {
    const stats = findTriangleIntersections(welded(DISJOINT_CROSSING_PAIRS_TRIANGLES), { maxReportedPairs: 1 });
    expect(stats.intersectionCount).toBe(2);
    expect(stats.pairs).toHaveLength(1);
  });

  it("trianglesIntersect 直测：相交/不相交组合", () => {
    const mesh = welded([
      [[0, -2, 0], [4, -2, 0], [2, 2, 0]], // 0 水平
      [[2, -1, -3], [2, -1, 3], [2, 2, -3]], // 1 与 0 相交
      [[0, 5, 0], [4, 5, 0], [2, 9, 0]], // 2 与 0 平面平行但分离
      [[20, -1, -3], [20, -1, 3], [20, 2, -3]], // 3 远离
    ]);
    expect(trianglesIntersect(mesh.positions, mesh.indices, 0, 1)).toBe(true);
    expect(trianglesIntersect(mesh.positions, mesh.indices, 0, 2)).toBe(false);
    expect(trianglesIntersect(mesh.positions, mesh.indices, 0, 3)).toBe(false);
    expect(trianglesIntersect(mesh.positions, mesh.indices, 1, 2)).toBe(false);
    expect(trianglesIntersect(mesh.positions, mesh.indices, 2, 3)).toBe(false);
  });
});
