/**
 * Capability Contract —— 一切领域能力的唯一接入契约（规范 §6.1）。
 * 契约层纪律：只允许类型与纯函数，禁止 import 任何运行时依赖（规范 §5.1）。
 */
import type { ArtifactRef } from "./artifact.js";
import type { BudgetHandle } from "./budget.js";
import type { ScopedFileSystem, ScopedStorage } from "./ports.js";
import type { ScopedLogger } from "./observability.js";

export type SideEffectKind = "none" | "fs.read" | "fs.write" | "net" | "process";
export type CostTier = "cheap" | "medium" | "expensive";

export interface CapabilityDescriptor {
  /** 反向域名式 id，如 "mesh.topology.inspect" */
  id: string;
  /** semver；报告必须携带实际执行的版本 */
  version: string;
  /** 仅作分类/检索用途，平台不得据此分支逻辑 */
  domain: string;
  title: string;
  /** 供 LLM 在选择能力时阅读，必须自包含 */
  description: string;
  /** 输入契约（标准 JSON Schema） */
  inputSchema: Record<string, unknown>;
  /** 输出契约（标准 JSON Schema） */
  outputSchema: Record<string, unknown>;
  /** LLM Tool 视图名称；缺省由 id 自动派生 */
  toolName?: string;
  executionHints: {
    /** 默认超时；超时产生 unknown 结果而非 failed */
    timeoutMs: number;
    /** true 时 Workflow 才允许自动重试 */
    idempotent: boolean;
    /** 副作用声明，Policy 依据它做默认拒绝 */
    sideEffects: SideEffectKind[];
    /** 预算量级提示；medium/expensive 禁止 inprocess Binding（D17） */
    costTier: CostTier;
    concurrency: "exclusive" | "parallel";
  };
  stability: "stable" | "experimental" | "deprecated";
  /**
   * 是否允许被 LLM 计划步骤（PlanGate → PlanStep.capabilityId）调用。
   * 缺省 false（fail-closed）：只有显式声明的检测类能力会进入 plan/propose 的能力目录并通过校验链存在性检查；
   * 结论层/控制类能力（风险规则、报告生成）不对 LLM 开放，杜绝 LLM 通过计划步骤写入伪造事实。
   */
  allowInPlan?: boolean;
}

export interface ProgressReport {
  percent?: number;
  message?: string;
}

export interface CapabilityContext {
  runId: string;
  nodeId: string;
  /** 协作式取消 */
  signal: AbortSignal;
  reportProgress(p: ProgressReport): void;
  /** 结构化领域事件（如逐模型检测结论），进事件系统 */
  emit(event: { type: string; payload: unknown }): void;
  /** 运行级存储：大产物一律走 ArtifactRef（D14） */
  storage: ScopedStorage;
  /** 文件访问句柄；仅 Policy 授予的范围可用，每次访问过 Policy（G3） */
  fs?: ScopedFileSystem;
  logger: ScopedLogger;
  /** 查询/扣减剩余预算 */
  budget: BudgetHandle;
}

/** 检测事实：State 的一等公民，不可变；LLM 只能读不能写（§6.6） */
export interface FactRecord {
  /** 事实主题，如模型路径 */
  subject: string;
  /** 机器可读事实键，如 "boundary_edges" */
  key: string;
  value: unknown;
  /** 证据说明：怎么测出来的（方法、阈值、版本） */
  evidence: Record<string, unknown>;
}

export type ErrorCategory = "permanent" | "transient" | "resource" | "policy";

export interface CapabilityError {
  /** 机器可读，如 "MESH_PARSE_FAILED" */
  code: string;
  category: ErrorCategory;
  message: string;
  retryable: boolean;
  detail?: unknown;
}

/**
 * 执行结果——unknown 是一等结果（检测超时/未得出结论是常态而非异常，§6.6）。
 */
export type CapabilityResult<O> =
  | { status: "succeeded"; output: O; facts: FactRecord[] }
  | { status: "unknown"; reason: string; partial?: Partial<O>; facts: FactRecord[] }
  | { status: "failed"; error: CapabilityError };

export interface CapabilityExecutor<I = unknown, O = unknown> {
  describe(): CapabilityDescriptor;
  execute(input: I, ctx: CapabilityContext): Promise<CapabilityResult<O>>;
}

/** 由 capability id 派生默认 Tool 名："mesh.topology.inspect" -> "inspect_mesh_topology" */
export function deriveToolName(capabilityId: string): string {
  return capabilityId.split(".").reverse().join("_");
}

/** 去重键：相同 capability+input 默认不重跑（§6.5 校验链第 4 步） */
export function dedupeKey(capabilityId: string, input: unknown): string {
  return `${capabilityId}#${stableStringify(input)}`;
}

/** 稳定序列化：键排序后 JSON 化，保证同一输入得到同一串 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortValue((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export type { ArtifactRef };
