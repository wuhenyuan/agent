/**
 * PolicyEngine 实现（规范 §6.8 / D7）。
 * 首条匹配生效 + PolicySet.default 兜底（matchedRule = -1）。
 * 四个强制评估点（G1–G4）共用 evaluate()；规则不含评估点字段（契约如此），按 subject 形态匹配。
 *
 * glob 语义（内核定义）：
 *   "*"   匹配除路径分隔符（/ 或 \）外的任意字符 —— 因此 "mesh.*" 可跨 "." 匹配 "mesh.topology.inspect"
 *   "**"  匹配任意字符（含分隔符），用于 fsScope 目录递归；结尾 "dir/**" 同时匹配 "dir" 本身
 */
import type {
  PolicyConditions,
  PolicyDecision,
  PolicyEngine,
  PolicyEvaluationPoint,
  PolicyRequest,
  PolicyRule,
  PolicySet,
  PolicySubject,
} from "@agent-platform/contracts";

const globCache = new Map<string, RegExp>();

export function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached !== undefined) return cached;
  let source: string;
  // 结尾 "dir/**" 额外允许匹配 "dir" 本身：dir +（分隔符 + 任意内容）可选
  const dirAll = /^(.*[/\\])\*\*$/.exec(pattern);
  if (dirAll !== null) {
    const dir = escapeRegexAll(dirAll[1]!.slice(0, -1));
    source = `^(?:${dir}(?:[/\\\\].*)?)$`;
  } else {
    let body = "";
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern.charAt(i);
      if (c === "*") {
        if (pattern.charAt(i + 1) === "*") {
          body += ".*";
          i += 1;
        } else {
          body += "[^/\\\\]*";
        }
      } else if (c === "/" || c === "\\") {
        // 路径分隔符统一处理：模式里的 / 或 \ 都匹配值里的 / 或 \（Windows/Linux 兼容）
        body += "[/\\\\]";
      } else {
        body += escapeRegexAll(c);
      }
    }
    source = `^${body}$`;
  }
  const regex = new RegExp(source);
  globCache.set(pattern, regex);
  return regex;
}

/** 转义 regex 元字符（整串安全，可处理多字符） */
function escapeRegexAll(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\*]/g, "\\$&");
}

export function globMatches(pattern: string, value: string): boolean {
  return globToRegExp(pattern).test(value);
}

function subjectShape(subject: PolicySubject): { kind: string; pattern: string } {
  if ("capability" in subject) return { kind: "capability", pattern: subject.capability };
  if ("tool" in subject) return { kind: "tool", pattern: subject.tool };
  return { kind: "planAction", pattern: subject.planAction };
}

/** 未声明 points 时的默认适用评估点（fail-closed：capability 规则不含 fs.open） */
function defaultPointsFor(subject: PolicySubject): readonly PolicyEvaluationPoint[] {
  if ("capability" in subject) return ["capability.dispatch"];
  if ("planAction" in subject) return ["plan.step"];
  return ["model.call", "tool.call"];
}

function subjectsMatch(ruleSubject: PolicySubject, requestSubject: PolicySubject): boolean {
  const rule = subjectShape(ruleSubject);
  const request = subjectShape(requestSubject);
  if (rule.kind !== request.kind) return false;
  return globMatches(rule.pattern, request.pattern);
}

function conditionsMatch(
  conditions: PolicyConditions | undefined,
  request: PolicyRequest,
): boolean {
  if (conditions === undefined) return true;
  if (conditions.fsScope !== undefined) {
    if (request.fsPath === undefined || !globMatches(conditions.fsScope, request.fsPath)) {
      return false;
    }
  }
  if (conditions.mode !== undefined && request.mode !== conditions.mode) return false;
  // "预算内才自动放行"：规则声明 withinBudget 时，请求必须携带 budgetWithin=true 才命中
  if (conditions.withinBudget === true && request.budgetWithin !== true) return false;
  return true;
}

function describeRule(rule: PolicyRule): string {
  const shape = subjectShape(rule.subject);
  return `${shape.kind}="${shape.pattern}" -> ${rule.effect}`;
}

export class PolicyEngineImpl implements PolicyEngine {
  constructor(private readonly set: PolicySet) {}

  evaluate(point: PolicyEvaluationPoint, request: PolicyRequest): PolicyDecision {
    const rules = this.set.rules ?? [];
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i] as PolicyRule;
      const points = rule.points ?? defaultPointsFor(rule.subject);
      if (!points.includes(point)) continue;
      if (subjectsMatch(rule.subject, request.subject) && conditionsMatch(rule.conditions, request)) {
        return {
          effect: rule.effect,
          matchedRule: i,
          reason: `${point}: matched rule #${i} (${describeRule(rule)})`,
        };
      }
    }
    return {
      effect: this.set.default,
      matchedRule: -1,
      reason: `${point}: no rule matched; applied default "${this.set.default}"`,
    };
  }
}
