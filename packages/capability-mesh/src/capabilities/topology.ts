/**
 * mesh.topology.inspect —— 拓扑检测（规范 §12.1）。
 * 解析 → 焊点（weldEpsilon，缺省 1e-6）→ 焊点后逐边统计。
 * 输出 {boundaryEdges, nonManifoldEdges, connectedComponents, degenerateTriangles}。
 * 事实同名 snake_case 键；evidence {method:"edge-adjacency", weldEpsilon, capabilityVersion}。
 */
import type { CapabilityContext, CapabilityDescriptor, FactRecord } from "@agent-platform/contracts";
import {
  defineExecutor,
  inputObject,
  loadModel,
  optionalNumberField,
  stringField,
} from "./base.js";
import { analyzeTopology } from "../geometry/topology.js";
import type { TopologyStats } from "../geometry/topology.js";
import { weldVertices } from "../geometry/mesh.js";

export const MESH_TOPOLOGY_INSPECT_ID = "mesh.topology.inspect";
export const MESH_TOPOLOGY_INSPECT_VERSION = "1.0.0";

export const DEFAULT_WELD_EPSILON = 1e-6;

export interface TopologyInspectInput {
  modelPath: string;
  weldEpsilon?: number;
}

export interface TopologyInspectOutput extends TopologyStats {}

export const meshTopologyInspectDescriptor: CapabilityDescriptor = {
  id: MESH_TOPOLOGY_INSPECT_ID,
  version: MESH_TOPOLOGY_INSPECT_VERSION,
  domain: "mesh",
  title: "拓扑检测",
  description:
    "解析 .stl/.obj 模型，按 weldEpsilon（缺省 1e-6）焊点后做逐边拓扑统计：" +
    "boundaryEdges（边界边）、nonManifoldEdges（非流形边）、connectedComponents（连通分量）、" +
    "degenerateTriangles（零面积退化三角形）。方法为 edge-adjacency，确定性可复现。需要 ctx.fs。",
  inputSchema: {
    type: "object",
    properties: {
      modelPath: { type: "string" },
      weldEpsilon: { type: "number", minimum: 0 },
    },
    required: ["modelPath"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      boundaryEdges: { type: "number", minimum: 0 },
      nonManifoldEdges: { type: "number", minimum: 0 },
      connectedComponents: { type: "number", minimum: 0 },
      degenerateTriangles: { type: "number", minimum: 0 },
    },
    required: ["boundaryEdges", "nonManifoldEdges", "connectedComponents", "degenerateTriangles"],
    additionalProperties: false,
  },
  executionHints: {
    timeoutMs: 15_000,
    idempotent: true,
    sideEffects: ["fs.read"],
    costTier: "medium",
    concurrency: "exclusive",
  },
  stability: "experimental",
  allowInPlan: true,
};

export const meshTopologyInspectExecutor = defineExecutor<TopologyInspectInput, TopologyInspectOutput>(
  meshTopologyInspectDescriptor,
  async (input, ctx) => {
    const args = inputObject(MESH_TOPOLOGY_INSPECT_ID, input);
    const modelPath = stringField(MESH_TOPOLOGY_INSPECT_ID, args, "modelPath");
    const weldEpsilon = optionalNumberField(
      MESH_TOPOLOGY_INSPECT_ID,
      args,
      "weldEpsilon",
      DEFAULT_WELD_EPSILON,
      0,
    );

    const loaded = await loadModel(ctx, modelPath);
    ctx.reportProgress({ percent: 40, message: "已解析，开始焊点与拓扑统计" });
    const welded = weldVertices(loaded.mesh, weldEpsilon);
    const stats = analyzeTopology(welded.mesh);

    const evidence = {
      method: "edge-adjacency",
      weldEpsilon,
      capabilityVersion: MESH_TOPOLOGY_INSPECT_VERSION,
    };
    const facts: FactRecord[] = [
      { subject: modelPath, key: "boundary_edges", value: stats.boundaryEdges, evidence },
      { subject: modelPath, key: "non_manifold_edges", value: stats.nonManifoldEdges, evidence },
      { subject: modelPath, key: "connected_components", value: stats.connectedComponents, evidence },
      { subject: modelPath, key: "degenerate_triangles", value: stats.degenerateTriangles, evidence },
    ];
    ctx.emit({
      type: "mesh.detection.concluded",
      payload: {
        capabilityId: MESH_TOPOLOGY_INSPECT_ID,
        version: MESH_TOPOLOGY_INSPECT_VERSION,
        subject: modelPath,
        status: "succeeded",
        summary:
          `边界边 ${stats.boundaryEdges}，非流形边 ${stats.nonManifoldEdges}，` +
          `连通分量 ${stats.connectedComponents}，退化三角形 ${stats.degenerateTriangles}`,
      },
    });

    return { status: "succeeded", output: stats, facts };
  },
);
