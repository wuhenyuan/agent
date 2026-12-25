/**
 * Mesh Assessment 领域投影——装配在组合根（规范：内核不感知领域）。
 * 经 kernel refSources 扩展点提供 mesh workflow 约定的两个伪输出键：
 * - "facts"        → mesh.risk.assess 入参 {subject, facts:[{key,value}]}
 * - "report_input" → report.generate 入参（确定性台账，由 nodeStates/outputs 组装）
 */
import type {
  CapabilityNode,
  CapabilityRegistry,
  WorkflowDefinition,
} from "@agent-platform/contracts";
import type { RefSourceProvider } from "@agent-platform/platform";

/** 固定检测链节点名 → capabilityId（mesh workflow 约定，见 capability-mesh 的 meshAssessmentWorkflow） */
const CAPABILITY_BY_NODE: Record<string, string> = {
  parse: "mesh.parse",
  topology: "mesh.topology.inspect",
  selfx: "mesh.self_intersection.check",
  manifold_import: "mesh.manifold.import_test",
  boolean_diff: "mesh.boolean.difference_test",
  thinwall: "mesh.thinwall.inspect",
};

/** workflow 是数据：组合根按用户参数覆写 scan 根目录（覆盖 mesh 包内的 "models" 字面量） */
export function applyScanRoot(def: WorkflowDefinition, modelsDir: string): void {
  const scan = def.nodes["scan"] as CapabilityNode | undefined;
  if (scan === undefined || scan.kind !== "capability") {
    throw new Error("meshAssessmentWorkflow 缺少 scan 能力节点");
  }
  scan.input = { type: "literal", value: { root: modelsDir } };
}

/** workflow 是数据：覆写全部 AgentNode 的 modelRef（D8 可替换性——fake ↔ anthropic 切换点） */
export function applyModelRef(def: WorkflowDefinition, modelRef: string): void {
  for (const node of Object.values(def.nodes)) {
    if (node.kind === "agent") node.modelRef = modelRef;
  }
}

/** workflow 是数据：按节点档位覆写 modelRef——推理型节点（interpret/propose/plan）→ deep 档（思考模型），
 *  生成型节点（compose）→ quick 档。quick 档必须选非思考模型（网关实测 glm-5.2 think=0，~1.8s），
 *  从根上消除生成型节点的思考失控风险（2026-12-23 网关探测：thinking 预算参数不被网关执行）。 */
export function applyModelTiers(
  def: WorkflowDefinition,
  tiers: { deep: string; quick: string },
): void {
  for (const node of Object.values(def.nodes)) {
    if (node.kind !== "agent") continue;
    const reasoning =
      node.agentKind === "interpret" || node.agentKind === "propose" || node.agentKind === "plan";
    node.modelRef = reasoning ? tiers.deep : tiers.quick;
  }
}

function summarize(
  node: string,
  status: string,
  output: Record<string, unknown> | undefined,
  unknownReason?: string,
): string {
  if (status !== "succeeded" || output === undefined) {
    return `状态=${status}${unknownReason !== undefined ? `（${unknownReason}）` : ""}`;
  }
  switch (node) {
    case "parse":
      return `format=${String(output["format"])}, triangleCount=${String(output["triangleCount"])}`;
    case "topology":
      return `boundaryEdges=${String(output["boundaryEdges"])}, nonManifoldEdges=${String(output["nonManifoldEdges"])}, connectedComponents=${String(output["connectedComponents"])}`;
    case "selfx":
      return `status=${String(output["status"])}, intersectionCount=${String(output["intersectionCount"])}`;
    case "manifold_import":
      return `imported=${String(output["imported"])}`;
    case "boolean_diff":
      return `success=${String(output["success"])}`;
    case "thinwall":
      return `thinFaces=${String(output["thinFaces"])}/${String(output["sampledFaces"])} sampled @ ${String(output["thresholdMm"])}mm (min=${String(output["minThicknessMm"])}mm)`;
    default:
      return JSON.stringify(output).slice(0, 120);
  }
}

export function meshRefSources(registry: CapabilityRegistry): Record<string, RefSourceProvider> {
  const versionOf = (capabilityId: string): string =>
    registry.get(capabilityId)?.descriptor.version ?? "unknown";

  return {
    facts: (view) => {
      const subject =
        view.facts.find((f) => f.key === "mesh.triangle_count")?.subject ?? view.runId;
      return {
        subject,
        facts: view.facts.map((f) => ({ key: f.key, value: f.value })),
      };
    },
    report_input: (view) => {
      const scan = view.outputs["scan"] as { models?: Array<{ path: string }> } | undefined;
      const allModels = (scan?.models ?? []).map((m) => m.path);
      // V1 单模型：只评估扫描清单首个模型；报告 models 只列实际评估对象，未覆盖清单单独披露
      const models = allModels.slice(0, 1);
      const unevaluatedModels = allModels.slice(1);
      const subject = models[0] ?? view.runId;
      const detectionNode = (node: string, capabilityId: string, version: string) => {
        const st = view.nodeStates[node];
        if (st === undefined) return [];
        const reportStatus =
          st.status === "succeeded" || st.status === "unknown" || st.status === "failed"
            ? st.status
            : "skipped";
        return [
          {
            capabilityId,
            version,
            subject,
            status: reportStatus,
            summary: summarize(node, st.status, view.outputs[node] as Record<string, unknown> | undefined, st.unknownReason),
          },
        ];
      };
      // 固定检测链节点
      const fixed = Object.entries(CAPABILITY_BY_NODE).flatMap(([node, capabilityId]) =>
        detectionNode(node, capabilityId, versionOf(capabilityId)),
      );
      // PlanGate 补充检测合成节点（<gate>.supplement.<i>）：动态纳入确定性报告台账；
      // capabilityId/version 取自该节点落库的事实（节点名本身不含能力 id）。
      const supplementNodes = Object.keys(view.nodeStates)
        .filter((node) => /\.supplement\.\d+$/.test(node))
        .sort((a, b) => {
          const na = Number(/(\d+)$/.exec(a)?.[1] ?? 0);
          const nb = Number(/(\d+)$/.exec(b)?.[1] ?? 0);
          return a.split(".supplement.")[0]!.localeCompare(b.split(".supplement.")[0]!) || na - nb;
        });
      const supplements = supplementNodes.flatMap((node) => {
        const fact = [...view.facts].reverse().find((f) => f.nodeId === node);
        const capabilityId = fact?.capabilityId ?? "unknown";
        const version = fact?.capabilityVersion ?? "unknown";
        return detectionNode(node, capabilityId, version);
      });
      const detections = [...fixed, ...supplements];
      const risk = view.outputs["risk"] as
        | { level?: string; reasons?: unknown[] }
        | undefined;
      return {
        runLabel: `mesh-assessment ${view.runId}`,
        models,
        ...(unevaluatedModels.length > 0 ? { unevaluatedModels } : {}),
        detections,
        riskResults:
          risk?.level !== undefined
            ? [{ subject, level: risk.level, reasons: risk.reasons ?? [] }]
            : [],
        generatedAt: new Date().toISOString(),
      };
    },
  };
}
