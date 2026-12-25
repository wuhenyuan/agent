/**
 * 三角形对相交测试（Möller 型三角形-三角形相交判定）。
 *
 * 输入必须是**焊点后**的网格：共享任一顶点索引的三角形对视为相邻面，直接排除
 * （相邻面共享边/点是连接关系，不是自相交）。剩余对先做 AABB 预筛，再做精确判定。
 *
 * 支持 deadline（Date.now 检查点）、maxPairs 上限与 AbortSignal：
 * 触达任一上限即停止，返回 {status:"timeout", checkedPairs, intersectionCount}，
 * stopReason 区分 deadline（时间预算）/ budget_exceeded（对数预算）/ cancelled（外部取消）。
 *
 * 精确判定采用 Möller 的区间法：
 * 1. A 对 B 所在平面、B 对 A 所在平面各做符号剔除；
 * 2. 非共面：两平面交线方向已知，A∩plane(B) 与 B∩plane(A) 各化成一个共线线段，
 *    在交线主轴上做一维区间重叠；
 * 3. 共面：投影到主轴平面做 2D 三角形重叠（边相交 + 顶点包含）。
 * 仅点接触（如单顶点触到另一三角形平面）不报告为相交——与"排除共享焊点对"同一容差语义。
 */
import { assertConsistentMesh } from "./mesh.js";
import type { Mesh } from "./mesh.js";

export type IntersectStopReason = "deadline" | "budget_exceeded" | "cancelled";

export interface IntersectionStats {
  status: "exact" | "timeout";
  /** 已考察（过相邻排除后）的对数，含 AABB 预筛淘汰的对 */
  checkedPairs: number;
  intersectionCount: number;
  /** 相交对（三角形索引），按发现顺序，最多 maxReportedPairs 个 */
  pairs: Array<[number, number]>;
  /** status=timeout 时给出触发上限的原因 */
  stopReason?: IntersectStopReason;
}

export interface IntersectOptions {
  /** 绝对时间戳（Date.now()），达到即停 */
  deadlineMs?: number;
  /** 最多考察多少对，达到即停 */
  maxPairs?: number;
  /** 最多报告多少个相交对（默认 64） */
  maxReportedPairs?: number;
  /** 协作式取消 */
  signal?: AbortSignal;
  /** 每考察多少对做一次超时/取消检查（默认 256，即时间片） */
  checkpointEvery?: number;
}

export const MAX_REPORTED_PAIRS = 64;
const DEFAULT_CHECKPOINT_EVERY = 256;

export function findTriangleIntersections(
  mesh: Mesh,
  options: IntersectOptions = {},
): IntersectionStats {
  assertConsistentMesh(mesh);
  const { positions, indices } = mesh;
  const triCount = Math.trunc(indices.length / 3);
  const maxPairs = options.maxPairs ?? Number.POSITIVE_INFINITY;
  const deadlineMs = options.deadlineMs;
  const signal = options.signal;
  const checkpointEvery = Math.max(1, options.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY);
  const maxReportedPairs = options.maxReportedPairs ?? MAX_REPORTED_PAIRS;

  // 预计算每三角形包围盒
  const boxMin = new Float64Array(triCount * 3);
  const boxMax = new Float64Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    for (let axis = 0; axis < 3; axis++) {
      let lo = Number.POSITIVE_INFINITY;
      let hi = Number.NEGATIVE_INFINITY;
      for (let k = 0; k < 3; k++) {
        const value = positions[indices[t * 3 + k]! * 3 + axis]!;
        if (value < lo) lo = value;
        if (value > hi) hi = value;
      }
      boxMin[t * 3 + axis] = lo;
      boxMax[t * 3 + axis] = hi;
    }
  }

  let checkedPairs = 0;
  let intersectionCount = 0;
  const pairs: Array<[number, number]> = [];

  const stopTimeOrCancel = (): IntersectStopReason | undefined => {
    if (signal?.aborted) return "cancelled";
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) return "deadline";
    return undefined;
  };

  const initialStop = checkedPairs >= maxPairs
    ? "budget_exceeded"
    : stopTimeOrCancel();
  if (initialStop !== undefined) {
    return { status: "timeout", checkedPairs, intersectionCount, pairs, stopReason: initialStop };
  }

  for (let i = 0; i < triCount; i++) {
    for (let j = i + 1; j < triCount; j++) {
      // 对数预算逐对检查（代价 O(1)）；时间/取消按时间片（checkpointEvery）检查
      if (maxPairs !== Number.POSITIVE_INFINITY && checkedPairs >= maxPairs) {
        return { status: "timeout", checkedPairs, intersectionCount, pairs, stopReason: "budget_exceeded" };
      }
      if (checkedPairs % checkpointEvery === 0) {
        const stop = stopTimeOrCancel();
        if (stop !== undefined) {
          return { status: "timeout", checkedPairs, intersectionCount, pairs, stopReason: stop };
        }
      }
      // 共享任一焊点索引 → 相邻面，排除且不消耗预算
      if (sharesAnyVertex(indices, i, j)) continue;
      checkedPairs++;
      if (!boxesOverlap(boxMin, boxMax, i, j)) continue;
      if (trianglesIntersect(positions, indices, i, j)) {
        intersectionCount++;
        if (pairs.length < maxReportedPairs) pairs.push([i, j]);
      }
    }
  }

  return { status: "exact", checkedPairs, intersectionCount, pairs };
}

function sharesAnyVertex(indices: Uint32Array, a: number, b: number): boolean {
  for (let ka = 0; ka < 3; ka++) {
    const va = indices[a * 3 + ka]!;
    for (let kb = 0; kb < 3; kb++) {
      if (va === indices[b * 3 + kb]!) return true;
    }
  }
  return false;
}

function boxesOverlap(
  boxMin: Float64Array,
  boxMax: Float64Array,
  a: number,
  b: number,
): boolean {
  for (let axis = 0; axis < 3; axis++) {
    if (boxMax[a * 3 + axis]! < boxMin[b * 3 + axis]!) return false;
    if (boxMax[b * 3 + axis]! < boxMin[a * 3 + axis]!) return false;
  }
  return true;
}

type Vec3 = [number, number, number];

/** 精确三角形-三角形相交判定（见模块注释的区间法） */
export function trianglesIntersect(
  positions: Float64Array,
  indices: Uint32Array,
  triA: number,
  triB: number,
): boolean {
  const a0 = vertexOf(positions, indices, triA, 0);
  const a1 = vertexOf(positions, indices, triA, 1);
  const a2 = vertexOf(positions, indices, triA, 2);
  const b0 = vertexOf(positions, indices, triB, 0);
  const b1 = vertexOf(positions, indices, triB, 1);
  const b2 = vertexOf(positions, indices, triB, 2);

  const n1 = cross(sub(a1, a0), sub(a2, a0));
  const n2 = cross(sub(b1, b0), sub(b2, b0));
  const len1 = Math.hypot(n1[0]!, n1[1]!, n1[2]!);
  const len2 = Math.hypot(n2[0]!, n2[1]!, n2[2]!);
  // 退化三角形（法向量为零）无法定义平面，不报告相交
  if (len1 <= 0 || len2 <= 0) return false;
  // 单位法向量：平面距离除以 |n| 后才是有长度量纲的几何距离（旧实现与未归一化点积比较，等效容差 ~1e-11mm）
  const u1: Vec3 = [n1[0]! / len1, n1[1]! / len1, n1[2]! / len1];
  const u2: Vec3 = [n2[0]! / len2, n2[1]! / len2, n2[2]! / len2];
  const d1 = dot(u1, a0);
  const distBToPlaneA = [dot(u1, b0) - d1, dot(u1, b1) - d1, dot(u1, b2) - d1];
  const d2 = dot(u2, b0);
  const distAToPlaneB = [dot(u2, a0) - d2, dot(u2, a1) - d2, dot(u2, a2) - d2];

  // 尺度相关容差（长度单位，mm 量级模型约 1e-3mm，与 float32 噪声/焊点容差同量级；
  // 2D 判定用面积量纲单独给更小容差）
  const scale = Math.max(
    1,
    maxAbs(a0), maxAbs(a1), maxAbs(a2),
    maxAbs(b0), maxAbs(b1), maxAbs(b2),
  );
  const eps = Math.max(1e-5 * scale, 1e-6);
  const eps2d = 1e-9 * scale;

  if (allStrictlyOneSide(distAToPlaneB, eps)) return false;
  if (allStrictlyOneSide(distBToPlaneA, eps)) return false;

  const aCoplanarWithB = allWithin(distAToPlaneB, eps);
  const bCoplanarWithA = allWithin(distBToPlaneA, eps);
  if (aCoplanarWithB && bCoplanarWithA) {
    return coplanarTrianglesIntersect(a0, a1, a2, b0, b1, b2, dominantAxis(n1), eps2d);
  }

  const dir = cross(u1, u2);
  if (maxAbs(dir) <= 1e-9) {
    // 平行且不共面 → 不相交
    return false;
  }
  const axis = dominantAxis(dir);

  const segA = clipTriangleToPlane(a0, a1, a2, distAToPlaneB, axis, eps);
  if (segA === undefined) return false;
  const segB = clipTriangleToPlane(b0, b1, b2, distBToPlaneA, axis, eps);
  if (segB === undefined) return false;

  // 两段都位于两平面交线上（主轴投影后共线）→ 一维区间重叠
  return Math.max(segA[0], segB[0]) <= Math.min(segA[1], segB[1]) + eps;
}

function vertexOf(
  positions: Float64Array,
  indices: Uint32Array,
  tri: number,
  k: number,
): Vec3 {
  const base = indices[tri * 3 + k]! * 3;
  return [positions[base]!, positions[base + 1]!, positions[base + 2]!];
}

function clipTriangleToPlane(
  v0: Vec3,
  v1: Vec3,
  v2: Vec3,
  distances: number[],
  axis: number,
  eps: number,
): [number, number] | undefined {
  const verts = [v0, v1, v2];
  const scalars: number[] = [];
  for (let k = 0; k < 3; k++) {
    if (Math.abs(distances[k]!) <= eps) scalars.push(verts[k]![axis]!);
  }
  for (let k = 0; k < 3; k++) {
    const dk = distances[k]!;
    const dn = distances[(k + 1) % 3]!;
    if (dk * dn < 0) {
      const t = dk / (dk - dn);
      const from = verts[k]!;
      const to = verts[(k + 1) % 3]!;
      scalars.push(from[axis]! + t * (to[axis]! - from[axis]!));
    }
  }
  if (scalars.length < 2) return undefined;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const s of scalars) {
    if (s < lo) lo = s;
    if (s > hi) hi = s;
  }
  return [lo, hi];
}

function coplanarTrianglesIntersect(
  a0: Vec3,
  a1: Vec3,
  a2: Vec3,
  b0: Vec3,
  b1: Vec3,
  b2: Vec3,
  axis: number,
  eps: number,
): boolean {
  const a: [Vec2, Vec2, Vec2] = [project2(a0, axis), project2(a1, axis), project2(a2, axis)];
  const b: [Vec2, Vec2, Vec2] = [project2(b0, axis), project2(b1, axis), project2(b2, axis)];
  for (let ia = 0; ia < 3; ia++) {
    const pa1 = a[ia]!;
    const pa2 = a[(ia + 1) % 3]!;
    for (let ib = 0; ib < 3; ib++) {
      if (segmentsIntersect2D(pa1, pa2, b[ib]!, b[(ib + 1) % 3]!, eps)) return true;
    }
  }
  for (const p of a) if (pointInTriangle2D(p, b, eps)) return true;
  for (const p of b) if (pointInTriangle2D(p, a, eps)) return true;
  return false;
}

type Vec2 = [number, number];

function project2(v: Vec3, axis: number): Vec2 {
  const keep = [0, 1, 2].filter((k) => k !== axis);
  return [v[keep[0]!]!, v[keep[1]!]!];
}

function orient2D(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!);
}

function segmentsIntersect2D(p1: Vec2, p2: Vec2, q1: Vec2, q2: Vec2, eps: number): boolean {
  const d1 = orient2D(q1, q2, p1);
  const d2 = orient2D(q1, q2, p2);
  const d3 = orient2D(p1, p2, q1);
  const d4 = orient2D(p1, p2, q2);
  const tol = eps;
  return ((d1 > tol && d2 < -tol) || (d1 < -tol && d2 > tol)) &&
    ((d3 > tol && d4 < -tol) || (d3 < -tol && d4 > tol));
}

function pointInTriangle2D(p: Vec2, tri: [Vec2, Vec2, Vec2], eps: number): boolean {
  const signs = [0, 1, 2].map((k) => orient2D(tri[k]!, tri[(k + 1) % 3]!, p));
  const hasPositive = signs.some((s) => s > eps);
  const hasNegative = signs.some((s) => s < -eps);
  return !(hasPositive && hasNegative);
}

function dominantAxis(v: Vec3): number {
  const absX = Math.abs(v[0]!);
  const absY = Math.abs(v[1]!);
  const absZ = Math.abs(v[2]!);
  if (absX >= absY && absX >= absZ) return 0;
  if (absY >= absZ) return 1;
  return 2;
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1]! * b[2]! - a[2]! * b[1]!,
    a[2]! * b[0]! - a[0]! * b[2]!,
    a[0]! * b[1]! - a[1]! * b[0]!,
  ];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
}

function maxAbs(v: Vec3): number {
  return Math.max(Math.abs(v[0]!), Math.abs(v[1]!), Math.abs(v[2]!));
}

function allStrictlyOneSide(distances: number[], eps: number): boolean {
  return distances.every((d) => d > eps) || distances.every((d) => d < -eps);
}

function allWithin(distances: number[], eps: number): boolean {
  return distances.every((d) => Math.abs(d) <= eps);
}
