/**
 * Execution 契约 —— 统一执行生命周期管理（规范 §7.2 / D15 / D17）。
 * Python / Native / WASM(Worker) 的执行生命周期由内核统一协调；Binding 差异只在传输通道。
 *
 * 依赖方向说明：内核实现 ExecutionManager 的协议与生命周期逻辑；
 * 进程如何 spawn 属于适配器——适配器实现 BindingTransport，经 KernelConfig 注入。
 */
import type { CapabilityDescriptor, CapabilityError, CapabilityResult, ProgressReport } from "./capability.js";
import type { CapabilityBinding } from "./registry.js";

export interface InvocationRequest {
  runId: string;
  nodeId: string;
  descriptor: CapabilityDescriptor;
  input: unknown;
  timeoutMs: number;
  signal: AbortSignal;
}

export type ExecutionEventKind =
  | "started"
  | "progress"
  | "completed"
  | "failed"
  | "timedout"
  | "cancelled";

export interface ExecutionEvent {
  executionId: string;
  kind: ExecutionEventKind;
  at: string;
  progress?: ProgressReport;
  result?: CapabilityResult<unknown>;
  error?: CapabilityError;
}

export interface ExecutionHandle {
  readonly executionId: string;
  /** graceful = 发 cancel 信封等协作退出；force = 直接终止 */
  cancel(mode: "graceful" | "force"): Promise<void>;
  onEvent(listener: (e: ExecutionEvent) => void): void;
}

export interface ExecutionManager {
  /** 按 Binding 派发到对应通道；协议帧、超时、取消、清理统一在此 */
  start(binding: CapabilityBinding, request: InvocationRequest): ExecutionHandle;
  /** run 恢复时清理孤儿执行：残留子进程、临时目录 */
  reconcile(): Promise<void>;
}

/** 进程 IO 句柄：信封协议帧由内核（ExecutionManager）解析，适配器只提供流 */
export interface TransportProcess {
  pid: number;
  write(line: string): Promise<void>;
  endInput(): void;
  /** 原始 stdout 行（一行一个 JSON 信封） */
  onStdoutLine(listener: (line: string) => void): void;
  onStderrLine(listener: (line: string) => void): void;
  onExit(listener: (info: { code: number | null; signal: string | null }) => void): void;
  kill(mode: "graceful" | "force"): Promise<void>;
}

/**
 * 适配器实现的启动器：按 Binding 构造命令行并 spawn。
 * worker 通道的入口脚本由适配器自带（内核不知道入口路径）。
 */
export interface BindingTransport {
  launch(
    binding: CapabilityBinding & { kind: "python" | "cli" | "worker" },
    request: InvocationRequest,
    artifactsDir: string,
  ): Promise<TransportProcess>;
}
