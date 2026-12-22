import { describe, expect, it } from "vitest";
import { assertConsistentMesh, triangleCount, weldVertices } from "./mesh.js";
import type { Mesh } from "./mesh.js";
import { CUBE_TRIANGLES, meshFromTriangles } from "../testing/fixtures.js";

describe("triangleCount / assertConsistentMesh", () => {
  it("soup 网格的三角形数", () => {
    expect(triangleCount(meshFromTriangles(CUBE_TRIANGLES))).toBe(12);
  });

  it("索引越界即抛错（不变量守卫）", () => {
    const bad: Mesh = {
      positions: Float64Array.from([0, 0, 0]),
      indices: Uint32Array.from([5, 0, 1]),
    };
    expect(() => assertConsistentMesh(bad)).toThrow(/超出顶点范围/);
  });
});

describe("weldVertices", () => {
  it("按量化坐标合并重复顶点并重映射索引（36 顶点 soup → 8 顶点）", () => {
    const soup = meshFromTriangles(CUBE_TRIANGLES); // 36 个重复顶点
    const welded = weldVertices(soup, 1e-6);
    expect(welded.originalVertexCount).toBe(36);
    expect(welded.mesh.positions).toHaveLength(8 * 3);
    expect(welded.mesh.indices).toHaveLength(36);
    // 每个三角形仍引用 3 个不同顶点
    for (let t = 0; t < 12; t++) {
      const [a, b, c] = [
        welded.mesh.indices[t * 3]!,
        welded.mesh.indices[t * 3 + 1]!,
        welded.mesh.indices[t * 3 + 2]!,
      ];
      expect(new Set([a, b, c]).size).toBe(3);
    }
    // 焊点后位置不变：8 个唯一顶点即立方体角点
    const corners = new Set(
      Array.from({ length: 8 }, (_v, k) =>
        [welded.mesh.positions[k * 3]!, welded.mesh.positions[k * 3 + 1]!, welded.mesh.positions[k * 3 + 2]!].join(","),
      ),
    );
    expect(corners.size).toBe(8);
    expect(corners).toContain("0,0,0");
    expect(corners).toContain("1,1,1");
  });

  it("vertexMap 旧→新一致（首见顶点保留原坐标）", () => {
    const soup = meshFromTriangles(CUBE_TRIANGLES);
    const welded = weldVertices(soup, 1e-6);
    // soup 顶点 0 是 (0,0,0)，其映射应为 welded 中的 (0,0,0) 位置
    const mapped = welded.vertexMap[0]!;
    expect([welded.mesh.positions[mapped * 3]!, welded.mesh.positions[mapped * 3 + 1]!, welded.mesh.positions[mapped * 3 + 2]!]).toEqual([0, 0, 0]);
    // 所有引用相同旧顶点位置的项映射到相同新顶点
    const first = soup.positions.slice(0, 3);
    for (let v = 0; v < welded.originalVertexCount; v++) {
      const same = (
        soup.positions[v * 3]! === first[0]! &&
        soup.positions[v * 3 + 1]! === first[1]! &&
        soup.positions[v * 3 + 2]! === first[2]!
      );
      if (same) expect(welded.vertexMap[v]!).toBe(mapped);
    }
  });

  it("epsilon 内的近重合顶点被合并", () => {
    // 4e-7 < epsilon(1e-6)：量化 round(4e-7/1e-6)=0 → 与原点同格合并
    const mesh = {
      positions: Float64Array.from([0, 0, 0, 4e-7, 0, 0]),
      indices: Uint32Array.from([0, 1, 1]),
    };
    const welded = weldVertices(mesh, 1e-6);
    expect(welded.mesh.positions).toHaveLength(3);
    expect(welded.mesh.indices).toEqual(Uint32Array.from([0, 0, 0]));
  });

  it("epsilon=0 时仅精确相等合并", () => {
    const mesh = {
      positions: Float64Array.from([0, 0, 0, 4e-7, 0, 0]),
      indices: Uint32Array.from([0, 1, 1]),
    };
    const welded = weldVertices(mesh, 0);
    expect(welded.mesh.positions).toHaveLength(6);
  });
});
