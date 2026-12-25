/**
 * 统一 Execution 管理器（规范 §7.2 / D15 / D17）。
 * 信封协议帧（§7.1 IpcEnvelope）在内核实现：握手（hello/版本校验）→ invoke → progress/result 逐行解析；
 * 进程如何 spawn 属于适配器——BindingTransport 经 KernelConfig 注入，只提供流与 kill。
 *
 * 统一生命周期保证：
 *   - 超时 → 发 cancel 信封（graceful）→ 宽限（默认 5s，KernelConfig.executionGraceMs 可调）→ kill(force)
 *     → 结果落 unknown(reason="timeout")；
 *   - request.signal abort → cancel 信封 → 同上，结果落 unknown(reason="cancelled")；
 *   - 进程非正常退出且无 result → failed(category="resource")；
 *   - 握手协议主版本不一致 → failed(code=PROTOCOL_VERSION_MISMATCH, category="permanent")；
 *   - inprocess 直调：仅 costTier="cheap" 允许（D17 机械规则），其余 failed(INPROCESS_TIER_VIOLATION, permanent)。
 */
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IPC_PROTOCOL_VERSION,
  PROTOCOL_VERSION_MISMATCH,
} from "@agent-platform/contracts";
import type {
  BindingTransport,
  BudgetHandle,
  CapabilityBinding,
  CapabilityContext,
  CapabilityError,
  CapabilityResult,
  ExecutionEvent,
  ExecutionHandle,
  ExecutionManager,
  InvocationRequest,
  IpcEnvelope,
  IpcProgress,
  IpcResult,
  ScopedFileSystem,
  ScopedLogger,
  ScopedStorage,
  TransportProcess,
} from "@agent-platform/contracts";
import type { KernelObservability } from "./observability.js";
import { InMemoryScopedStorage } from "./scoped-storage.js";
import { nowIso } from "./util.js";

/** 每次 start 调用携带的运行级依赖（契约 ExecutionManager.start 只有两个参数，本参数为内核兼容扩展） */
export interface ExecutionExtras {
  budget?: BudgetHandle;
  getScopedStorage(runId: string): ScopedStorage;
  getLogger(runId: string, nodeId: string): ScopedLogger;
  emitDomainEvent?(runId: string, nodeId: string, type: string, payload: unknown): void;
  /** 为该能力构造 ScopedFileSystem（内核已过 G3 policy 的包装）；未配置时 ctx.fs = undefined */
  buildCapabilityFs?(descriptor: { id: string }): ScopedFileSystem | undefined;
}

export interface ExecutionManagerOptions {
  transports?: Partial<Record<"python" | "cli" | "worker", BindingTransport>>;
  /** graceful cancel 后等待对端退出的宽限时长，默认 5000ms */
  graceMs?: number;
  clock?: () => string;
  observability?: KernelObservability;
  /**
   * 随 invoke 信封下发给子进程的只读文件根目录（V1 约定，见 IpcInvoke.fsRoots）。
   * 根集合已在派发前过 Policy（G1/G3 域），子进程内为只读围栏、不做逐次 G3（V1 简化，注释于规范）。
   */
  invokeFsRoots?: readonly string[];
}

type Timer = ReturnType<typeof setTimeout>;

const NO_BUDGET: BudgetHandle = {
  snapshot: () => ({}),
  charge: () => undefined,
  canAfford: () => true,
};

const NULL_LOGGER: ScopedLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** IpcResult → CapabilityResult（facts 缺省为空数组） */
export function mapIpcResult(payload: unknown): CapabilityResult<unknown> {
  const r = (payload ?? {}) as Partial<IpcResult>;
  const facts = Array.isArray(r.facts) ? r.facts : [];
  if (r.status === "unknown") {
    return {
      status: "unknown",
      reason: typeof r.reason === "string" ? r.reason : "unspecified",
      partial: r.partial as Partial<unknown> | undefined,
      facts,
    };
  }
  if (r.status === "failed") {
    return { status: "failed", error: toCapabilityError(r.error) };
  }
  return { status: "succeeded", output: r.output, facts };
}

/** 部分/缺失的 error payload → 完整 CapabilityError */
export function toCapabilityError(payload: unknown): CapabilityError {
  const e = (payload ?? {}) as Partial<CapabilityError>;
  return {
    code: typeof e.code === "string" ? e.code : "EXECUTOR_ERROR",
    category:
      e.category === "transient" || e.category === "resource" || e.category === "policy"
        ? e.category
        : "permanent",
    message: typeof e.message === "string" ? e.message : "executor reported failure",
    retryable: e.retryable === true,
    detail: e.detail,
  };
}

function asProgress(payload: unknown): IpcProgress {
  const p = (payload ?? {}) as Partial<IpcProgress>;
  const out: IpcProgress = {};
  if (typeof p.percent === "number") out.percent = p.percent;
  if (typeof p.message === "string") out.message = p.message;
  return out;
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export class KernelExecutionManager implements ExecutionManager {
  private execCounter = 0;
  private readonly tempDirs = new Set<string>();
  private readonly fallbackStorage = new InMemoryScopedStorage();
  private readonly graceMs: number;

  constructor(private readonly options: ExecutionManagerOptions) {
    this.graceMs = options.graceMs ?? 5000;
  }

  start(
    binding: CapabilityBinding,
    request: InvocationRequest,
    extras?: ExecutionExtras,
  ): ExecutionHandle {
    return this.launchInternal(binding, request, extras).handle;
  }

  /** 内核扩展：同时拿到终态 promise，调用方 await 它而不是自旋监听 */
  startAwait(
    binding: CapabilityBinding,
    request: InvocationRequest,
    extras?: ExecutionExtras,
  ): { handle: ExecutionHandle; done: Promise<ExecutionEvent> } {
    return this.launchInternal(binding, request, extras);
  }

  /** run 恢复时清理孤儿执行：V1 只清理本进程已知 temp 根目录（接口立住，实现从简） */
  async reconcile(): Promise<void> {
    const dirs = [...this.tempDirs];
    this.tempDirs.clear();
    await Promise.all(
      dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
  }

  // ------------------------------------------------------------------

  private launchInternal(
    binding: CapabilityBinding,
    request: InvocationRequest,
    extras?: ExecutionExtras,
  ): { handle: ExecutionHandle; done: Promise<ExecutionEvent> } {
    this.execCounter += 1;
    const executionId = `${request.runId}#exec-${this.execCounter.toString(36)}`;
    const at = () => nowIso(this.options.clock);

    const listeners = new Set<(e: ExecutionEvent) => void>();
    let settled = false;
    let finish!: (event: ExecutionEvent) => void;
    const done = new Promise<ExecutionEvent>((resolve) => {
      finish = (event: ExecutionEvent): void => {
        if (settled) return; // 只有第一个终态生效（超时后迟到的 result 被丢弃）
        settled = true;
        for (const listener of [...listeners]) listener(event);
        resolve(event);
      };
    });
    const progress = (event: ExecutionEvent): void => {
      if (settled) return;
      for (const listener of [...listeners]) listener(event);
    };

    let cancelImpl: (mode: "graceful" | "force") => Promise<void> = async () => undefined;
    const handle: ExecutionHandle = {
      executionId,
      cancel: (mode) => cancelImpl(mode),
      onEvent: (listener) => {
        listeners.add(listener);
      },
    };

    if (binding.kind === "inprocess") {
      this.startInprocess(binding, request, extras, { executionId, at, finish, progress, setCancel: (fn) => { cancelImpl = fn; } });
    } else {
      void this.startRemote(binding, request, extras, { executionId, at, finish, progress, setCancel: (fn) => { cancelImpl = fn; } });
    }
    return { handle, done };
  }

  private startInprocess(
    binding: CapabilityBinding & { kind: "inprocess" },
    request: InvocationRequest,
    extras: ExecutionExtras | undefined,
    io: ExecutionIo,
  ): void {
    const descriptor = binding.descriptor;
    // D17 机械规则：仅 cheap 允许 inprocess；medium/expensive 必须走进程外通道
    if (descriptor.executionHints.costTier !== "cheap") {
      io.finish({
        executionId: io.executionId,
        kind: "failed",
        at: io.at(),
        error: {
          code: "INPROCESS_TIER_VIOLATION",
          category: "permanent",
          message: `capability "${descriptor.id}" costTier="${descriptor.executionHints.costTier}" is not allowed on inprocess binding (D17: only "cheap")`,
          retryable: false,
        },
      });
      return;
    }
    const controller = new AbortController();
    // 已中止的 signal 不会重放 abort 事件：启动前先检查（取消不能丢）
    if (request.signal.aborted) {
      controller.abort();
      io.setCancel(async () => undefined);
      io.finish({
        executionId: io.executionId,
        kind: "cancelled",
        at: io.at(),
        result: { status: "unknown", reason: "cancelled", facts: [] },
      });
      return;
    }
    const onOuterAbort = (): void => {
      controller.abort();
    };
    request.signal.addEventListener("abort", onOuterAbort, { once: true });

    let timeoutId: Timer | undefined;
    const clearTimer = (): void => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    };

    io.setCancel(async () => {
      controller.abort();
      clearTimer();
      request.signal.removeEventListener("abort", onOuterAbort);
      io.finish({
        executionId: io.executionId,
        kind: "cancelled",
        at: io.at(),
        result: { status: "unknown", reason: "cancelled", facts: [] },
      });
    });

    timeoutId = setTimeout(() => {
      controller.abort();
      request.signal.removeEventListener("abort", onOuterAbort);
      io.finish({
        executionId: io.executionId,
        kind: "timedout",
        at: io.at(),
        result: { status: "unknown", reason: "timeout", facts: [] },
      });
    }, Math.max(0, request.timeoutMs));

    const context: CapabilityContext = {
      runId: request.runId,
      nodeId: request.nodeId,
      signal: controller.signal,
      reportProgress: (p) => {
        io.progress({
          executionId: io.executionId,
          kind: "progress",
          at: io.at(),
          progress: p,
        });
      },
      // 结构化领域事件：经回调进入平台事件系统（映射为 capability.progress 族）
      emit: ({ type, payload }) => {
        extras?.emitDomainEvent?.(request.runId, request.nodeId, type, payload);
      },
      storage: extras?.getScopedStorage !== undefined
        ? extras.getScopedStorage(request.runId)
        : this.fallbackStorage,
      // G3：内核包装的 ScopedFileSystem（每次访问过 policy）；未配置时为 undefined
      fs: extras?.buildCapabilityFs?.(descriptor),
      logger: extras?.getLogger !== undefined
        ? extras.getLogger(request.runId, request.nodeId)
        : NULL_LOGGER,
      budget: extras?.budget ?? NO_BUDGET,
    };

    // 微任务延迟启动：保证 launchInternal 先返回 handle，调用方订阅 onEvent 后再收到 progress
    void Promise.resolve()
      .then(() => binding.executor.execute(request.input, context))
      .then((result) => {
        request.signal.removeEventListener("abort", onOuterAbort);
        clearTimer();
        io.finish({
          executionId: io.executionId,
          kind: result.status === "failed" ? "failed" : "completed",
          at: io.at(),
          result,
          error: result.status === "failed" ? result.error : undefined,
        });
      })
      .catch((err: unknown) => {
        request.signal.removeEventListener("abort", onOuterAbort);
        clearTimer();
        io.finish({
          executionId: io.executionId,
          kind: "failed",
          at: io.at(),
          error: {
            code: "EXECUTOR_THROWN",
            category: "permanent",
            message: err instanceof Error ? err.message : String(err),
            retryable: false,
          },
        });
      });
  }

  private async startRemote(
    binding: CapabilityBinding & { kind: "python" | "cli" | "worker" },
    request: InvocationRequest,
    extras: ExecutionExtras | undefined,
    io: ExecutionIo,
  ): Promise<void> {
    const transport = this.options.transports?.[binding.kind];
    if (transport === undefined) {
      io.finish({
        executionId: io.executionId,
        kind: "failed",
        at: io.at(),
        error: {
          code: "TRANSPORT_UNAVAILABLE",
          category: "permanent",
          message: `no BindingTransport configured for kind "${binding.kind}"`,
          retryable: false,
        },
      });
      return;
    }

    const logger =
      extras?.getLogger !== undefined
        ? extras.getLogger(request.runId, request.nodeId)
        : NULL_LOGGER;

    let proc: TransportProcess;
    // 已中止的 signal 不会重放 abort 事件：启动前先检查，避免取消后仍拉起子进程
    if (request.signal.aborted) {
      io.setCancel(async () => undefined);
      io.finish({
        executionId: io.executionId,
        kind: "cancelled",
        at: io.at(),
        result: { status: "unknown", reason: "cancelled", facts: [] },
      });
      return;
    }
    const artifactsDir = await this.prepareArtifactsDir(request.runId, io.executionId);
    const cleanupArtifacts = (): void => {
      this.tempDirs.delete(artifactsDir);
      void rm(artifactsDir, { recursive: true, force: true }).catch(() => undefined);
    };
    try {
      proc = await transport.launch(binding, request, artifactsDir);
    } catch (err) {
      cleanupArtifacts();
      io.finish({
        executionId: io.executionId,
        kind: "failed",
        at: io.at(),
        error: {
          code: "TRANSPORT_LAUNCH_FAILED",
          category: "permanent",
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
        },
      });
      return;
    }

    let helloOk = false;
    let terminalSeen = false;
    let killing = false;
    let cancelSent = false;
    let timeoutId: Timer | undefined;
    let graceId: Timer | undefined;

    const send = async (kind: IpcEnvelope["kind"], payload: unknown): Promise<void> => {
      const envelope: IpcEnvelope = {
        protocolVersion: IPC_PROTOCOL_VERSION,
        kind,
        requestId: io.executionId,
        payload,
      };
      try {
        await proc.write(JSON.stringify(envelope));
      } catch {
        // 通道已关闭：忽略（终态由 exit/timeout 兜底）
      }
    };

    const fail = (error: CapabilityError): void => {
      if (terminalSeen) return;
      terminalSeen = true;
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (graceId !== undefined) clearTimeout(graceId);
      cleanupArtifacts();
      io.finish({ executionId: io.executionId, kind: "failed", at: io.at(), error });
      // §7.2 结束必清理：V1 每次执行独占进程，终态后立即回收（残留子进程会钉住宿主事件循环）
      void this.reapProcess(proc, killing);
    };

    const completeWith = (result: CapabilityResult<unknown>): void => {
      if (terminalSeen) return;
      terminalSeen = true;
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (graceId !== undefined) clearTimeout(graceId);
      cleanupArtifacts();
      io.finish({ executionId: io.executionId, kind: "completed", at: io.at(), result });
      void this.reapProcess(proc, killing);
    };

    const finishCancelled = (): void => {
      if (terminalSeen) return;
      terminalSeen = true;
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (graceId !== undefined) clearTimeout(graceId);
      cleanupArtifacts();
      io.finish({
        executionId: io.executionId,
        kind: "cancelled",
        at: io.at(),
        result: { status: "unknown", reason: "cancelled", facts: [] },
      });
      void this.reapProcess(proc, killing);
    };

    const forceKillThen = async (deliver: () => void): Promise<void> => {
      killing = true;
      try {
        await proc.kill("force");
      } catch {
        // 忽略 kill 失败
      }
      deliver();
    };

    const cancelPath = (mode: "graceful" | "force"): void => {
      if (terminalSeen) return;
      if (mode === "force") {
        void forceKillThen(finishCancelled);
        return;
      }
      if (cancelSent) return;
      cancelSent = true;
      void send("cancel", { reason: "cancelled", graceful: true });
      if (graceId !== undefined) clearTimeout(graceId);
      graceId = setTimeout(() => {
        void forceKillThen(finishCancelled);
      }, this.graceMs);
    };

    io.setCancel(async (mode) => cancelPath(mode));
    const onAbort = (): void => {
      cancelPath("graceful");
    };
    // 进程启动期间（await launch）signal 可能已中止：补检查后再挂监听
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });

    // 超时：发 cancel 信封（graceful）→ 宽限 → kill(force) → unknown(timeout)
    timeoutId = setTimeout(() => {
      if (terminalSeen) return;
      void send("cancel", { reason: "timeout", graceful: true });
      graceId = setTimeout(() => {
        void forceKillThen(() => {
          completeWith({ status: "unknown", reason: "timeout", facts: [] });
        });
      }, this.graceMs);
    }, Math.max(0, request.timeoutMs));

    proc.onStdoutLine((rawLine) => {
      const line = rawLine.trim();
      if (line === "" || terminalSeen) return;
      let env: unknown;
      try {
        env = JSON.parse(line);
      } catch {
        logger.debug(`ignoring non-JSON stdout line`);
        return;
      }
      if (typeof env !== "object" || env === null) return;
      const e = env as Partial<IpcEnvelope>;
      if (typeof e.protocolVersion !== "string" || typeof e.kind !== "string") return;
      // 握手纪律：主版本不一致直接拒绝（§7.1）
      if (e.protocolVersion !== IPC_PROTOCOL_VERSION) {
        killing = true;
        void proc.kill("force").catch(() => undefined);
        fail({
          code: PROTOCOL_VERSION_MISMATCH,
          category: "permanent",
          message: `peer protocolVersion "${e.protocolVersion}" != host "${IPC_PROTOCOL_VERSION}"`,
          retryable: false,
        });
        return;
      }
      if (!helloOk && e.kind !== "hello") {
        killing = true;
        void proc.kill("force").catch(() => undefined);
        fail({
          code: PROTOCOL_VERSION_MISMATCH,
          category: "permanent",
          message: `first envelope kind "${e.kind}" is not "hello" (handshake violated)`,
          retryable: false,
        });
        return;
      }
      if (e.requestId !== undefined && e.requestId !== io.executionId) return;
      switch (e.kind) {
        case "hello": {
          helloOk = true;
          // 握手完成 → 发 invoke（附只读 fs 根目录，供子进程内围栏文件访问）
          void send("invoke", {
            capabilityId: request.descriptor.id,
            input: request.input,
            timeoutMs: request.timeoutMs,
            runId: request.runId,
            nodeId: request.nodeId,
            fsRoots: this.options.invokeFsRoots ?? [],
          });
          return;
        }
        case "progress": {
          io.progress({
            executionId: io.executionId,
            kind: "progress",
            at: io.at(),
            progress: asProgress(e.payload),
          });
          return;
        }
        case "event": {
          // 结构化领域事件映射为 progress，同时保留类型名与完整 payload（与 in-process 形态一致）
          const evt = e.payload as { type?: unknown; payload?: unknown } | null;
          const type = typeof evt?.type === "string" ? String(evt.type) : "domain_event";
          io.progress({
            executionId: io.executionId,
            kind: "progress",
            at: io.at(),
            progress: {
              message: type,
              domainEvent: type,
              payload: evt?.payload,
            } as IpcProgress,
          });
          return;
        }
        case "result": {
          completeWith(mapIpcResult(e.payload));
          return;
        }
        case "error": {
          fail(toCapabilityError(e.payload));
          return;
        }
        default:
          return; // invoke/cancel/bye 对 host 无意义
      }
    });

    // stderr 尾部环形缓冲：异常退出时附进错误详情（可诊断性——退出码本身往往不够）
    const stderrTail: string[] = [];
    proc.onStderrLine((line) => {
      stderrTail.push(line);
      if (stderrTail.length > 20) stderrTail.shift();
      logger.debug(`[executor stderr] ${line}`);
    });

    proc.onExit((info) => {
      // 主动 kill 导致的退出不算崩溃
      if (terminalSeen || killing) return;
      // 协作取消后子进程自行退出且未回 result → 归为 cancelled 而非 resource 失败
      if (cancelSent) {
        finishCancelled();
        return;
      }
      fail({
        code: "PROCESS_EXITED_ABNORMALLY",
        category: "resource",
        message: `executor exited before producing a result (code=${info.code}, signal=${info.signal})`,
        retryable: true,
        detail:
          stderrTail.length > 0
            ? { stderrTail: stderrTail.slice(-10) }
            : undefined,
      });
    });

    // host 先发 hello 发起握手
    void send("hello", { role: "host" });
  }

  /** 终态后回收进程（§7.2 结束必清理）；V1 每次执行独占进程、无连接池 */
  private async reapProcess(proc: TransportProcess, alreadyKilling: boolean): Promise<void> {
    if (alreadyKilling) return;
    try {
      await proc.kill("force");
    } catch {
      // 进程已退出：忽略
    }
  }

  private async prepareArtifactsDir(runId: string, executionId: string): Promise<string> {
    const dir = join(tmpdir(), "agent-platform", sanitizeSegment(runId), sanitizeSegment(executionId));
    try {
      await mkdir(dir, { recursive: true });
      this.tempDirs.add(dir);
    } catch {
      // 目录创建失败不致命：能力侧自行决定是否使用 artifactsDir
    }
    return dir;
  }
}

interface ExecutionIo {
  executionId: string;
  at: () => string;
  finish: (event: ExecutionEvent) => void;
  progress: (event: ExecutionEvent) => void;
  setCancel: (fn: (mode: "graceful" | "force") => Promise<void>) => void;
}
