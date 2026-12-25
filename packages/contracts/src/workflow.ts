/**
 * Workflow 契约 —— 定义是数据，由 Workflow Runtime 解释执行（规范 §6.5 / D5）。
 */
import type { CostTier } from "./capability.js";
import type { NodeStatus } from "./state.js";

export type AgentNodeKind = "interpret" | "plan" | "propose" | "compose";

/** LLM 不可用/提议被拒时的降级行为（§8.3 降级矩阵） */
export type DegradationPolicy =
  | "skip_with_marker"
  | "default_branch"
  | "fallback_workflow"
  | "reject_run";

/** 节点输入：静态值、运行时引用（前序节点输出 / facts）、或二者组合成的对象 */
export type NodeInputSpec =
  | { type: "literal"; value: unknown }
  | { type: "ref"; path: string }
  | {
      /** 组合对象：每个字段各自为 literal/ref（解决"ref 结果只是对象的一个字段"的组装需求） */
      type: "object";
      properties: Record<string, NodeInputSpec>;
    };

export interface CapabilityNode {
  kind: "capability";
  capabilityRef: { id: string; versionRange: string };
  input: NodeInputSpec;
  /** 输出挂到 run.outputs 的键；缺省为节点名 */
  outputAs?: string;
  timeoutMs?: number;
}

export interface DecisionCondition {
  /** facts 匹配：subject 缺省 = 任意 */
  factEquals?: { subject?: string; key: string; value: unknown };
  /** 节点终态匹配（如 unknown 分支） */
  nodeStatusEquals?: { node: string; status: NodeStatus };
  /** 前序输出路径匹配（点路径，如 "scan.models.length"） */
  outputEquals?: { node: string; path?: string; value: unknown };
}

/** 确定性分支：基于 facts/状态做规则判断，不经过 LLM */
export interface DecisionNode {
  kind: "decision";
  /** 顺序匹配，命中即跳转 */
  branches: Array<{ when: DecisionCondition; to: string }>;
  /** 无命中时跳转 */
  else: string;
}

export interface AgentNode {
  kind: "agent";
  agentKind: AgentNodeKind;
  /** KernelConfig.modelPorts 的键 */
  modelRef: string;
  /** 任务指令（拼进提示），如"解读以下检测事实，区分证据与推测" */
  instructions: string;
  /** 结构化输出契约（JSON Schema）；plan/propose 必须产出 DetectionPlan */
  structuredOutputSchema?: Record<string, unknown>;
  /** interpret/compose：Annotation 键；缺省为节点名 */
  annotationKey?: string;
  degradation: DegradationPolicy;
  timeoutMs?: number;
}

export interface PlanGateNode {
  kind: "planGate";
  /** 提议来源节点名（通常指向 agentKind="propose" 的 AgentNode） */
  propose: string;
  maxSupplementRounds: number;
  /** 允许重跑已成功执行的相同检测（缺省拒绝，去重） */
  allowRetry?: boolean;
  /** 计划被拒绝（校验失败且修复轮仍失败 / LLM 不可用）时跳转 */
  defaultBranch: string;
  /** 补充步骤执行完后跳转（通常是 risk.assess） */
  afterSupplement: string;
}

export interface ParallelNode {
  kind: "parallel";
  /** 每条 branch 是顺序节点名序列；V1 按顺序执行（Q5），语义保持可并行 */
  branches: string[][];
  join: string;
}

export type WorkflowNode =
  | CapabilityNode
  | DecisionNode
  | AgentNode
  | PlanGateNode
  | ParallelNode;

export interface WorkflowBudget {
  maxSupplementRounds?: number;
  maxCapabilityInvocations?: number;
  maxModelTokens?: number;
  maxModelCalls?: number;
}

export interface WorkflowDefinition {
  id: string;
  version: string;
  initialNode: string;
  nodes: Record<string, WorkflowNode>;
  errorPolicy: { maxRetries: number; backoffMs: number; failFast: boolean };
  budget?: WorkflowBudget;
}

/** LLM 产出的结构化计划（D9）：只能引用已注册 capability，经四步校验链后执行 */
export interface DetectionPlan {
  /** 为什么提这些步骤；仅说明性，平台不据此决策 */
  rationale: string;
  steps: PlanStep[];
}

export interface PlanStep {
  /** 只能引用 Registry 中存在的 capability */
  capabilityId: string;
  /** 必须通过该 capability 的 inputSchema 校验 */
  input: unknown;
  purpose: string;
}
