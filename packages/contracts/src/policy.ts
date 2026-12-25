/**
 * Policy 契约 —— 权限与风险控制（规范 §6.8 / D7）。
 * V1：静态声明式配置（组合根加载），首条匹配生效；副作用操作默认拒绝。
 * 四个强制评估点由内核保证，不可绕过：
 *   G1 capability.dispatch —— 任何 Capability 派发前（Workflow 直调与 Tool 路径同样经过）
 *   G2 tool.call / plan.step —— LLM Tool 调用 / 计划 step 展开前
 *   G3 fs.open —— ScopedFileSystem 每次访问
 *   G4 model.call —— ModelPort 每次调用前（成本预算检查）
 */
import type { PlanStep } from "./workflow.js";

export type PolicyEffect = "allow" | "deny" | "require_approval";

export type PolicySubject =
  | { capability: string }
  | { tool: string }
  | { planAction: string };

export interface PolicyConditions {
  /** glob 路径范围（G3） */
  fsScope?: string;
  mode?: "read" | "write";
  /** 预算内才自动放行 */
  withinBudget?: boolean;
}

export interface PolicyRule {
  subject: PolicySubject;
  effect: PolicyEffect;
  conditions?: PolicyConditions;
  /**
   * 适用评估点（G1–G4）。省略时按 subject 形态 fail-closed 推导：
   *   capability → ["capability.dispatch"]（不含 fs.open，避免 G1 放行规则旁路 G3）
   *   planAction → ["plan.step"]
   *   tool       → ["model.call", "tool.call"]
   * 需要让 capability 规则约束 fs.open 时必须显式声明 points: ["fs.open"]。
   */
  points?: PolicyEvaluationPoint[];
}

export interface PolicySet {
  default: PolicyEffect;
  rules: PolicyRule[];
}

export type PolicyEvaluationPoint =
  | "capability.dispatch"
  | "tool.call"
  | "plan.step"
  | "fs.open"
  | "model.call";

export interface PolicyRequest {
  subject: PolicySubject;
  fsPath?: string;
  mode?: "read" | "write";
  /** G2 校验计划 step 时携带 */
  planStep?: PlanStep;
  /** 当前预算是否充足 */
  budgetWithin?: boolean;
}

export interface PolicyDecision {
  effect: PolicyEffect;
  /** 命中的规则序号；default 命中为 -1 */
  matchedRule: number;
  reason: string;
}

export interface PolicyEngine {
  evaluate(point: PolicyEvaluationPoint, request: PolicyRequest): PolicyDecision;
}

export interface ApprovalRequest {
  runId: string;
  subject: PolicySubject;
  reason: string;
  point: PolicyEvaluationPoint;
}

export type ApprovalHandler = (
  request: ApprovalRequest,
) => Promise<"approve" | "deny">;
