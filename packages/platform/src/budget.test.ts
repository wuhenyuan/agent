import { describe, expect, it } from "vitest";
import { DefaultBudgetHandle } from "./budget.js";

describe("DefaultBudgetHandle", () => {
  it("canAfford 规则：expensive>=3 / medium>=2 / cheap>=1", () => {
    const budget = new DefaultBudgetHandle({ maxCapabilityInvocations: 5 });
    // 剩余 5：全部可负担
    expect(budget.canAfford("cheap")).toBe(true);
    expect(budget.canAfford("medium")).toBe(true);
    expect(budget.canAfford("expensive")).toBe(true);
    // 剩余 3：expensive 刚好可负担
    budget.charge("capability_invocations", 2);
    expect(budget.snapshot().capability_invocations).toBe(3);
    expect(budget.canAfford("expensive")).toBe(true);
    // 剩余 2：expensive 不可，medium 可
    budget.charge("capability_invocations", 1);
    expect(budget.snapshot().capability_invocations).toBe(2);
    expect(budget.canAfford("expensive")).toBe(false);
    expect(budget.canAfford("medium")).toBe(true);
    // 剩余 1：只有 cheap 可
    budget.charge("capability_invocations", 1);
    expect(budget.snapshot().capability_invocations).toBe(1);
    expect(budget.canAfford("medium")).toBe(false);
    expect(budget.canAfford("cheap")).toBe(true);
    // 剩余 0：全不可
    budget.charge("capability_invocations", 1);
    expect(budget.canAfford("cheap")).toBe(false);
  });

  it("charge 裁剪到 0 不抛错", () => {
    const budget = new DefaultBudgetHandle({ maxCapabilityInvocations: 2 });
    budget.charge("capability_invocations", 99);
    expect(budget.snapshot().capability_invocations).toBe(0);
  });

  it("未设上限的维度不出现在 snapshot，charge 为空操作", () => {
    const budget = new DefaultBudgetHandle({ maxCapabilityInvocations: 10 });
    expect(budget.snapshot()).toEqual({ capability_invocations: 10 });
    budget.charge("model_tokens", 500); // 未设上限
    budget.charge("model_calls", 3);
    expect(budget.snapshot()).toEqual({ capability_invocations: 10 });
  });

  it("model_tokens / supplement_rounds 维度记账", () => {
    const budget = new DefaultBudgetHandle({ maxModelTokens: 1000, maxSupplementRounds: 3 });
    budget.charge("model_tokens", 120);
    budget.charge("supplement_rounds", 1);
    expect(budget.snapshot()).toEqual({ model_tokens: 880, supplement_rounds: 2 });
  });

  it("maxModelCalls 维度记账与上限判定", () => {
    const budget = new DefaultBudgetHandle({ maxModelCalls: 2 });
    expect(budget.snapshot().model_calls).toBe(2);
    budget.charge("model_calls", 1);
    expect(budget.snapshot().model_calls).toBe(1);
    budget.charge("model_calls", 5);
    expect(budget.snapshot().model_calls).toBe(0);
  });

  it("resume 恢复：传入上次剩余量后从剩余量续算而非重置满额", () => {
    const budget = new DefaultBudgetHandle(
      { maxModelTokens: 1000, maxCapabilityInvocations: 5 },
      { model_tokens: 100, capability_invocations: 2 },
    );
    expect(budget.snapshot()).toEqual({ model_tokens: 100, capability_invocations: 2 });
    budget.charge("model_tokens", 40);
    expect(budget.snapshot().model_tokens).toBe(60);
  });

  it("无任何上限时 canAfford 恒为 true 且 snapshot 为空", () => {
    const budget = new DefaultBudgetHandle();
    expect(budget.snapshot()).toEqual({});
    expect(budget.canAfford("expensive")).toBe(true);
    budget.charge("capability_invocations", 5);
    expect(budget.canAfford("expensive")).toBe(true);
  });
});
