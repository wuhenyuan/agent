/**
 * 预算契约 —— 统一预算维度（规范 §6.1 ctx.budget / §6.5 预算约束）。
 */

export type BudgetKind =
  | "capability_invocations"
  | "model_calls"
  | "model_tokens"
  | "supplement_rounds";

/** 各维度剩余量；未设上限的维度不出现在快照里 */
export type BudgetSnapshot = Partial<Record<BudgetKind, number>>;

export interface BudgetHandle {
  snapshot(): BudgetSnapshot;
  charge(kind: BudgetKind, amount: number): void;
  /** 剩余额度是否足以执行一次对应量级的能力调用 */
  canAfford(costTier: "cheap" | "medium" | "expensive"): boolean;
}
