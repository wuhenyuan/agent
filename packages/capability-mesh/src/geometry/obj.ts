/**
 * OBJ 解析：只关心 v / f 行。
 * - f 支持多边形：按扇形（fan）三角化；
 * - f token 支持 "v"、"v/vt"、"v//vn"、"v/vt/vn"，支持负索引（相对当前顶点表末尾，1-based）；
 * - vn / vt / g / s / o / usemtl / mtllib / 注释等其余行一律忽略；
 * - OBJ 不携带单位：统一声明缺省单位 "mm"。
 */
import { CapabilityFailure } from "../errors.js";
import type { Mesh } from "./mesh.js";

export interface ObjParseResult {
  mesh: Mesh;
  /** OBJ 文件本身不含单位；按任务约定声明缺省单位毫米 */
  unit: "mm";
  triangleCount: number;
}

export function parseObj(text: string): ObjParseResult {
  const positions: number[] = [];
  const indices: number[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo]!.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const tokens = line.split(/\s+/);
    const head = tokens[0]!;

    if (head === "v") {
      if (tokens.length < 4) {
        throw objFailure(lineNo, `v 行应为 "v x y z [w]"，实为 "${line}"`);
      }
      const x = Number.parseFloat(tokens[1]!);
      const y = Number.parseFloat(tokens[2]!);
      const z = Number.parseFloat(tokens[3]!);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw objFailure(lineNo, `v 坐标无法解析："${line}"`);
      }
      positions.push(x, y, z);
      continue;
    }

    if (head === "f") {
      if (tokens.length < 4) {
        throw objFailure(lineNo, `f 行至少需要 3 个顶点，实为 "${line}"`);
      }
      const cornerIndices: number[] = [];
      for (let t = 1; t < tokens.length; t++) {
        cornerIndices.push(parseFaceVertex(tokens[t]!, positions.length / 3, lineNo));
      }
      // 扇形三角化：(c0, ck, ck+1)
      for (let k = 1; k + 1 < cornerIndices.length; k++) {
        indices.push(cornerIndices[0]!, cornerIndices[k]!, cornerIndices[k + 1]!);
      }
      continue;
    }

    // vn / vt / g / s / o / usemtl / mtllib / vp / 其他关键字：忽略
  }

  const triangleCount = Math.trunc(indices.length / 3);
  return {
    mesh: {
      positions: Float64Array.from(positions),
      indices: Uint32Array.from(indices),
    },
    unit: "mm",
    triangleCount,
  };
}

/** "v/vt/vn" → 顶点索引（0-based）。正索引 1-based；负索引相对当前顶点数末尾。 */
function parseFaceVertex(token: string, vertexCount: number, lineNo: number): number {
  const raw = token.split("/")[0]!;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n)) {
    throw objFailure(lineNo, `f 顶点索引无法解析："${token}"`);
  }
  let index: number;
  if (n > 0) {
    index = n - 1;
  } else if (n < 0) {
    index = vertexCount + n;
  } else {
    throw objFailure(lineNo, `f 顶点索引 0 非法："${token}"`);
  }
  if (index < 0 || index >= vertexCount) {
    throw objFailure(lineNo, `f 顶点索引 ${n} 超出范围（当前 ${vertexCount} 个顶点）`);
  }
  return index;
}

function objFailure(lineNo: number, message: string): CapabilityFailure {
  return new CapabilityFailure({
    code: "MESH_PARSE_FAILED",
    category: "permanent",
    retryable: false,
    message: `OBJ 第 ${lineNo + 1} 行：${message}`,
  });
}
