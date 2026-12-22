/**
 * 拓扑统计：在**焊点后**的网格上逐边统计。
 * - boundaryEdges：邻接面数 = 1 的边
 * - nonManifoldEdges：邻接面数 > 2 的边
 * - degenerateTriangles：零面积（面积² ≤ areaEpsilon²）的三角形
 * - connectedComponents：union-find 求连通分量
 * 退化三角形只计数，不参与边邻接与连通分量统计（避免退化边污染邻接计数）。
 */
import { assertConsistentMesh, triangleCount } from "./mesh.js";
import type { Mesh } from "./mesh.js";

export interface TopologyStats {
  boundaryEdges: number;
  nonManifoldEdges: number;
  degenerateTriangles: number;
  connectedComponents: number;
}

/** 默认零面积判定阈值（绝对面积²）；mm 量级合成网格下足够 */
export const DEFAULT_AREA_EPSILON = 1e-12;

export function analyzeTopology(mesh: Mesh, areaEpsilon: number = DEFAULT_AREA_EPSILON): TopologyStats {
  assertConsistentMesh(mesh);
  const areaEps2 = Math.max(0, areaEpsilon) * Math.max(0, areaEpsilon);
  const { positions, indices } = mesh;

  const edgeAdjacency = new Map<string, number>();
  const components = new UnionFind();

  let degenerateTriangles = 0;
  for (let t = 0; t < triangleCount(mesh); t++) {
    const i0 = indices[t * 3]!;
    const i1 = indices[t * 3 + 1]!;
    const i2 = indices[t * 3 + 2]!;
    if (isDegenerate(positions, i0, i1, i2, areaEps2)) {
      degenerateTriangles++;
      continue;
    }
    components.add(i0);
    components.add(i1);
    components.add(i2);
    components.union(i0, i1);
    components.union(i1, i2);
    recordEdge(edgeAdjacency, i0, i1);
    recordEdge(edgeAdjacency, i1, i2);
    recordEdge(edgeAdjacency, i2, i0);
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const adjacency of edgeAdjacency.values()) {
    if (adjacency === 1) boundaryEdges++;
    else if (adjacency > 2) nonManifoldEdges++;
  }

  return {
    boundaryEdges,
    nonManifoldEdges,
    degenerateTriangles,
    connectedComponents: components.componentCount(),
  };
}

function isDegenerate(
  positions: Float64Array,
  i0: number,
  i1: number,
  i2: number,
  areaEps2: number,
): boolean {
  const ax = positions[i0 * 3]!;
  const ay = positions[i0 * 3 + 1]!;
  const az = positions[i0 * 3 + 2]!;
  const bx = positions[i1 * 3]!;
  const by = positions[i1 * 3 + 1]!;
  const bz = positions[i1 * 3 + 2]!;
  const cx = positions[i2 * 3]!;
  const cy = positions[i2 * 3 + 1]!;
  const cz = positions[i2 * 3 + 2]!;
  const ux = bx - ax;
  const uy = by - ay;
  const uz = bz - az;
  const vx = cx - ax;
  const vy = cy - ay;
  const vz = cz - az;
  // 叉积长度平方 = (2 × 面积)²
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  return nx * nx + ny * ny + nz * nz <= areaEps2;
}

function recordEdge(adjacency: Map<string, number>, a: number, b: number): void {
  const key = a < b ? `${a}:${b}` : `${b}:${a}`;
  adjacency.set(key, (adjacency.get(key) ?? 0) + 1);
}

class UnionFind {
  private readonly parent = new Map<number, number>();

  add(v: number): void {
    if (!this.parent.has(v)) this.parent.set(v, v);
  }

  find(v: number): number {
    let root = v;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    // 路径压缩
    let cur = v;
    while (this.parent.get(cur) !== cur) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    this.add(a);
    this.add(b);
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }

  componentCount(): number {
    const roots = new Set<number>();
    for (const v of this.parent.keys()) roots.add(this.find(v));
    return roots.size;
  }
}
