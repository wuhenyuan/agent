/**
 * V1 基线策略（规范 §12.4）：models 目录递归只读、mesh 检测与报告放行、
 * LLM 计划步骤预算内自动放行（超预算条件不满足 → 落 default deny）、其余一律默认拒绝。
 * G4 model.call（内核约定 subject = {tool: modelRef}）：放行组合根实际装配的模型 ref。
 */
import type { PolicySet } from "@agent-platform/contracts";

export function meshAssessmentPolicy(
  modelsDir: string,
  allowedModelRefs: readonly string[] = ["fake"],
): PolicySet {
  return {
    default: "deny",
    rules: [
      // G1 capability 派发（Workflow 直调与 Tool 路径同过此处）
      { subject: { capability: "mesh.*" }, effect: "allow" },
      { subject: { capability: "fs.scan_models" }, effect: "allow" },
      { subject: { capability: "report.generate" }, effect: "allow" },
      // G2 计划步骤（LLM 提议）：预算内才自动放行
      { subject: { planAction: "*" }, effect: "allow", conditions: { withinBudget: true } },
      // G4 model.call：仅放行组合根装配的模型（换模型 = 改这里，权限显式化）
      ...allowedModelRefs.map(
        (ref) => ({ subject: { tool: ref }, effect: "allow" as const }),
      ),
      // G3 fs.open：仅 modelsDir 递归只读（fs.open 的 subject = 调用方 capabilityId）。
      // 显式声明 points: ["fs.open"]——默认推导下 capability 规则只作用于 G1，不会旁路 G3。
      {
        subject: { capability: "*" },
        effect: "allow",
        points: ["fs.open"],
        conditions: { fsScope: `${modelsDir}/**`, mode: "read" },
      },
    ],
  };
}
