/**
 * mesh.manifold.import_test —— Manifold 导入测试（规范 §12.1，WASM Binding）。
 * 动态 import manifold-3d → 从三角形 soup 组 Mesh → 构造 Manifold。
 * - 成功 → succeeded {imported:true, triangleCountOut, volume?, genus?}；
 * - 构造失败/异常 → failed（ManifoldError=几何性质 permanent；其余按 resource），
 *   并 emit "mesh.detection.failed" 事件（failed 结果不能携带 facts，供内核落检测台账）；
 * - 模块缺失/初始化失败 → unknown(reason="manifold_3d_unavailable")。
 * 事实：{key:"manifold_import", value:{status, ...}}。
 */
import type { CapabilityContext, CapabilityDescriptor, FactRecord } from "@agent-platform/contracts";
import {
  defineExecutor,
  inputObject,
  loadModel,
  stringField,
} from "./base.js";
import { weldVertices } from "../geometry/mesh.js";
import { loadManifoldModule, toWasmMesh } from "./manifold-loader.js";
import type { WasmManifold } from "./manifold-loader.js";
import { DEFAULT_WELD_EPSILON } from "./topology.js";

export const MESH_MANIFOLD_IMPORT_TEST_ID = "mesh.manifold.import_test";
export const MESH_MANIFOLD_IMPORT_TEST_VERSION = "1.0.0";

export interface ManifoldImportInput {
  modelPath: string;
}

export interface ManifoldImportOutput {
  imported: true;
  triangleCountOut: number;
  volume?: number;
  genus?: number;
}

export const meshManifoldImportTestDescriptor: CapabilityDescriptor = {
  id: MESH_MANIFOLD_IMPORT_TEST_ID,
  version: MESH_MANIFOLD_IMPORT_TEST_VERSION,
  domain: "mesh",
  title: "Manifold 导入测试",
  description:
    "读取 .stl/.obj 模型，经 manifold-3d（WASM）构造 Manifold 实体（soup 先按 1e-6 焊点——" +
    "STL/OBJ 天然重复顶点，manifold 不做隐式焊点）：成功输出 {imported:true, triangleCountOut, volume, genus}；" +
    "构造被拒（如 NotManifold）落 failed(MANIFOLD_IMPORT_FAILED, permanent)；" +
    "模块不可用落 unknown(manifold_3d_unavailable)。需要 ctx.fs。",
  inputSchema: {
    type: "object",
    properties: { modelPath: { type: "string" } },
    required: ["modelPath"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      imported: { enum: [true] },
      triangleCountOut: { type: "number", minimum: 0 },
      volume: { type: "number" },
      // 不设 minimum：退化/病态网格上 manifold-3d 可能返回负 genus（χ<0），
      // 库如实报告的值必须能通过契约（真实模型实测教训：genus=-9 被旧约束误拒）
      genus: { type: "number" },
    },
    required: ["imported", "triangleCountOut"],
    additionalProperties: false,
  },
  executionHints: {
    timeoutMs: 30_000,
    idempotent: true,
    sideEffects: ["fs.read"],
    costTier: "medium",
    concurrency: "exclusive",
  },
  stability: "experimental",
  allowInPlan: true,
};

interface ManifoldErrorLike {
  name?: unknown;
  code?: unknown;
}

export const meshManifoldImportTestExecutor = defineExecutor<
  ManifoldImportInput,
  ManifoldImportOutput
>(
  meshManifoldImportTestDescriptor,
  async (input, ctx) => {
    const args = inputObject(MESH_MANIFOLD_IMPORT_TEST_ID, input);
    const modelPath = stringField(MESH_MANIFOLD_IMPORT_TEST_ID, args, "modelPath");

    const wasm = await loadManifoldModule();
    if (!wasm) {
      return unknownUnavailable(modelPath);
    }
    ctx.reportProgress({ percent: 20, message: "manifold-3d 已装载，解析模型" });

    const loaded = await loadModel(ctx, modelPath);
    ctx.reportProgress({ percent: 50, message: "构造 Manifold" });
    if (ctx.signal.aborted) {
      return { status: "unknown", reason: "cancelled", facts: [] };
    }

    // STL/OBJ 天然是重复顶点 soup；manifold-3d 不做隐式焊点，先按缺省 epsilon 焊接再组 Mesh
    const welded = weldVertices(loaded.mesh, DEFAULT_WELD_EPSILON);
    const mesh = toWasmMesh(wasm.Mesh, welded.mesh);
    let manifold: WasmManifold | null = null;
    try {
      manifold = new wasm.Manifold(mesh);
      const triangleCountOut = manifold.numTri();
      const volume = manifold.volume();
      const genus = manifold.genus();
      const facts: FactRecord[] = [
        {
          subject: modelPath,
          key: "manifold_import",
          value: { status: "succeeded", imported: true, triangleCountOut, volume, genus },
          evidence: {
            engine: "manifold-3d",
            weldEpsilon: DEFAULT_WELD_EPSILON,
            capabilityVersion: MESH_MANIFOLD_IMPORT_TEST_VERSION,
          },
        },
      ];
      ctx.reportProgress({ percent: 100, message: "Manifold 构造成功" });
      ctx.emit({
        type: "mesh.detection.concluded",
        payload: {
          capabilityId: MESH_MANIFOLD_IMPORT_TEST_ID,
          version: MESH_MANIFOLD_IMPORT_TEST_VERSION,
          subject: modelPath,
          status: "succeeded",
          summary: `Manifold 导入成功：${triangleCountOut} 个三角形，volume=${volume}`,
        },
      });
      return {
        status: "succeeded",
        output: { imported: true, triangleCountOut, volume, genus },
        facts,
      };
    } catch (error) {
      const isManifoldError = isManifoldErrorShape(error);
      const code = isManifoldError && typeof (error as ManifoldErrorLike).code === "string"
        ? String((error as ManifoldErrorLike).code)
        : "UNKNOWN_EXCEPTION";
      ctx.emit({
        type: "mesh.detection.failed",
        payload: {
          capabilityId: MESH_MANIFOLD_IMPORT_TEST_ID,
          version: MESH_MANIFOLD_IMPORT_TEST_VERSION,
          subject: modelPath,
          code: "MANIFOLD_IMPORT_FAILED",
          errorStatus: code,
          category: isManifoldError ? "permanent" : "resource",
        },
      });
      return {
        status: "failed",
        error: {
          code: "MANIFOLD_IMPORT_FAILED",
          category: isManifoldError ? "permanent" : "resource",
          message: `Manifold 构造失败：${errorDescription(error)}`,
          retryable: !isManifoldError,
          detail: { modelPath, errorStatus: code },
        },
      };
    } finally {
      manifold?.delete();
    }
  },
);

function unknownUnavailable(modelPath: string) {
  const facts: FactRecord[] = [
    {
      subject: modelPath,
      key: "manifold_import",
      value: { status: "unknown", reason: "manifold_3d_unavailable" },
      evidence: { engine: "manifold-3d", capabilityVersion: MESH_MANIFOLD_IMPORT_TEST_VERSION },
    },
  ];
  return { status: "unknown" as const, reason: "manifold_3d_unavailable" as const, facts };
}

/** manifold-3d 的 ManifoldError 形态探测（不静态引用其类型） */
function isManifoldErrorShape(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as ManifoldErrorLike).name === "ManifoldError" &&
    typeof (error as ManifoldErrorLike).code === "string"
  );
}

function errorDescription(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
