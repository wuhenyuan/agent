/**
 * State 契约 —— Run/Node 状态机与数据分层（规范 §6.6）。
 * 纪律：facts（能力产出）不可变；annotations（LLM 产出）可再生成、可缺失；
 * decisions（Workflow/Policy 决定）不可变。LLM 对 facts 没有写通道。
 */
import type { BudgetSnapshot } from "./budget.js";
import type { CapabilityError } from "./capability.js";

export type RunStatus =
  | "created"
  | "planned"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

/** unknown 为合法终态：检测未得出结论必须如实呈现，不得当作失败或成功 */
export type NodeStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "unknown";

export interface NodeRunState {
  status: NodeStatus;
  /** 执行尝试次数（含重试） */
  attempts: number;
  startedAt?: string;
  endedAt?: string;
  /** status=unknown 时的原因 */
  unknownReason?: string;
  error?: CapabilityError;
  /** 该节点已消耗的补充检测轮数（PlanGate 用） */
  supplementRounds?: number;
}

/** 持久化快照：恢复 = 装载快照 + 续跑未完成节点；outputs 必须 JSON 可序列化 */
export interface RunSnapshot {
  runId: string;
  workflowId: string;
  workflowVersion: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  nodeStates: Record<string, NodeRunState>;
  /** 节点输出（键 = outputAs 节点名）；大产物为 ArtifactRef */
  outputs: Record<string, unknown>;
  /** 本 run 用过的模型 id（观测/审计） */
  usedModels?: string[];
  /** 各预算维度剩余量（resume 恢复后继续扣减，防止恢复绕过预算上限） */
  budgetRemaining?: BudgetSnapshot;
}

export interface RunSummary {
  runId: string;
  workflowId: string;
  workflowVersion: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
}

export interface PersistedFact {
  runId: string;
  nodeId: string;
  capabilityId: string;
  capabilityVersion: string;
  subject: string;
  key: string;
  value: unknown;
  evidence: Record<string, unknown>;
  recordedAt: string;
}

export interface PersistedAnnotation {
  runId: string;
  nodeId: string;
  /** Annotation 键（AgentNode.annotationKey 或缺省节点名） */
  key: string;
  content: unknown;
  modelId?: string;
  createdAt: string;
}

export interface PersistedDecision {
  runId: string;
  nodeId?: string;
  /** 如 "plan.accepted" | "plan.rejected" | "retry.scheduled" | "branch.taken" | "approval.granted" */
  kind: string;
  detail: Record<string, unknown>;
  createdAt: string;
}
