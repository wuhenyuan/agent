/**
 * 测试用合成网格：程序化生成小型网格并序列化为 STL binary/ASCII 与 OBJ 文本。
 * 全部确定性，几十个三角形量级。
 */
import type { Mesh } from "../geometry/mesh.js";

export type Triangles = Array<[[number, number, number], [number, number, number], [number, number, number]]>;

export function meshFromTriangles(triangles: Triangles): Mesh {
  const positions: number[] = [];
  const indices = new Uint32Array(triangles.length * 3);
  triangles.forEach((tri, t) => {
    for (const vertex of tri) positions.push(vertex[0]!, vertex[1]!, vertex[2]!);
    indices[t * 3] = t * 3;
    indices[t * 3 + 1] = t * 3 + 1;
    indices[t * 3 + 2] = t * 3 + 2;
  });
  return { positions: Float64Array.from(positions), indices };
}

/** 单位立方体（水密，12 个三角形，外向 CCW；manifold-3d 已验证 volume=1） */
export const CUBE_TRIANGLES: Triangles = [
  [[0, 0, 0], [1, 1, 0], [1, 0, 0]],
  [[0, 0, 0], [0, 1, 0], [1, 1, 0]],
  [[0, 0, 1], [1, 0, 1], [1, 1, 1]],
  [[0, 0, 1], [1, 1, 1], [0, 1, 1]],
  [[0, 0, 0], [1, 0, 0], [1, 0, 1]],
  [[0, 0, 0], [1, 0, 1], [0, 0, 1]],
  [[1, 0, 0], [1, 1, 0], [1, 1, 1]],
  [[1, 0, 0], [1, 1, 1], [1, 0, 1]],
  [[1, 1, 0], [0, 1, 0], [0, 1, 1]],
  [[1, 1, 0], [0, 1, 1], [1, 1, 1]],
  [[0, 1, 0], [0, 0, 0], [0, 0, 1]],
  [[0, 1, 0], [0, 0, 1], [0, 1, 1]],
];

/** 开洞立方体：去掉 z=1 顶面 → 顶面 4 条边为边界边 */
export const OPEN_CUBE_TRIANGLES: Triangles = CUBE_TRIANGLES.filter(
  (_tri, index) => index !== 2 && index !== 3,
);

/**
 * 自相交贴面对：水平三角形 A(z=0) 与竖直三角形 B(x=2) 内部斜穿。
 * 无共享顶点 → 1 对待检、1 处相交。
 */
export const CROSSING_PAIR_TRIANGLES: Triangles = [
  [[0, -2, 0], [4, -2, 0], [2, 2, 0]],
  [[2, -1, -3], [2, -1, 3], [2, 2, -3]],
];

/**
 * 共享焊点的"穿越"对：B 与 A 共享顶点 (0,-2,0) 但几何上仍刺穿 A 内部。
 * 用于验证"共享焊点索引的三角形对被排除"。
 */
export const SHARED_VERTEX_CROSSING_TRIANGLES: Triangles = [
  [[0, -2, 0], [4, -2, 0], [2, 2, 0]],
  [[0, -2, 0], [2, -1, -3], [2, -1, 3]],
];

/** 两组互不相交的自相交对（4 个三角形，两两无共享顶点）→ 6 个待检对 */
export const DISJOINT_CROSSING_PAIRS_TRIANGLES: Triangles = [
  ...CROSSING_PAIR_TRIANGLES,
  ...CROSSING_PAIR_TRIANGLES.map((tri) =>
    tri.map((v) => [v[0]! + 10, v[1]! + 10, v[2]! + 10] as [number, number, number]) as [[number, number, number], [number, number, number], [number, number, number]],
  ),
];

/** 立方体 + 一个共线零面积三角形（退化） */
export const DEGENERATE_CUBE_TRIANGLES: Triangles = [
  ...CUBE_TRIANGLES,
  [[0, 0, 0], [1, 0, 0], [2, 0, 0]],
];

/**
 * 非流形构造：两个四面体沿一条边粘合（共享 2 个顶点）。
 * 共享边 ab 被 4 个三角形邻接 → nonManifoldEdges = 1；各自封闭 → boundaryEdges = 0。
 */
export const EDGE_GLUED_TETRAHEDRA_TRIANGLES: Triangles = [
  // 四面体 1：a,b,c,d
  [[0, 0, 0], [1, 0, 0], [0, 1, 0]], // a b c
  [[0, 0, 0], [1, 0, 0], [0, 0, 1]], // a b d
  [[0, 0, 0], [0, 1, 0], [0, 0, 1]], // a c d
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]], // b c d
  // 四面体 2：a,b,g,h（贴边 ab）
  [[0, 0, 0], [1, 0, 0], [0.5, -1, 0]], // a b g
  [[0, 0, 0], [1, 0, 0], [0.5, -1, 1]], // a b h
  [[0, 0, 0], [0.5, -1, 0], [0.5, -1, 1]], // a g h
  [[1, 0, 0], [0.5, -1, 0], [0.5, -1, 1]], // b g h
];

/** 缺底面的四面体（非封闭）→ manifold-3d 构造抛 NotManifold */
export const OPEN_TETRAHEDRON_TRIANGLES: Triangles = [
  [[0, 0, 0], [0, 1, 0], [1, 0, 0]],
  [[0, 0, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 0], [0, 0, 1], [0, 1, 0]],
];

// ---------- STL 序列化 ----------

const STL_HEADER = Buffer.alloc(80);
STL_HEADER.write("capability-mesh synthetic", 0, "ascii");

export function stlBinaryBytes(triangles: Triangles, headerText?: string): Uint8Array {
  const buffer = Buffer.alloc(84 + triangles.length * 50);
  if (headerText !== undefined) Buffer.from(headerText, "ascii").copy(buffer, 0, 0, Math.min(80, headerText.length));
  else STL_HEADER.copy(buffer, 0);
  buffer.writeUInt32LE(triangles.length, 80);
  triangles.forEach((tri, t) => {
    const base = 84 + t * 50;
    buffer.writeFloatLE(0, base); // normal x
    buffer.writeFloatLE(0, base + 4);
    buffer.writeFloatLE(0, base + 8);
    tri.forEach((vertex, k) => {
      buffer.writeFloatLE(vertex[0]!, base + 12 + k * 12);
      buffer.writeFloatLE(vertex[1]!, base + 12 + k * 12 + 4);
      buffer.writeFloatLE(vertex[2]!, base + 12 + k * 12 + 8);
    });
    buffer.writeUInt16LE(0, base + 48);
  });
  return new Uint8Array(buffer);
}

export function stlAsciiText(triangles: Triangles, solidName = "synthetic"): string {
  const lines: string[] = [`solid ${solidName}`];
  for (const tri of triangles) {
    lines.push("facet normal 0 0 0", "  outer loop");
    for (const vertex of tri) {
      lines.push(`    vertex ${vertex[0]} ${vertex[1]} ${vertex[2]}`);
    }
    lines.push("  endloop", "endfacet");
  }
  lines.push(`endsolid ${solidName}`);
  return lines.join("\n");
}

/** STL 序列化的容差说明：float32 存储有精度损失，靠近容差边界的断言须留余量 */
export function stlFiles(triangles: Triangles): Record<string, Uint8Array> {
  return {
    "/data/models/cube.stl": stlBinaryBytes(triangles),
    "/data/models/cube_ascii.stl": new TextEncoder().encode(stlAsciiText(triangles)),
  };
}

export function objText(triangles: Triangles, objectName = "synthetic"): string {
  const lines: string[] = [`# synthetic ${objectName}`, `o ${objectName}`];
  for (const tri of triangles) {
    for (const vertex of tri) lines.push(`v ${vertex[0]} ${vertex[1]} ${vertex[2]}`);
  }
  for (let t = 0; t < triangles.length; t++) {
    const a = t * 3 + 1;
    lines.push(`f ${a} ${a + 1} ${a + 2}`);
  }
  return lines.join("\n");
}
