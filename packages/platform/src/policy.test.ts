import { describe, expect, it } from "vitest";
import type { PolicySet } from "@agent-platform/contracts";
import { PolicyEngineImpl, globMatches } from "./policy.js";

describe("glob 语义", () => {
  it('"*" 跨 "." 匹配 capability id（mesh.* 命中 mesh.topology.inspect）', () => {
    expect(globMatches("mesh.*", "mesh.topology.inspect")).toBe(true);
    expect(globMatches("mesh.*", "mesh.parse")).toBe(true);
    expect(globMatches("mesh.*", "fs.scan_models")).toBe(false);
    expect(globMatches("mesh.parse", "mesh.parse")).toBe(true);
    expect(globMatches("mesh.parse", "mesh.parse.extra")).toBe(false);
  });

  it('fsScope："*" 不跨路径分隔符，"**" 跨', () => {
    expect(globMatches("models/*.obj", "models/a.obj")).toBe(true);
    expect(globMatches("models/*.obj", "models/sub/a.obj")).toBe(false);
    expect(globMatches("models/**", "models/a/b/c.obj")).toBe(true);
    expect(globMatches("models/**", "models/a.obj")).toBe(true);
    expect(globMatches("models/**", "models")).toBe(true); // dir/** 也匹配 dir 本身
    expect(globMatches("models/**", "other/a.obj")).toBe(false);
    // Windows 反斜杠路径
    expect(globMatches("models/**", "models\\a\\b.obj")).toBe(true);
    expect(globMatches("models/*", "models\\a.obj")).toBe(true);
  });
});

describe("PolicyEngineImpl", () => {
  it("subject 形态必须一致：capability 规则不匹配 tool 请求", () => {
    const set: PolicySet = { default: "allow", rules: [{ subject: { capability: "mesh.*" }, effect: "deny" }] };
    const engine = new PolicyEngineImpl(set);
    expect(engine.evaluate("capability.dispatch", { subject: { capability: "mesh.parse" } }).effect).toBe("deny");
    expect(engine.evaluate("tool.call", { subject: { tool: "mesh.parse" } }).effect).toBe("allow");
  });

  it("首条匹配生效（deny 在前则 allow 永不命中）", () => {
    const set: PolicySet = {
      default: "allow",
      rules: [
        { subject: { capability: "mesh.*" }, effect: "deny" },
        { subject: { capability: "mesh.parse" }, effect: "allow" },
      ],
    };
    const engine = new PolicyEngineImpl(set);
    const decision = engine.evaluate("capability.dispatch", { subject: { capability: "mesh.parse" } });
    expect(decision.effect).toBe("deny");
    expect(decision.matchedRule).toBe(0);
  });

  it("首条匹配生效（allow 在前则后续 deny 不影响）", () => {
    const set: PolicySet = {
      default: "deny",
      rules: [
        { subject: { capability: "mesh.parse" }, effect: "allow" },
        { subject: { capability: "mesh.*" }, effect: "deny" },
      ],
    };
    const engine = new PolicyEngineImpl(set);
    expect(engine.evaluate("capability.dispatch", { subject: { capability: "mesh.parse" } }).effect).toBe("allow");
    expect(engine.evaluate("capability.dispatch", { subject: { capability: "mesh.topology.inspect" } }).effect).toBe("deny");
  });

  it("default 兜底：matchedRule = -1", () => {
    const engine = new PolicyEngineImpl({ default: "deny", rules: [] });
    const decision = engine.evaluate("plan.step", { subject: { planAction: "anything" } });
    expect(decision.effect).toBe("deny");
    expect(decision.matchedRule).toBe(-1);
    expect(decision.reason).toContain("default");
  });

  it("planAction: '*' 对任意计划步骤生效", () => {
    const set: PolicySet = {
      default: "deny",
      rules: [{ subject: { planAction: "*" }, effect: "require_approval" }],
    };
    const engine = new PolicyEngineImpl(set);
    expect(engine.evaluate("plan.step", { subject: { planAction: "mesh.parse" } }).effect).toBe("require_approval");
    expect(engine.evaluate("plan.step", { subject: { planAction: "other.thing" } }).effect).toBe("require_approval");
  });

  it("withinBudget 条件：budgetWithin=true 才命中", () => {
    const set: PolicySet = {
      default: "require_approval",
      rules: [{ subject: { planAction: "*" }, effect: "allow", conditions: { withinBudget: true } }],
    };
    const engine = new PolicyEngineImpl(set);
    expect(engine.evaluate("plan.step", { subject: { planAction: "a" }, budgetWithin: true }).effect).toBe("allow");
    expect(engine.evaluate("plan.step", { subject: { planAction: "a" }, budgetWithin: false }).effect).toBe("require_approval");
    expect(engine.evaluate("plan.step", { subject: { planAction: "a" } }).effect).toBe("require_approval");
  });

  it("mode + fsScope 条件（G3，规则须显式声明 points:['fs.open']）", () => {
    const set: PolicySet = {
      default: "deny",
      rules: [
        {
          subject: { capability: "fs.scan_models" },
          effect: "allow",
          points: ["fs.open"],
          conditions: { fsScope: "models/**", mode: "read" },
        },
      ],
    };
    const engine = new PolicyEngineImpl(set);
    expect(
      engine.evaluate("fs.open", { subject: { capability: "fs.scan_models" }, fsPath: "models/a.obj", mode: "read" }).effect,
    ).toBe("allow");
    // 路径越界 → 条件不满足 → default
    expect(
      engine.evaluate("fs.open", { subject: { capability: "fs.scan_models" }, fsPath: "etc/passwd", mode: "read" }).effect,
    ).toBe("deny");
    // mode 不满足
    expect(
      engine.evaluate("fs.open", { subject: { capability: "fs.scan_models" }, fsPath: "models/a.obj", mode: "write" }).effect,
    ).toBe("deny");
    // 请求未携带 fsPath → fsScope 条件不命中
    expect(
      engine.evaluate("fs.open", { subject: { capability: "fs.scan_models" } }).effect,
    ).toBe("deny");
  });

  it("G1 无条件 capability 放行规则不旁路 G3（fs.open 未被 points 覆盖 → default）", () => {
    const set: PolicySet = {
      default: "deny",
      rules: [
        { subject: { capability: "mesh.*" }, effect: "allow" },
        {
          subject: { capability: "*" },
          effect: "allow",
          points: ["fs.open"],
          conditions: { fsScope: "models/**", mode: "read" },
        },
      ],
    };
    const engine = new PolicyEngineImpl(set);
    // G1 仍放行
    expect(engine.evaluate("capability.dispatch", { subject: { capability: "mesh.parse" } }).effect).toBe("allow");
    // G3 越界路径不再被第 0 条 G1 规则命中 → 落到带 fsScope 条件的规则 → 条件不满足 → deny
    expect(
      engine.evaluate("fs.open", { subject: { capability: "mesh.parse" }, fsPath: "/etc/passwd", mode: "read" }).effect,
    ).toBe("deny");
    // G3 界内路径命中显式 fs.open 规则
    expect(
      engine.evaluate("fs.open", { subject: { capability: "mesh.parse" }, fsPath: "models/a.obj", mode: "read" }).effect,
    ).toBe("allow");
  });

  it("G1/G2/G4 四个评估点共用 evaluate", () => {
    const set: PolicySet = {
      default: "deny",
      rules: [
        { subject: { capability: "mesh.*" }, effect: "allow" },
        { subject: { tool: "main" }, effect: "allow" },
        { subject: { planAction: "*" }, effect: "allow" },
      ],
    };
    const engine = new PolicyEngineImpl(set);
    expect(engine.evaluate("capability.dispatch", { subject: { capability: "mesh.parse" } }).effect).toBe("allow");
    expect(engine.evaluate("tool.call", { subject: { tool: "main" } }).effect).toBe("allow");
    expect(engine.evaluate("plan.step", { subject: { planAction: "mesh.parse" } }).effect).toBe("allow");
    expect(engine.evaluate("model.call", { subject: { tool: "main" } }).effect).toBe("allow");
    // 未覆盖 subject → default deny
    expect(engine.evaluate("model.call", { subject: { tool: "other" } }).effect).toBe("deny");
  });
});
