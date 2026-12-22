/**
 * Mesh 基础类型与焊点（welding）。
 * 纯几何核心：无 ctx 依赖、确定性、全部可单测。
 *
 * Mesh 约定：positions 为三角形 soup（每 3 个 Float64 为一个顶点的 x/y/z），
 * indices 每 3 个 Uint32 为一个三角形的三个顶点索引。
 */
import type { CapabilityError } from "@agent-platform/contracts";

export interface Mesh {
  positions: Float64Array;
  indices: Uint32Array;
}

export function triangleCount(mesh: Mesh): number {
  return Math.trunc(mesh.indices.length / 3);
}

/** 不变量检查：长度是 3 的倍数且索引在顶点范围内。违反即内部/上游数据缺陷。 */
export function assertConsistentMesh(mesh: Mesh): void {
  if (mesh.positions.length % 3 !== 0) {
    throw new Error(`positions 长度不是 3 的倍数: ${mesh.positions.length}`);
  }
  if (mesh.indices.length % 3 !== 0) {
    throw new Error(`indices 长度不是 3 的倍数: ${mesh.indices.length}`);
  }
  const vertexCount = Math.trunc(mesh.positions.length / 3);
  for (let i = 0; i < mesh.indices.length; i++) {
    const idx = mesh.indices[i]!;
    if (idx >= vertexCount) {
      throw new Error(`indices[${i}]=${idx} 超出顶点范围 (vertexCount=${vertexCount})`);
    }
  }
}

export interface WeldResult {
  /** 焊点后的网格：positions 按首次出现去重，indices 重映射 */
  mesh: Mesh;
  /** 旧顶点索引 → 新顶点索引 */
  vertexMap: Int32Array;
  /** 焊点前的顶点数 */
  originalVertexCount: number;
}

/**
 * 按量化坐标焊点：坐标除以 epsilon 后取整作为合并键。
 * epsilon <= 0 时按精确坐标合并。
 * 返回新索引（与去重后的 positions 配套），旧→新映射一并返回。
 */
export function weldVertices(mesh: Mesh, epsilon: number): WeldResult {
  const { positions, indices } = mesh;
  const vertexCount = Math.trunc(positions.length / 3);
  const firstByQuant = new Map<string, number>();
  const vertexMap = new Int32Array(vertexCount);
  const welded: number[] = [];

  for (let v = 0; v < vertexCount; v++) {
    const x = positions[v * 3]!;
    const y = positions[v * 3 + 1]!;
    const z = positions[v * 3 + 2]!;
    const key = quantizationKey(x, y, z, epsilon);
    const existing = firstByQuant.get(key);
    if (existing === undefined) {
      const newIndex = Math.trunc(welded.length / 3);
      welded.push(x, y, z);
      firstByQuant.set(key, newIndex);
      vertexMap[v] = newIndex;
    } else {
      vertexMap[v] = existing;
    }
  }

  const weldedIndices = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    weldedIndices[i] = vertexMap[indices[i]!]!;
  }

  return {
    mesh: { positions: Float64Array.from(welded), indices: weldedIndices },
    vertexMap,
    originalVertexCount: vertexCount,
  };
}

function quantizationKey(x: number, y: number, z: number, epsilon: number): string {
  if (epsilon > 0) {
    return `${Math.round(x / epsilon)},${Math.round(y / epsilon)},${Math.round(z / epsilon)}`;
  }
  return `${x},${y},${z}`;
}

/** 供错误映射复用：把不合法的网格输入统一为 permanent 解析失败 */
export function meshInputError(message: string): CapabilityError {
  return {
    code: "MESH_PARSE_FAILED",
    category: "permanent",
    message,
    retryable: false,
  };
}
