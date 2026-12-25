/**
 * mesh.boolean.difference_test —— 布尔差测试（规范 §12.1，WASM Binding）。
 * 模型导入 Manifold 后，与一个内置小立方体（模型包围盒最长边 1/8 尺寸、置于包围盒中心）
 * 做 boolean difference，验证布尔运算管线对该模型可用。
 * - 测试完成 → succeeded {success, errorCategory?}（success=false 表示"测试得出布尔管线不可用"，
 *   该结论属于确定性检测结果，不是执行失败）；
 * - 模块缺失 → unknown(reason="manifold_3d_unavailable")；
 * - 根本跑不起来（无 fs / 读文件 / 解析失败）→ failed。
 * 事实：{key:"boolean_difference", value:{status:"succeeded"|"failed", success?, errorCategory?}}。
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

export const MESH_BOOLEAN_DIFFERENCE_TEST_ID = "mesh.boolean.difference_test";
export const MESH_BOOLEAN_DIFFERENCE_TEST_VERSION = "1.0.0";

export interface BooleanDifferenceInput {
  modelPath: string;
}

export interface BooleanDifferenceOutput {
  success: boolean;
  errorCategory?: "permanent" | "resource";
}

export const meshBooleanDifferenceTestDescriptor: CapabilityDescriptor = {
  id: MESH_BOOLEAN_DIFFERENCE_TEST_ID,
  version: MESH_BOOLEAN_DIFFERENCE_TEST_VERSION,
  domain: "mesh",
  title: "Boolean 差测试",
  description:
    "将 .stl/.obj 模型导入 manifold-3d 后，与内置小立方体（模型包围盒最长边 1/8 尺寸，居中）做 " +
    "boolean difference。success=true 表示布尔运算管线可用（差结果非空）；" +
    "success=false + errorCategory 表示该模型的布尔管线不可用及其错误类别。" +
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
      success: { type: "boolean" },
      errorCategory: { enum: ["permanent", "resource"] },
    },
    required: ["success"],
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

export const meshBooleanDifferenceTestExecutor = defineExecutor<
  BooleanDifferenceInput,
  BooleanDifferenceOutput
>(
  meshBooleanDifferenceTestDescriptor,
  async (input, ctx) => {
    const args = inputObject(MESH_BOOLEAN_DIFFERENCE_TEST_ID, input);
    const modelPath = stringField(MESH_BOOLEAN_DIFFERENCE_TEST_ID, args, "modelPath");

    const wasm = await loadManifoldModule();
    if (!wasm) {
      return {
        status: "unknown",
        reason: "manifold_3d_unavailable",
        facts: [
          {
            subject: modelPath,
            key: "boolean_difference",
            value: { status: "unknown", reason: "manifold_3d_unavailable" },
            evidence: { engine: "manifold-3d", capabilityVersion: MESH_BOOLEAN_DIFFERENCE_TEST_VERSION },
          },
        ],
      };
    }

    const loaded = await loadModel(ctx, modelPath);
    if (ctx.signal.aborted) {
      return { status: "unknown", reason: "cancelled", facts: [] };
    }

    // 与 import_test 相同的入口预处理：soup 先焊点再组 Mesh（manifold 不做隐式焊点）
    const welded = weldVertices(loaded.mesh, DEFAULT_WELD_EPSILON);
    const mesh = toWasmMesh(wasm.Mesh, welded.mesh);
    let model: WasmManifold | null = null;
    let cutter: WasmManifold | null = null;
    let difference: WasmManifold | null = null;
    let stage: "import" | "difference" = "import";
    try {
      model = new wasm.Manifold(mesh); // NotManifold 等在此抛出
      stage = "difference";
      const box = model.boundingBox();
      const longest = Math.max(
        Math.abs(box.max[0]! - box.min[0]!),
        Math.abs(box.max[1]! - box.min[1]!),
        Math.abs(box.max[2]! - box.min[2]!),
      );
      const cutterSize = longest / 8;
      if (!Number.isFinite(cutterSize) || cutterSize <= 0) {
        return conclude(ctx, modelPath, false, "permanent", {
          stage: "cutter_construction",
          reason: "degenerate_bounding_box",
        });
      }
      cutter = wasm.Manifold.cube(cutterSize, true).translate([
        (box.min[0]! + box.max[0]!) / 2,
        (box.min[1]! + box.max[1]!) / 2,
        (box.min[2]! + box.max[2]!) / 2,
      ]);
      ctx.reportProgress({ percent: 70, message: "执行 boolean difference" });
      difference = wasm.Manifold.difference(model, cutter);
      const success = !difference.isEmpty();
      return conclude(ctx, modelPath, success, success ? undefined : "permanent", {
        stage: "difference",
        cutterSize,
        resultTriangles: difference.numTri(),
      });
    } catch (error) {
      if (!isManifoldErrorShape(error)) {
        // 资源类/非 Manifold 异常（OOM、WASM abort 等）未得出结论 → unknown（§6.1），不能记为确定失败事实
        const message = error instanceof Error ? error.message : String(error);
        return {
          status: "unknown",
          reason: `boolean_difference_resource_error (${stage}): ${message}`,
          facts: [
            {
              subject: modelPath,
              key: "boolean_difference",
              value: { status: "unknown", reason: "resource_error", stage },
              evidence: {
                engine: "manifold-3d",
                method: "cube-1of8-bbox-difference",
                weldEpsilon: DEFAULT_WELD_EPSILON,
                capabilityVersion: MESH_BOOLEAN_DIFFERENCE_TEST_VERSION,
                error: message,
              },
            },
          ],
        };
      }
      // Manifold 明确拒绝：导入阶段失败已由 manifold_import 计入风险分（stage=import 不重复计分）
      return conclude(ctx, modelPath, false, "permanent", {
        stage: stage === "import" ? "import" : "import_or_difference",
        error: error instanceof Error ? error.message : String(error),
        errorStatus: String((error as { code?: unknown }).code),
      });
    } finally {
      model?.delete();
      cutter?.delete();
      difference?.delete();
    }
  },
);

function conclude(
  ctx: CapabilityContext,
  modelPath: string,
  success: boolean,
  errorCategory: "permanent" | "resource" | undefined,
  detail: Record<string, unknown>,
) {
  const facts: FactRecord[] = [
    {
      subject: modelPath,
      key: "boolean_difference",
      value: success
        ? { status: "succeeded", success: true }
        : {
            status: "failed",
            success: false,
            errorCategory,
            stage: detail["stage"] === "import" ? "import" : "difference",
          },
      evidence: {
        engine: "manifold-3d",
        method: "cube-1of8-bbox-difference",
        weldEpsilon: DEFAULT_WELD_EPSILON,
        capabilityVersion: MESH_BOOLEAN_DIFFERENCE_TEST_VERSION,
        ...detail,
      },
    },
  ];
  if (success) {
    ctx.reportProgress({ percent: 100, message: "boolean difference 成功" });
    ctx.emit({
      type: "mesh.detection.concluded",
      payload: {
        capabilityId: MESH_BOOLEAN_DIFFERENCE_TEST_ID,
        version: MESH_BOOLEAN_DIFFERENCE_TEST_VERSION,
        subject: modelPath,
        status: "succeeded",
        summary: "布尔差测试通过：布尔运算管线可用",
      },
    });
    return { status: "succeeded" as const, output: { success: true }, facts };
  }
  ctx.reportProgress({ percent: 100, message: `boolean difference 不可用（${errorCategory}）` });
  ctx.emit({
    type: "mesh.detection.failed",
    payload: {
      capabilityId: MESH_BOOLEAN_DIFFERENCE_TEST_ID,
      version: MESH_BOOLEAN_DIFFERENCE_TEST_VERSION,
      subject: modelPath,
      code: "BOOLEAN_DIFFERENCE_FAILED",
      category: errorCategory,
      detail,
    },
  });
  return {
    status: "succeeded" as const,
    output: { success: false, ...(errorCategory === undefined ? {} : { errorCategory }) },
    facts,
  };
}

function isManifoldErrorShape(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "ManifoldError" &&
    typeof (error as { code?: unknown }).code === "string"
  );
}
