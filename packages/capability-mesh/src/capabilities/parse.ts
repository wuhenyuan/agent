/**
 * mesh.parse —— 网格解析（规范 §12.1）。
 * ctx.fs.readFile → 按 .stl/.obj 解析 → 输出 {triangleCount, format, unit}。
 * 事实（subject=modelPath）：mesh.triangle_count / mesh.format / mesh.degenerate_triangles。
 * .glb 等其他格式如实拒绝（UNSUPPORTED_MODEL_FORMAT, permanent）。
 */
import type { CapabilityContext, CapabilityDescriptor, FactRecord } from "@agent-platform/contracts";
import { assertConsistentMesh, triangleCount } from "../geometry/mesh.js";
import type { Mesh } from "../geometry/mesh.js";
import {
  defineExecutor,
  inputObject,
  loadModel,
  stringField,
} from "./base.js";
import type { ModelFormat } from "./base.js";

export const MESH_PARSE_ID = "mesh.parse";
export const MESH_PARSE_VERSION = "1.0.0";
const CAPABILITY_DOMAIN = "mesh";

export interface MeshParseInput {
  modelPath: string;
}

export interface MeshParseOutput {
  triangleCount: number;
  format: ModelFormat;
  unit: "mm";
}

export const meshParseDescriptor: CapabilityDescriptor = {
  id: MESH_PARSE_ID,
  version: MESH_PARSE_VERSION,
  domain: CAPABILITY_DOMAIN,
  title: "网格解析",
  description:
    "读取 .stl（自动嗅探 binary/ASCII）或 .obj 文件并解析为三角形 soup，" +
    "输出 {triangleCount, format, unit}。format ∈ stl-binary|stl-ascii|obj；unit 声明缺省单位 mm。" +
    "坏文件落 failed(MESH_PARSE_FAILED, permanent)。需要 ctx.fs。",
  inputSchema: {
    type: "object",
    properties: { modelPath: { type: "string" } },
    required: ["modelPath"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      triangleCount: { type: "number", minimum: 0 },
      format: { enum: ["stl-binary", "stl-ascii", "obj"] },
      unit: { enum: ["mm"] },
    },
    required: ["triangleCount", "format", "unit"],
    additionalProperties: false,
  },
  executionHints: {
    timeoutMs: 15_000,
    idempotent: true,
    sideEffects: ["fs.read"],
    costTier: "medium",
    concurrency: "parallel",
  },
  stability: "experimental",
  allowInPlan: true,
};

/** 零面积退化三角形计数（解析后、焊点前的 soup 上统计） */
function countDegenerateTriangles(mesh: Mesh): number {
  assertConsistentMesh(mesh);
  let count = 0;
  const { positions, indices } = mesh;
  for (let t = 0; t < triangleCount(mesh); t++) {
    const a = indices[t * 3]! * 3;
    const b = indices[t * 3 + 1]! * 3;
    const c = indices[t * 3 + 2]! * 3;
    const ux = positions[b]! - positions[a]!;
    const uy = positions[b + 1]! - positions[a + 1]!;
    const uz = positions[b + 2]! - positions[a + 2]!;
    const vx = positions[c]! - positions[a]!;
    const vy = positions[c + 1]! - positions[a + 1]!;
    const vz = positions[c + 2]! - positions[a + 2]!;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    if (nx * nx + ny * ny + nz * nz <= 1e-24) count++;
  }
  return count;
}

export const meshParseExecutor = defineExecutor<MeshParseInput, MeshParseOutput>(
  meshParseDescriptor,
  async (input, ctx) => {
    const args = inputObject(MESH_PARSE_ID, input);
    const modelPath = stringField(MESH_PARSE_ID, args, "modelPath");
    ctx.reportProgress({ percent: 5, message: `解析 ${modelPath}` });

    const loaded = await loadModel(ctx, modelPath);
    const count = triangleCount(loaded.mesh);
    ctx.reportProgress({ percent: 100, message: `解析完成：${count} 个三角形` });

    const facts: FactRecord[] = [
      {
        subject: modelPath,
        key: "mesh.triangle_count",
        value: count,
        evidence: { format: loaded.format, capabilityVersion: MESH_PARSE_VERSION },
      },
      {
        subject: modelPath,
        key: "mesh.format",
        value: loaded.format,
        evidence: { capabilityVersion: MESH_PARSE_VERSION },
      },
      {
        subject: modelPath,
        key: "mesh.degenerate_triangles",
        value: countDegenerateTriangles(loaded.mesh),
        evidence: { method: "zero-area cross product", capabilityVersion: MESH_PARSE_VERSION },
      },
    ];
    ctx.emit({
      type: "mesh.detection.concluded",
      payload: {
        capabilityId: MESH_PARSE_ID,
        version: MESH_PARSE_VERSION,
        subject: modelPath,
        status: "succeeded",
        summary: `解析为 ${loaded.format}，${count} 个三角形（${loaded.unit}）`,
      },
    });

    return {
      status: "succeeded",
      output: { triangleCount: count, format: loaded.format, unit: loaded.unit },
      facts,
    };
  },
);
