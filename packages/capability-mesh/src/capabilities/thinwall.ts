/**
 * mesh.thinwall.inspect —— 薄壁检测（Python Binding，规范 §7 / §12.1 扩展）。
 * 本文件只承载 Descriptor 与 Binding 声明（TS 侧）；实现体在 python/capabilities.py，
 * 经统一 Execution 管理（§7.2）以 stdio 信封协议（§7.1）调用 meshFIxer 的 M1 检测。
 * 首次经 Python Port 复用既有 Python 资产（D:\code\meshFIxer）。
 */
import type { CapabilityDescriptor } from "@agent-platform/contracts";

export const THINWALL_INSPECT_ID = "mesh.thinwall.inspect";
export const THINWALL_INSPECT_VERSION = "1.0.0";

export const thinwallInspectDescriptor: CapabilityDescriptor = {
  id: THINWALL_INSPECT_ID,
  version: THINWALL_INSPECT_VERSION,
  domain: "mesh",
  title: "薄壁检测（meshFIxer M1 法线距离射线）",
  description:
    "对模型做薄壁检测：Embree 面法线射线测法线距离（D1 扫掠）→ 可疑分类（凹锐边/斜切/命中异常）" +
    "→ 局部体素仲裁（仅水密网格）。输出采样面数、低于阈值的面数与比例、最小/中位厚度、" +
    "无命中面数、仲裁面数。阈值默认 0.5mm（3D 打印行业口径）。依赖 Python 环境 " +
    "（numpy/trimesh/embreex + meshfix 源码，经 --meshfix-src 注入），缺失时按 unknown 降级。",
  inputSchema: {
    type: "object",
    properties: {
      modelPath: { type: "string" },
      thresholdMm: { type: "number", minimum: 0.01 },
      sampleStride: { type: "number", minimum: 1 },
    },
    required: ["modelPath"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      totalFaces: { type: "number" },
      sampledFaces: { type: "number" },
      thresholdMm: { type: "number" },
      sampleStride: { type: "number" },
      thinFaces: { type: "number" },
      thinRatio: { type: "number" },
      minThicknessMm: { type: "number" },
      p50ThicknessMm: { type: "number" },
      noHitFaces: { type: "number" },
      arbitratedFaces: { type: "number" },
    },
    additionalProperties: true,
  },
  toolName: "inspect_mesh_thinwall",
  executionHints: {
    // 1.4M 面 ≈ 12s + 大模型 trimesh 加载；体素仲裁可能更长——expensive，禁止 inprocess（D17）
    timeoutMs: 600_000,
    idempotent: true,
    sideEffects: ["fs.read"],
    costTier: "expensive",
    concurrency: "exclusive",
  },
  stability: "experimental",
  allowInPlan: true,
};
