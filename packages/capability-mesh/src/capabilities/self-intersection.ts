/**
 * mesh.self_intersection.check —— 自相交检测（规范 §12.1 / §6.6）。
 * 背景（meshFIxer 实测教训）：manifold3d 对自交输入静默输出垃圾 → 必须显式专项检测，
 * 且检测不出结论时 unknown 必须如实上报（unknown 是一等结果）。
 *
 * 完成 → succeeded {status:"exact", intersectionCount, checkedPairs, pairs?}；
 * 时间预算 / 对数预算 / 外部取消 → unknown（reason="timeout"|"budget_exceeded"|"cancelled"，
 * partial 携带 checkedPairs 与已发现的 pairs）。
 * 事实：{key:"self_intersection", value:{status:"exact"|"unknown", count, checkedPairs}}。
 */
import type { CapabilityContext, CapabilityDescriptor, FactRecord } from "@agent-platform/contracts";
import { findTriangleIntersections } from "../geometry/intersect.js";
import type { IntersectionStats } from "../geometry/intersect.js";
import { weldVertices } from "../geometry/mesh.js";
import {
  defineExecutor,
  inputObject,
  loadModel,
  optionalNumberField,
  stringField,
} from "./base.js";

export const MESH_SELF_INTERSECTION_CHECK_ID = "mesh.self_intersection.check";
export const MESH_SELF_INTERSECTION_CHECK_VERSION = "1.0.0";

export const DEFAULT_MAX_PAIRS = 2_000_000;
/** 默认时间预算略小于 descriptor 超时，给外层留取消余量 */
export const DEFAULT_TIME_BUDGET_MS = 25_000;

export interface SelfIntersectionInput {
  modelPath: string;
  maxPairs?: number;
  timeBudgetMs?: number;
}

export interface SelfIntersectionOutput {
  status: "exact";
  intersectionCount: number;
  checkedPairs: number;
  /** 前 64 个相交对（三角形索引），供"缺陷位置"呈现 */
  pairs: Array<[number, number]>;
}

export const meshSelfIntersectionCheckDescriptor: CapabilityDescriptor = {
  id: MESH_SELF_INTERSECTION_CHECK_ID,
  version: MESH_SELF_INTERSECTION_CHECK_VERSION,
  domain: "mesh",
  title: "自相交检测",
  description:
    "对 .stl/.obj 模型做精确三角形-三角形自相交检测（Möller 型判定，先焊点，" +
    "共享焊点的相邻三角形对被排除）。完成输出 {status:'exact', intersectionCount, checkedPairs, pairs}；" +
    "时间预算（timeBudgetMs）或对数预算（maxPairs）耗尽时落 unknown（reason=timeout|budget_exceeded），" +
    "partial 携带 checkedPairs——检测未得出结论必须如实上报，不得当作失败或成功。需要 ctx.fs。",
  inputSchema: {
    type: "object",
    properties: {
      modelPath: { type: "string" },
      maxPairs: { type: "number", minimum: 1 },
      timeBudgetMs: { type: "number", minimum: 1 },
    },
    required: ["modelPath"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      status: { enum: ["exact"] },
      intersectionCount: { type: "number", minimum: 0 },
      checkedPairs: { type: "number", minimum: 0 },
      pairs: {
        type: "array",
        items: {
          type: "array",
          items: { type: "number", minimum: 0 },
        },
      },
    },
    required: ["status", "intersectionCount", "checkedPairs"],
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

export const meshSelfIntersectionCheckExecutor = defineExecutor<
  SelfIntersectionInput,
  SelfIntersectionOutput
>(
  meshSelfIntersectionCheckDescriptor,
  async (input, ctx) => {
    const args = inputObject(MESH_SELF_INTERSECTION_CHECK_ID, input);
    const modelPath = stringField(MESH_SELF_INTERSECTION_CHECK_ID, args, "modelPath");
    const maxPairs = optionalNumberField(
      MESH_SELF_INTERSECTION_CHECK_ID,
      args,
      "maxPairs",
      DEFAULT_MAX_PAIRS,
      1,
    );
    const timeBudgetMs = optionalNumberField(
      MESH_SELF_INTERSECTION_CHECK_ID,
      args,
      "timeBudgetMs",
      DEFAULT_TIME_BUDGET_MS,
      1,
    );

    const loaded = await loadModel(ctx, modelPath);
    ctx.reportProgress({ percent: 20, message: "已解析，焊接顶点后开始逐对相交测试" });
    const welded = weldVertices(loaded.mesh, 1e-6);

    const deadlineMs = Date.now() + timeBudgetMs;
    const stats: IntersectionStats = findTriangleIntersections(welded.mesh, {
      deadlineMs,
      maxPairs,
      signal: ctx.signal,
      checkpointEvery: 256,
    });

    const baseFact = {
      subject: modelPath,
      key: "self_intersection",
      evidence: {
        method: "moller-triangle-triangle",
        weldEpsilon: 1e-6,
        excludedSharedVertexPairs: true,
        maxPairs,
        timeBudgetMs,
        capabilityVersion: MESH_SELF_INTERSECTION_CHECK_VERSION,
      } as Record<string, unknown>,
    };

    if (stats.status === "exact") {
      ctx.reportProgress({ percent: 100, message: `检测完成：${stats.intersectionCount} 处相交` });
      const facts: FactRecord[] = [
        {
          ...baseFact,
          value: {
            status: "exact",
            count: stats.intersectionCount,
            checkedPairs: stats.checkedPairs,
          },
        },
      ];
      ctx.emit({
        type: "mesh.detection.concluded",
        payload: {
          capabilityId: MESH_SELF_INTERSECTION_CHECK_ID,
          version: MESH_SELF_INTERSECTION_CHECK_VERSION,
          subject: modelPath,
          status: "succeeded",
          summary: `精确检测完成：考察 ${stats.checkedPairs} 对，发现 ${stats.intersectionCount} 处自相交`,
        },
      });
      return {
        status: "succeeded",
        output: {
          status: "exact",
          intersectionCount: stats.intersectionCount,
          checkedPairs: stats.checkedPairs,
          pairs: stats.pairs,
        },
        facts,
      };
    }

    // unknown 是一等结果：检测未得出结论必须如实上报（§6.6）
    const reason =
      stats.stopReason === "budget_exceeded"
        ? "budget_exceeded"
        : stats.stopReason === "cancelled"
          ? "cancelled"
          : "timeout";
    ctx.reportProgress({
      percent: 99,
      message: `检测未完成（${reason}）：已考察 ${stats.checkedPairs} 对`,
    });
    const facts: FactRecord[] = [
      {
        ...baseFact,
        value: {
          status: "unknown",
          reason,
          count: stats.intersectionCount,
          checkedPairs: stats.checkedPairs,
        },
      },
    ];
    ctx.emit({
      type: "mesh.detection.unknown",
      payload: {
        capabilityId: MESH_SELF_INTERSECTION_CHECK_ID,
        version: MESH_SELF_INTERSECTION_CHECK_VERSION,
        subject: modelPath,
        reason,
        checkedPairs: stats.checkedPairs,
      },
    });
    return {
      status: "unknown",
      reason,
      partial: {
        checkedPairs: stats.checkedPairs,
        intersectionCount: stats.intersectionCount,
        pairs: stats.pairs,
      },
      facts,
    };
  },
);
