/**
 * BudgetHandle 实现（契约 budget.ts）。
 *
 * canAfford 保留规则（V1 内核自行定义，注释即文档）：
 *   cheap     剩余调用额度 >= 1 —— 只需自身一次；
 *   medium    剩余调用额度 >= 2 —— 自身一次 + 为流程收尾保留 1 次余量；
 *   expensive 剩余调用额度 >= 3 —— 自身一次 + 为流程收尾保留 2 次余量。
 * 目的：一次大额调用不得把统一调用额度耗尽，否则后续收尾步骤（风险汇总/报告）将无法执行。
 *
 * 其他规则：
 *   - 未配置 maxCapabilityInvocations 时额度无限，canAfford 恒为 true；
 *   - charge 裁剪到 0（不抛错；预算前置检查由 WorkflowRuntime 在 canAfford 处完成）；
 *   - 未设上限的维度 charge 为空操作，且不出现在 snapshot 里（契约约定）；
 *   - model_calls 由 WorkflowBudget.maxModelCalls 配置上限；
 *   - resume 时传入上次快照的 budgetRemaining 续算，而不是从满额重新开始。
 */
import type {
  BudgetHandle,
  BudgetKind,
  BudgetSnapshot,
  WorkflowBudget,
} from "@agent-platform/contracts";

export class DefaultBudgetHandle implements BudgetHandle {
  private readonly remaining = new Map<BudgetKind, number>();

  constructor(budget?: WorkflowBudget, restored?: BudgetSnapshot) {
    if (restored !== undefined) {
      for (const [kind, left] of Object.entries(restored)) {
        if (typeof left === "number") this.remaining.set(kind as BudgetKind, left);
      }
      return;
    }
    if (budget?.maxCapabilityInvocations !== undefined) {
      this.remaining.set("capability_invocations", budget.maxCapabilityInvocations);
    }
    if (budget?.maxModelTokens !== undefined) {
      this.remaining.set("model_tokens", budget.maxModelTokens);
    }
    if (budget?.maxModelCalls !== undefined) {
      this.remaining.set("model_calls", budget.maxModelCalls);
    }
    if (budget?.maxSupplementRounds !== undefined) {
      this.remaining.set("supplement_rounds", budget.maxSupplementRounds);
    }
  }

  snapshot(): BudgetSnapshot {
    const out: BudgetSnapshot = {};
    for (const [kind, left] of this.remaining) {
      out[kind] = left;
    }
    return out;
  }

  charge(kind: BudgetKind, amount: number): void {
    const left = this.remaining.get(kind);
    if (left === undefined) return; // 未设上限的维度不记账
    this.remaining.set(kind, Math.max(0, left - amount));
  }

  canAfford(costTier: "cheap" | "medium" | "expensive"): boolean {
    const left = this.remaining.get("capability_invocations");
    if (left === undefined) return true;
    const floor = costTier === "expensive" ? 3 : costTier === "medium" ? 2 : 1;
    return left >= floor;
  }
}
