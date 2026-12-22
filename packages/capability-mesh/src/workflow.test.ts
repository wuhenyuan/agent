import { describe, expect, it } from "vitest";
import {
  ASSESSMENT_ANNOTATION_SCHEMA,
  MESH_ASSESSMENT_NODE_REFS,
  fsScanModelsExecutor,
  meshAssessmentWorkflow,
  meshBooleanDifferenceTestExecutor,
  meshManifoldImportTestExecutor,
  meshParseExecutor,
  meshRiskAssessExecutor,
  meshSelfIntersectionCheckExecutor,
  meshTopologyInspectExecutor,
  registerMeshCapabilities,
  reportGenerateExecutor,
} from "./index.js";
import type { AgentNode, CapabilityBinding, CapabilityNode, CapabilityRegistry, WorkflowNode } from "@agent-platform/contracts";

class RecordingRegistry implements CapabilityRegistry {
  readonly bindings = new Map<string, CapabilityBinding>();

  register(binding: CapabilityBinding): void {
    this.bindings.set(binding.descriptor.id, binding);
  }

  get(id: string): CapabilityBinding | undefined {
    return this.bindings.get(id);
  }

  list(): CapabilityBinding["descriptor"][] {
    return [...this.bindings.values()].map((binding) => binding.descriptor);
  }
}

describe("registerMeshCapabilities", () => {
  const registry = new RecordingRegistry();
  registerMeshCapabilities(registry);

  it("注册全部 9 个能力", () => {
    expect(registry.bindings.size).toBe(9);
    expect([...registry.bindings.keys()].sort()).toEqual([
      "fs.scan_models",
      "mesh.boolean.difference_test",
      "mesh.manifold.import_test",
      "mesh.parse",
      "mesh.risk.assess",
      "mesh.self_intersection.check",
      "mesh.thinwall.inspect",
      "mesh.topology.inspect",
      "report.generate",
    ]);
  });

  it("thinwall 走 python Binding（expensive 禁止 inprocess，D17）", () => {
    const binding = registry.bindings.get("mesh.thinwall.inspect")!;
    expect(binding.kind).toBe("python");
    if (binding.kind !== "python") return;
    expect(binding.transport).toBe("stdio-jsonrpc");
    expect(binding.descriptor.executionHints.costTier).toBe("expensive");
    expect(binding.descriptor.executionHints.timeoutMs).toBe(600_000);
  });

  it("cheap 三能力走 inprocess（executor 直挂）", () => {
    for (const id of ["fs.scan_models", "mesh.risk.assess", "report.generate"]) {
      const binding = registry.bindings.get(id)!;
      expect(binding.kind).toBe("inprocess");
      if (binding.kind !== "inprocess") return;
      expect(typeof binding.executor.execute).toBe("function");
      expect(binding.descriptor.executionHints.costTier).toBe("cheap");
    }
  });

  it("medium 五能力走 worker：module 相对仓库根 + exportName 与实际导出一致", async () => {
    const workerIds = [
      "mesh.parse",
      "mesh.topology.inspect",
      "mesh.self_intersection.check",
      "mesh.manifold.import_test",
      "mesh.boolean.difference_test",
    ];
    for (const id of workerIds) {
      const binding = registry.bindings.get(id)!;
      expect(binding.kind).toBe("worker");
      if (binding.kind !== "worker") return;
      expect(binding.module).toMatch(/^packages\/capability-mesh\/src\/capabilities\//);
      expect(binding.descriptor.executionHints.costTier).toBe("medium");
      // 通用 worker 入口将按该 exportName 动态 import 并执行：导出必须真实存在
      const moduleUrl = new URL(`../${binding.module.replace(/^packages\/capability-mesh\//, "")}`, import.meta.url);
      const exported = (await import(moduleUrl.href)) as Record<string, unknown>;
      const executor = exported[binding.exportName];
      expect(executor, `${binding.module} 必须导出 ${binding.exportName}`).toBeDefined();
      expect(typeof (executor as { describe?: () => unknown }).describe).toBe("function");
    }
  });

  it("worker module 路径清单（供内核 spawn cwd=仓库根 对齐）", () => {
    const modules = [...registry.bindings.values()]
      .filter((binding) => binding.kind === "worker")
      .map((binding) => (binding as { module: string }).module);
    expect(modules).toEqual([
      "packages/capability-mesh/src/capabilities/parse.ts",
      "packages/capability-mesh/src/capabilities/topology.ts",
      "packages/capability-mesh/src/capabilities/self-intersection.ts",
      "packages/capability-mesh/src/capabilities/manifold-import.ts",
      "packages/capability-mesh/src/capabilities/boolean-diff.ts",
    ]);
  });

  it("executor 引用与导出实例同一（inprocess 直测同源）", () => {
    const binding = registry.bindings.get("fs.scan_models")!;
    if (binding.kind !== "inprocess") throw new Error("bad binding");
    expect(binding.executor).toBe(fsScanModelsExecutor);
    const risk = registry.bindings.get("mesh.risk.assess")!;
    if (risk.kind !== "inprocess") throw new Error("bad binding");
    expect(risk.executor).toBe(meshRiskAssessExecutor);
    const report = registry.bindings.get("report.generate")!;
    if (report.kind !== "inprocess") throw new Error("bad binding");
    expect(report.executor).toBe(reportGenerateExecutor);
  });

  it("worker 能力执行器常量全部导出且描述一致", () => {
    expect(meshParseExecutor.describe().id).toBe("mesh.parse");
    expect(meshTopologyInspectExecutor.describe().id).toBe("mesh.topology.inspect");
    expect(meshSelfIntersectionCheckExecutor.describe().id).toBe("mesh.self_intersection.check");
    expect(meshManifoldImportTestExecutor.describe().id).toBe("mesh.manifold.import_test");
    expect(meshBooleanDifferenceTestExecutor.describe().id).toBe("mesh.boolean.difference_test");
  });
});

describe("meshAssessmentWorkflow（§12.2 固定主流程）", () => {
  const workflow = meshAssessmentWorkflow();

  it("元数据与初始节点", () => {
    expect(workflow.id).toBe("mesh-assessment");
    expect(workflow.version).toBe("1.0.0");
    expect(workflow.initialNode).toBe("scan");
    expect(workflow.budget?.maxSupplementRounds).toBe(3);
  });

  it("节点清单与种类", () => {
    // propose 位于 gate→risk 路由死区：只由 gate 执行，线性流跳过（避免重复调模型）
    expect(Object.keys(workflow.nodes)).toEqual([
      "scan",
      "parse",
      "topology",
      "selfx",
      "manifold_import",
      "boolean_diff",
      "thinwall",
      "interpret",
      "gate",
      "propose",
      "risk",
      "report",
      "compose",
    ]);
    expect(workflow.nodes.scan?.kind).toBe("capability");
    expect(workflow.nodes.interpret).toMatchObject({ kind: "agent", agentKind: "interpret", modelRef: "fake", degradation: "skip_with_marker" });
    expect(workflow.nodes.compose).toMatchObject({ kind: "agent", agentKind: "compose", modelRef: "fake", degradation: "skip_with_marker" });
  });

  it("capability 节点的 capabilityRef / outputAs / 超时", () => {
    const nodes = workflow.nodes;
    expect(nodes.scan).toMatchObject({
      kind: "capability",
      capabilityRef: { id: "fs.scan_models", versionRange: "^1.0.0" },
      outputAs: "scan",
    });
    expect(nodes.parse).toMatchObject({ capabilityRef: { id: "mesh.parse" }, outputAs: "parse" });
    expect(nodes.topology).toMatchObject({ capabilityRef: { id: "mesh.topology.inspect" }, outputAs: "topology" });
    expect(nodes.selfx).toMatchObject({ capabilityRef: { id: "mesh.self_intersection.check" }, outputAs: "selfx" });
    expect(nodes.manifold_import).toMatchObject({ capabilityRef: { id: "mesh.manifold.import_test" }, outputAs: "manifold_import" });
    expect(nodes.boolean_diff).toMatchObject({ capabilityRef: { id: "mesh.boolean.difference_test" }, outputAs: "boolean_diff" });
    expect(nodes.risk).toMatchObject({ capabilityRef: { id: "mesh.risk.assess" }, outputAs: "risk" });
    expect(nodes.report).toMatchObject({ capabilityRef: { id: "report.generate" }, outputAs: "report" });
    for (const name of ["selfx", "manifold_import", "boolean_diff"] as const) {
      expect(capabilityNode(nodes, name).timeoutMs).toBe(30_000);
    }
  });

  it("scan 输入为 literal；检测链以 object 组合形态引用第一个模型路径", () => {
    expect(capabilityNode(workflow.nodes, "scan").input).toEqual({ type: "literal", value: { root: "models" } });
    const modelPathInput = {
      type: "object",
      properties: { modelPath: { type: "ref", path: MESH_ASSESSMENT_NODE_REFS.modelPath } },
    };
    for (const name of ["parse", "topology", "selfx", "manifold_import", "boolean_diff", "thinwall"] as const) {
      expect(capabilityNode(workflow.nodes, name).input).toEqual(modelPathInput);
    }
    expect(MESH_ASSESSMENT_NODE_REFS.modelPath).toBe("nodes.scan.output.models.0.path");
  });

  it("planGate：propose 指向 propose 节点，3 轮补充，default/afterSupplement 均为 risk", () => {
    expect(workflow.nodes.gate).toEqual({
      kind: "planGate",
      propose: "propose",
      maxSupplementRounds: 3,
      defaultBranch: "risk",
      afterSupplement: "risk",
    });
    const propose = agentNode(workflow.nodes, "propose");
    expect(propose).toMatchObject({ kind: "agent", agentKind: "propose", modelRef: "fake", degradation: "default_branch" });
    // propose 不带 structuredOutputSchema（内核内置 DetectionPlan schema）
    expect(propose.structuredOutputSchema).toBeUndefined();
    expect(propose.instructions).toContain("已注册");
  });

  it("interpret/compose 携带结构化输出 schema；propose 不带", () => {
    expect(agentNode(workflow.nodes, "interpret").structuredOutputSchema).toBe(ASSESSMENT_ANNOTATION_SCHEMA);
    expect(agentNode(workflow.nodes, "compose").structuredOutputSchema).toBe(ASSESSMENT_ANNOTATION_SCHEMA);
    expect(ASSESSMENT_ANNOTATION_SCHEMA).toMatchObject({
      type: "object",
      required: ["summary", "evidence_backed", "speculation", "open_questions"],
    });
  });

  it("interpret 指令区分证据与推测并要求暴露信息缺口；compose 只写分析层", () => {
    const interpret = workflow.nodes.interpret;
    const compose = workflow.nodes.compose;
    if (interpret?.kind !== "agent" || compose?.kind !== "agent") throw new Error("bad nodes");
    expect(interpret.instructions).toContain("evidence_backed");
    expect(interpret.instructions).toContain("speculation");
    expect(interpret.instructions).toContain("open_questions");
    expect(interpret.instructions).toContain("不得篡改事实");
    expect(compose.instructions).toContain("不得重复或改写确定性报告层");
    expect(compose.instructions).toContain("分析层");
  });

  it("risk/report 节点使用保留 pseudo-output ref（内核组装，见 MESH_ASSESSMENT_NODE_REFS 注释）", () => {
    expect(capabilityNode(workflow.nodes, "risk").input).toEqual({ type: "ref", path: "facts" });
    expect(capabilityNode(workflow.nodes, "report").input).toEqual({ type: "ref", path: "report_input" });
  });

  it("errorPolicy 存在且不 failFast", () => {
    expect(workflow.errorPolicy).toEqual({ maxRetries: 1, backoffMs: 250, failFast: false });
  });
});

function capabilityNode(nodes: Record<string, WorkflowNode>, name: string): CapabilityNode {
  const node = nodes[name];
  if (node === undefined || node.kind !== "capability") throw new Error(`节点 ${name} 不是 capability 节点`);
  return node;
}

function agentNode(nodes: Record<string, WorkflowNode>, name: string): AgentNode {
  const node = nodes[name];
  if (node === undefined || node.kind !== "agent") throw new Error(`节点 ${name} 不是 agent 节点`);
  return node;
}
