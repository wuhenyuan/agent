/**
 * @agent-platform/capability-mesh —— Mesh Assessment 领域能力包（规范 §12.1 纵切面）。
 * 只依赖 contracts；领域代码不触碰内核/适配器内部。
 *
 * 导出：
 * - registerMeshCapabilities(registry)：8 个能力按 Binding 规则注册
 *   （cheap → inprocess；medium → worker，module 相对仓库根、exportName 为该文件的导出执行器常量）；
 * - meshAssessmentWorkflow()：规范 §12.2 固定主流程的 WorkflowDefinition（定义是数据）；
 * - 全部纯几何函数与全部 executor。
 */
import type { CapabilityRegistry } from "@agent-platform/contracts";
import type { NodeInputSpec, WorkflowDefinition } from "@agent-platform/contracts";

import { weldVertices } from "./geometry/mesh.js";
import type { Mesh, WeldResult } from "./geometry/mesh.js";
import { isBinaryStl, parseAsciiStl, parseBinaryStl, parseStl } from "./geometry/stl.js";
import type { StlFormat, StlParseResult } from "./geometry/stl.js";
import { parseObj } from "./geometry/obj.js";
import type { ObjParseResult } from "./geometry/obj.js";
import { analyzeTopology } from "./geometry/topology.js";
import type { TopologyStats } from "./geometry/topology.js";
import { findTriangleIntersections, trianglesIntersect } from "./geometry/intersect.js";
import type { IntersectionStats, IntersectOptions, IntersectStopReason } from "./geometry/intersect.js";

import { CapabilityFailure, isCapabilityFailure, toCapabilityError } from "./errors.js";
import type { CapabilityError } from "@agent-platform/contracts";

import { fsScanModelsExecutor } from "./capabilities/fs-scan-models.js";
import { meshParseExecutor } from "./capabilities/parse.js";
import { meshTopologyInspectExecutor } from "./capabilities/topology.js";
import { meshSelfIntersectionCheckExecutor } from "./capabilities/self-intersection.js";
import { meshManifoldImportTestExecutor } from "./capabilities/manifold-import.js";
import { meshBooleanDifferenceTestExecutor } from "./capabilities/boolean-diff.js";
import { meshRiskAssessExecutor } from "./capabilities/risk-rules.js";
import { reportGenerateExecutor } from "./capabilities/report.js";
import {
  THINWALL_INSPECT_ID,
  THINWALL_INSPECT_VERSION,
  thinwallInspectDescriptor,
} from "./capabilities/thinwall.js";
import { fileURLToPath } from "node:url";

import { loadManifoldModule, setManifoldLoaderForTests } from "./capabilities/manifold-loader.js";
import type { ManifoldModule } from "./capabilities/manifold-loader.js";

// ---------- 类型再导出 ----------
export type {
  Mesh,
  WeldResult,
  StlFormat,
  StlParseResult,
  ObjParseResult,
  TopologyStats,
  IntersectionStats,
  IntersectOptions,
  IntersectStopReason,
  CapabilityError,
  ManifoldModule,
};

// ---------- 纯几何函数 ----------
export {
  weldVertices,
  isBinaryStl,
  parseStl,
  parseAsciiStl,
  parseBinaryStl,
  parseObj,
  analyzeTopology,
  findTriangleIntersections,
  trianglesIntersect,
  CapabilityFailure,
  isCapabilityFailure,
  toCapabilityError,
};

// ---------- Executors ----------
export {
  fsScanModelsExecutor,
  meshParseExecutor,
  meshTopologyInspectExecutor,
  meshSelfIntersectionCheckExecutor,
  meshManifoldImportTestExecutor,
  meshBooleanDifferenceTestExecutor,
  meshRiskAssessExecutor,
  reportGenerateExecutor,
  loadManifoldModule,
  setManifoldLoaderForTests,
  THINWALL_INSPECT_ID,
  THINWALL_INSPECT_VERSION,
  thinwallInspectDescriptor,
};

export type { CapabilityRegistry, WorkflowDefinition };

/**
 * 注册全部 Mesh Assessment 能力。
 * Binding 规则（D17：仅 costTier=cheap 允许 inprocess）：
 * - inprocess：fs.scan_models / mesh.risk.assess / report.generate（cheap）
 * - worker：mesh.parse / mesh.topology.inspect / mesh.self_intersection.check /
 *   mesh.manifold.import_test / mesh.boolean.difference_test（medium）
 *   module 相对仓库根（内核 spawn cwd=仓库根），exportName 为对应文件导出的执行器常量。
 * - python：mesh.thinwall.inspect（expensive）——首个 Python Binding（§7），实现体
 *   python/capabilities.py，复用 meshFIxer 的 meshfix.detect；meshfixSrc 经 opts 注入
 *   （组合根 --meshfix-src），缺省时执行器按 unknown("python_deps_missing") 诚实降级。
 */
export function registerMeshCapabilities(
  registry: CapabilityRegistry,
  opts: { meshfixSrc?: string } = {},
): void {
  registry.register({
    descriptor: fsScanModelsExecutor.describe(),
    kind: "inprocess",
    executor: fsScanModelsExecutor,
  });
  registry.register({
    descriptor: meshRiskAssessExecutor.describe(),
    kind: "inprocess",
    executor: meshRiskAssessExecutor,
  });
  registry.register({
    descriptor: reportGenerateExecutor.describe(),
    kind: "inprocess",
    executor: reportGenerateExecutor,
  });

  registry.register({
    descriptor: meshParseExecutor.describe(),
    kind: "worker",
    module: "packages/capability-mesh/src/capabilities/parse.ts",
    exportName: "meshParseExecutor",
  });
  registry.register({
    descriptor: meshTopologyInspectExecutor.describe(),
    kind: "worker",
    module: "packages/capability-mesh/src/capabilities/topology.ts",
    exportName: "meshTopologyInspectExecutor",
  });
  registry.register({
    descriptor: meshSelfIntersectionCheckExecutor.describe(),
    kind: "worker",
    module: "packages/capability-mesh/src/capabilities/self-intersection.ts",
    exportName: "meshSelfIntersectionCheckExecutor",
  });
  registry.register({
    descriptor: meshManifoldImportTestExecutor.describe(),
    kind: "worker",
    module: "packages/capability-mesh/src/capabilities/manifold-import.ts",
    exportName: "meshManifoldImportTestExecutor",
  });
  registry.register({
    descriptor: meshBooleanDifferenceTestExecutor.describe(),
    kind: "worker",
    module: "packages/capability-mesh/src/capabilities/boolean-diff.ts",
    exportName: "meshBooleanDifferenceTestExecutor",
  });

  // index.ts 位于 src/ 下，python/ 在包根 → 相对路径是 ../python
  const executorPath = fileURLToPath(new URL("../python/executor.py", import.meta.url));
  registry.register({
    descriptor: thinwallInspectDescriptor,
    kind: "python",
    command: [
      "python",
      executorPath,
      ...(opts.meshfixSrc !== undefined ? ["--meshfix-src", opts.meshfixSrc] : []),
    ],
    transport: "stdio-jsonrpc",
  });
}

// ---------- Workflow：规范 §12.2 固定主流程 ----------

export const MESH_ASSESSMENT_WORKFLOW_ID = "mesh-assessment";
export const MESH_ASSESSMENT_WORKFLOW_VERSION = "1.0.0";

/**
 * AgentNode 的结构化输出契约（interpret/compose）：解读必须区分证据与推测并暴露信息缺口。
 * propose 不传 structuredOutputSchema（内核内置 DetectionPlan schema）。
 */
export const ASSESSMENT_ANNOTATION_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string" },
    evidence_backed: { type: "array", items: { type: "string" } },
    speculation: { type: "array", items: { type: "string" } },
    open_questions: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "evidence_backed", "speculation", "open_questions"],
  additionalProperties: false,
};

/**
 * 节点引用（ref）清单——供内核实现路径解析对齐：
 * - "nodes.scan.output.models.0.path"：outputs 键 "scan" 下 models 数组第 0 项的 path
 *   （解析规则：nodes.<节点名>.output 后接点路径，数组下标为数字段）。
 * - "facts"：保留 pseudo-outputs 键。假设内核把 run 累积的检测事实投影为
 *   {subject: string, facts: [{key, value}]}（mesh.risk.assess 的完整入参）暴露在 outputs["facts"]。
 *   若内核命名不同，仅需调整该 ref 字符串。
 * - "report_input"：保留 pseudo-outputs 键。假设内核把 report.generate 的完整入参
 *   （detections 来自内核检测台账、riskResults 来自 risk 节点输出等）组装后暴露在 outputs["report_input"]。
 */
export const MESH_ASSESSMENT_NODE_REFS = {
  modelPath: "nodes.scan.output.models.0.path",
  riskInput: "facts",
  reportInput: "report_input",
} as const;

const INTERPRET_INSTRUCTIONS = [
  "你是网格检测结果的解读员。基于本 run 的结构化 facts（boundary_edges、non_manifold_edges、",
  "connected_components、degenerate_triangles、self_intersection、manifold_import、boolean_difference 等）",
  "综合解读检测结论：",
  "1) 只把有事实依据的结论写进 evidence_backed，并注明对应事实键；",
  "2) 推测性判断（如异常组合的可能成因）写进 speculation，不得与事实冲突；",
  "3) 当前检测无法回答的问题写进 open_questions；",
  "4) 不得篡改事实，不得自行认定根因，不得直接给出兼容性结论——该结论必须来自真实检测证据。",
  "若关键检测为 unknown（如自相交超时），必须如实说明结论边界，不得补全成确定性结论。",
].join("\n");

const PROPOSE_INSTRUCTIONS = [
  "你是补充检测规划员。审阅当前 facts 与解读，找出信息缺口并提议补充检测：",
  "1) 只能从已注册 Capability 中选择（见 Registry：mesh.parse / mesh.topology.inspect /",
  "   mesh.self_intersection.check / mesh.manifold.import_test / mesh.boolean.difference_test 等）；",
  "2) 每个 step 给出 capabilityId、符合该能力 inputSchema 的 input 与 purpose；",
  "3) 注意预算与超时：优先必要项，禁止提议重复已成功执行的相同 capabilityId+input；",
  "4) 输出 DetectionPlan 结构（rationale + steps）；没有值得提议的内容时返回空 steps，",
  "   不要为了凑数而提议。",
].join("\n");

const COMPOSE_INSTRUCTIONS = [
  "你是报告分析层撰写员。只撰写分析层内容：问题解释、风险关联、可能影响、尚未确定的结论、",
  "后续检测建议。",
  "不得重复或改写确定性报告层中的事实、计数、风险等级与版本表——确定性层已由 report.generate ",
  "产出并始终完整；本层缺席时报告仍成立。",
  "解读可以说明风险关联，但不得篡改事实或自行认定根因；兼容性结论必须引用真实检测证据。",
].join("\n");

/**
 * 规范 §12.2 固定主流程：
 * scan → parse → topology → selfx → manifold_import → boolean_diff →
 * interpret → gate（propose，maxSupplementRounds=3，defaultBranch/afterSupplement=risk）→
 * risk → report → compose。
 * 节点键顺序即线性执行顺序；gate 负责校验/预算内展开 propose 计划后经 afterSupplement 跳 risk。
 * V1 无循环构造：固定主流程按清单第一个模型执行完整检测链（refs 见 MESH_ASSESSMENT_NODE_REFS）。
 */
export function meshAssessmentWorkflow(): WorkflowDefinition {
  // 能力 inputSchema 要求 {modelPath: string} 对象 → 用 "object" 组合形态取 scan 输出的首个模型路径
  const modelPathInput: NodeInputSpec = {
    type: "object",
    properties: {
      modelPath: { type: "ref", path: MESH_ASSESSMENT_NODE_REFS.modelPath },
    },
  };

  const nodes: WorkflowDefinition["nodes"] = {
    scan: {
      kind: "capability",
      capabilityRef: { id: "fs.scan_models", versionRange: "^1.0.0" },
      input: { type: "literal", value: { root: "models" } },
      outputAs: "scan",
      timeoutMs: 15_000,
    },
    parse: {
      kind: "capability",
      capabilityRef: { id: "mesh.parse", versionRange: "^1.0.0" },
      input: modelPathInput,
      outputAs: "parse",
      timeoutMs: 15_000,
    },
    topology: {
      kind: "capability",
      capabilityRef: { id: "mesh.topology.inspect", versionRange: "^1.0.0" },
      input: modelPathInput,
      outputAs: "topology",
      timeoutMs: 15_000,
    },
    selfx: {
      kind: "capability",
      capabilityRef: { id: "mesh.self_intersection.check", versionRange: "^1.0.0" },
      input: modelPathInput,
      outputAs: "selfx",
      timeoutMs: 30_000,
    },
    manifold_import: {
      kind: "capability",
      capabilityRef: { id: "mesh.manifold.import_test", versionRange: "^1.0.0" },
      input: modelPathInput,
      outputAs: "manifold_import",
      timeoutMs: 30_000,
    },
    boolean_diff: {
      kind: "capability",
      capabilityRef: { id: "mesh.boolean.difference_test", versionRange: "^1.0.0" },
      input: modelPathInput,
      outputAs: "boolean_diff",
      timeoutMs: 30_000,
    },
    thinwall: {
      kind: "capability",
      capabilityRef: { id: "mesh.thinwall.inspect", versionRange: "^1.0.0" },
      input: modelPathInput,
      outputAs: "thinwall",
      // Python Binding（meshFIxer M1）：大模型加载+射线检测+体素仲裁，10 分钟上限
      timeoutMs: 600_000,
    },
    interpret: {
      kind: "agent",
      agentKind: "interpret",
      modelRef: "fake",
      instructions: INTERPRET_INSTRUCTIONS,
      structuredOutputSchema: ASSESSMENT_ANNOTATION_SCHEMA,
      degradation: "skip_with_marker",
      // 思考型模型（推理 token 占用预算与时长）：AgentNode 超时放宽到 120s
      timeoutMs: 180_000,
    },
    gate: {
      kind: "planGate",
      propose: "propose",
      maxSupplementRounds: 3,
      defaultBranch: "risk",
      afterSupplement: "risk",
    },
    // propose 位于 gate→risk 的路由死区：只由 gate 以完整 AgentNode 生命周期执行，
    // 线性流跳过该区间（branch_not_taken），避免"线性执行一次 + gate 再问一次"的重复调用
    propose: {
      kind: "agent",
      agentKind: "propose",
      modelRef: "fake",
      instructions: PROPOSE_INSTRUCTIONS,
      // propose 不传 structuredOutputSchema：内核内置 DetectionPlan schema
      degradation: "default_branch",
      timeoutMs: 180_000, // 同 interpret：思考型模型放宽
    },
    risk: {
      kind: "capability",
      capabilityRef: { id: "mesh.risk.assess", versionRange: "^1.0.0" },
      input: { type: "ref", path: MESH_ASSESSMENT_NODE_REFS.riskInput },
      outputAs: "risk",
      timeoutMs: 10_000,
    },
    report: {
      kind: "capability",
      capabilityRef: { id: "report.generate", versionRange: "^1.0.0" },
      input: { type: "ref", path: MESH_ASSESSMENT_NODE_REFS.reportInput },
      outputAs: "report",
      timeoutMs: 10_000,
    },
    compose: {
      kind: "agent",
      agentKind: "compose",
      modelRef: "fake",
      instructions: COMPOSE_INSTRUCTIONS,
      structuredOutputSchema: ASSESSMENT_ANNOTATION_SCHEMA,
      degradation: "skip_with_marker",
      timeoutMs: 180_000, // 同 interpret：思考型模型放宽
    },
  };

  return {
    id: MESH_ASSESSMENT_WORKFLOW_ID,
    version: MESH_ASSESSMENT_WORKFLOW_VERSION,
    initialNode: "scan",
    nodes,
    errorPolicy: { maxRetries: 1, backoffMs: 250, failFast: false },
    budget: { maxSupplementRounds: 3 },
  };
}
