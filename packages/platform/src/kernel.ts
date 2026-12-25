/**
 * createKernel —— 组合根入口（规范 §9）：装配内核全部组件。
 * KernelConfig 只依赖契约类型；具体 Adapter（ModelPort / StoragePort / FilesystemPort / BindingTransport /
 * ObservabilitySink）由组合根注入，内核不 import 任何具体实现。
 */
import type {
  ApprovalHandler,
  BindingTransport,
  CapabilityRegistry,
  EventBus,
  FilesystemPort,
  ModelPort,
  ObservabilitySink,
  PolicySet,
  StoragePort,
  WorkflowDefinition,
} from "@agent-platform/contracts";
import { AgentRuntime } from "./agent-runtime.js";
import { DefaultBudgetHandle } from "./budget.js";
import { InProcessEventBus } from "./events.js";
import { KernelExecutionManager } from "./execution.js";
import { KernelObservability } from "./observability.js";
import { PolicyEngineImpl } from "./policy.js";
import type { RunOutcome } from "./run-outcome.js";
import { WorkflowRuntime } from "./workflow-runtime.js";
import type { RefSourceProvider } from "./workflow-runtime.js";

export interface KernelConfig {
  registry: CapabilityRegistry;
  policy: PolicySet;
  storage: StoragePort;
  /** V1：注入后经 capabilityFsRoots 构造 G3 包装的 ctx.fs；二者都配置才生效 */
  filesystem?: FilesystemPort;
  modelPorts: Record<string, ModelPort>;
  transports?: Partial<Record<"python" | "cli" | "worker", BindingTransport>>;
  sink?: ObservabilitySink;
  approval?: ApprovalHandler;
  clock?: () => string;
  /**
   * 内核扩展（超出规范 KernelConfig 字段，兼容添加）：
   * 进程执行超时宽限期（graceful cancel 信封 → 等待 → force kill），默认 5000ms；测试可调小。
   */
  executionGraceMs?: number;
  /**
   * 内核扩展：能力 ctx.fs 的授权根目录（只读）；需同时提供 filesystem。
   * 缺省 ctx.fs = undefined（V1 契约没有 per-capability fs scope 配置字段，见报告缺口说明）。
   */
  capabilityFsRoots?: readonly string[];
  /**
   * 内核扩展：组合根注入的额外 ref 输出源（WorkflowRuntimeDeps.refSources）。
   * 机制领域无关：内核按 key 匹配 ref 路径并回调 provider(view)，领域投影逻辑留在组合根。
   */
  refSources?: Record<string, RefSourceProvider>;
  /**
   * 内核扩展：模型流式增量回调（透传 AgentRuntime.onModelStreamDelta）。
   * 配置后，实现 stream 的 ModelPort 走 SSE 流式，thinking/text 增量实时回调（仅展示用）。
   */
  onModelStreamDelta?: (delta: { node: string; kind: "thinking" | "text"; text: string }) => void;
  /** 内核诊断追踪回调（组合根按需注入，内核不读环境变量） */
  trace?: (message: string) => void;
}

export type { RunOutcome };

export interface Kernel {
  run(def: WorkflowDefinition, input: Record<string, unknown>): Promise<RunOutcome>;
  /** §12.3 A5：从快照恢复续跑；workflowId/version 不一致抛错 */
  resume(def: WorkflowDefinition, runId: string): Promise<RunOutcome>;
  /** 内核扩展：协作式取消活动 run（AbortSignal → cancel 信封 / ctx.signal） */
  cancel(runId: string): void;
  readonly registry: CapabilityRegistry;
  readonly bus: EventBus;
  readonly storage: StoragePort;
}

export function createKernel(config: KernelConfig): Kernel {
  if (config.registry === undefined) throw new Error("KernelConfig.registry is required");
  if (config.policy === undefined) throw new Error("KernelConfig.policy is required");
  if (config.storage === undefined) throw new Error("KernelConfig.storage is required");

  const clock = config.clock ?? ((): string => new Date().toISOString());
  const engine = new PolicyEngineImpl(config.policy);
  const bus = new InProcessEventBus();
  const observability = new KernelObservability(config.sink, clock);
  const execution = new KernelExecutionManager({
    transports: config.transports ?? {},
    graceMs: config.executionGraceMs ?? 5000,
    clock,
    observability,
    invokeFsRoots: config.capabilityFsRoots,
  });
  const agent = new AgentRuntime({
    modelPorts: config.modelPorts ?? {},
    policy: engine,
    registry: config.registry,
    clock,
    observability,
    onModelStreamDelta: config.onModelStreamDelta,
    trace: config.trace,
    requestApproval: async (request) =>
      config.approval !== undefined ? await config.approval(request) : "deny",
  });
  const workflow = new WorkflowRuntime({
    registry: config.registry,
    policy: engine,
    storage: config.storage,
    bus,
    clock,
    execution,
    agent,
    observability,
    budgetFactory: (budget, restored) => new DefaultBudgetHandle(budget, restored),
    approval: config.approval,
    filesystem: config.filesystem,
    capabilityFsRoots: config.capabilityFsRoots,
    refSources: config.refSources,
  });

  return {
    run: (def, input) => workflow.run(def, input),
    resume: (def, runId) => workflow.resume(def, runId),
    cancel: (runId) => workflow.cancelActive(runId),
    registry: config.registry,
    bus,
    storage: config.storage,
  };
}
