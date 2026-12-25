/**
 * STL 解析：二进制 + ASCII。
 * 嗅探策略（§任务简报）：先做 84 字节二进制自洽检查（80 字节头 + uint32 三角形数，
 * 84 + 50 × count 必须等于文件长度）；自洽 → binary。
 * 否则看头几行是否以 "solid" 开头且前段出现 "facet" 关键字 → ASCII；
 * 都不是 → CapabilityError{code:"MESH_PARSE_FAILED", category:"permanent", retryable:false}。
 * STL 不携带单位：统一声明缺省单位 "mm"。
 */
import { CapabilityFailure } from "../errors.js";
import type { Mesh } from "./mesh.js";

export type StlFormat = "binary" | "ascii";

export interface StlParseResult {
  mesh: Mesh;
  format: StlFormat;
  /** STL 文件本身不含单位；按任务约定声明缺省单位毫米 */
  unit: "mm";
  triangleCount: number;
}

const BINARY_HEADER_SIZE = 80;
const BINARY_COUNT_OFFSET = 80;
const BINARY_DATA_OFFSET = 84;
const BINARY_TRIANGLE_SIZE = 50;
const ASCII_PROBE_CHARS = 4096;

export function isBinaryStl(data: Uint8Array): boolean {
  if (data.length < BINARY_DATA_OFFSET) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getUint32(BINARY_COUNT_OFFSET, true);
  return BINARY_DATA_OFFSET + count * BINARY_TRIANGLE_SIZE === data.length;
}

function looksLikeAsciiStl(data: Uint8Array): boolean {
  const probe = decodeUtf8(data.subarray(0, ASCII_PROBE_CHARS));
  const trimmed = probe.replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (!trimmed.startsWith("solid")) return false;
  // 纯 "solid" 头不一定是 ASCII：截断的二进制文件头部也可能以 solid 开头。
  // 要求前段出现 facet 关键字才按 ASCII 解析。
  return trimmed.includes("facet");
}

function decodeUtf8(data: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(data);
}

export function parseStl(data: Uint8Array): StlParseResult {
  if (isBinaryStl(data)) return parseBinaryStl(data);
  if (looksLikeAsciiStl(data)) return parseAsciiStl(decodeUtf8(data));
  throw new CapabilityFailure({
    code: "MESH_PARSE_FAILED",
    category: "permanent",
    retryable: false,
    message: "无法识别的 STL：既不是长度自洽的二进制 STL，也不是含 facet 关键字的 ASCII STL",
    detail: { byteSize: data.length },
  });
}

export function parseBinaryStl(data: Uint8Array): StlParseResult {
  if (!isBinaryStl(data)) {
    throw new CapabilityFailure({
      code: "MESH_PARSE_FAILED",
      category: "permanent",
      retryable: false,
      message: "二进制 STL 长度不自洽：84 + 50 × 三角形数 ≠ 文件长度",
      detail: { byteSize: data.length },
    });
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getUint32(BINARY_COUNT_OFFSET, true);
  const positions = new Float64Array(count * 9);
  for (let t = 0; t < count; t++) {
    const base = BINARY_DATA_OFFSET + t * BINARY_TRIANGLE_SIZE;
    for (let k = 0; k < 9; k++) {
      const value = view.getFloat32(base + 12 + k * 4, true);
      if (!Number.isFinite(value)) {
        throw stlFailure(`二进制 STL 第 ${t} 个三角形含非有限坐标`);
      }
      positions[t * 9 + k] = value;
    }
  }
  return finish(positions, "binary");
}

export function parseAsciiStl(text: string): StlParseResult {
  const positions: number[] = [];
  let facetOpen = false;
  let facetVertexCount = 0;
  let sawSolid = false;
  let sawFacet = false;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const raw = lines[lineNo]!;
    const line = raw.trim();
    if (line.length === 0) continue;
    const token = line.toLowerCase();
    if (token.startsWith("solid")) {
      sawSolid = true;
      continue;
    }
    if (token.startsWith("endsolid")) {
      // 多 solid 拼接的 ASCII STL：继续解析后续 solid，不在此截断
      continue;
    }
    if (token.startsWith("facet")) {
      if (facetOpen) throw stlFailure(`第 ${lineNo + 1} 行：facet 嵌套`);
      facetOpen = true;
      sawFacet = true;
      facetVertexCount = 0;
      continue;
    }
    if (token.startsWith("endfacet")) {
      if (!facetOpen) throw stlFailure(`第 ${lineNo + 1} 行：endfacet 缺少配对 facet`);
      if (facetVertexCount !== 3) {
        throw stlFailure(`第 ${lineNo + 1} 行：facet 含 ${facetVertexCount} 个 vertex，应为 3`);
      }
      facetOpen = false;
      continue;
    }
    if (token.startsWith("vertex")) {
      if (!facetOpen) throw stlFailure(`第 ${lineNo + 1} 行：vertex 出现在 facet 之外`);
      const parts = line.split(/\s+/);
      if (parts.length !== 4) {
        throw stlFailure(`第 ${lineNo + 1} 行：vertex 行应为 "vertex x y z"，实为 "${raw.trim()}"`);
      }
      const x = Number.parseFloat(parts[1]!);
      const y = Number.parseFloat(parts[2]!);
      const z = Number.parseFloat(parts[3]!);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw stlFailure(`第 ${lineNo + 1} 行：vertex 坐标无法解析`);
      }
      positions.push(x, y, z);
      facetVertexCount++;
      continue;
    }
    // outer loop / endloop / normal 等其余关键字忽略
  }

  if (!sawSolid) throw stlFailure("ASCII STL 缺少 solid 起始关键字");
  if (facetOpen) throw stlFailure("ASCII STL 在 solid 结束前存在未闭合的 facet");
  if (sawFacet && positions.length === 0) {
    throw stlFailure("ASCII STL 声明了 facet 但未解析出任何顶点");
  }
  return finish(Float64Array.from(positions), "ascii");
}

function finish(positions: Float64Array, format: StlFormat): StlParseResult {
  const triangleCount = Math.trunc(positions.length / 9);
  const indices = new Uint32Array(triangleCount * 3);
  for (let i = 0; i < indices.length; i++) indices[i] = i;
  return {
    mesh: { positions, indices },
    format,
    unit: "mm",
    triangleCount,
  };
}

function stlFailure(message: string): CapabilityFailure {
  return new CapabilityFailure({
    code: "MESH_PARSE_FAILED",
    category: "permanent",
    retryable: false,
    message,
  });
}
