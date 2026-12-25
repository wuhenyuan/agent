/**
 * worker 通道的通用 stdio 执行器（规范 §7.1 信封协议）。
 * 由 transport.ts 以 `node --import tsx worker-entry.ts <module> <exportName>` 启动，cwd=仓库根。
 *
 * 职责边界：本文件只承载"动态加载 executor + 最小 CapabilityContext + 信封收发"，
 * 超时 / 取消升级 / 结果校验由内核 ExecutionManager 负责（§7.2）。
 *
 * IO 纪律：stdout 只输出协议信封（一行一个 JSON）；日志一律走 stderr。
 * 帧序约定：
 * - hello → 回 hello（role:"executor"，回显 protocolVersion）；
 * - invoke → 动态 import(resolve(process.cwd(), <module>)) 取 <exportName> 的 CapabilityExecutor，
 *   describe() 校验 capabilityId 与 invoke 一致后 execute，CapabilityResult 映射为纯 JSON IpcResult
 *   写回一行 kind:"result" 信封；ctx.reportProgress → kind:"progress" 信封；ctx.emit → kind:"event" 信封；
 * - cancel → 中止对应 requestId 的 AbortController（协作式取消）；
 * - 信封 protocolVersion 主版本不一致 → kind:"error"（PROTOCOL_VERSION_MISMATCH）并退出（§7.1）；
 * - 未捕获异常 → kind:"result" 携带 error{code:"EXECUTOR_CRASHED", category:"resource", retryable:true}。
 */
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LocalFilesystemPort } from "./fs-local.js";
import {
  IPC_PROTOCOL_VERSION,
  PROTOCOL_VERSION_MISMATCH,
  type ArtifactMeta,
  type ArtifactRef,
  type BudgetHandle,
  type CapabilityContext,
  type CapabilityExecutor,
  type CapabilityResult,
  type IpcEnvelope,
  type IpcInvoke,
  type IpcResult,
  type ScopedLogger,
  type ScopedStorage,
} from "@agent-platform/contracts";

/** 取协议主版本（点分首段） */
function majorVersion(version: string): string {
  const first = version.split(".")[0];
  return first === undefined || first === "" ? version : first;
}

let stdoutBroken = false;

type WriteOutcome = "ok" | "unserializable" | "broken";

function writeEnvelope(envelope: IpcEnvelope): WriteOutcome {
  if (stdoutBroken) return "broken";
  // 序列化与写管道分离：BigInt/循环引用等序列化失败不能误当成"管道已断"而吞掉后续帧
  let line: string;
  try {
    line = `${JSON.stringify(envelope)}\n`;
  } catch {
    return "unserializable";
  }
  try {
    process.stdout.write(line);
    return "ok";
  } catch {
    stdoutBroken = true; // 父进程已关闭管道，静默降级为纯执行
    return "broken";
  }
}

function writeReply(
  request: IpcEnvelope,
  kind: IpcEnvelope["kind"],
  payload: unknown,
): void {
  const outcome = writeEnvelope({
    protocolVersion: request.protocolVersion,
    kind,
    requestId: request.requestId,
    payload,
  });
  if (outcome === "unserializable" && kind === "result") {
    // 输出不可序列化是执行器缺陷（permanent），回类型化 failed 而不是让宿主等到超时
    writeEnvelope({
      protocolVersion: request.protocolVersion,
      kind: "result",
      requestId: request.requestId,
      payload: {
        status: "failed",
        error: {
          code: "OUTPUT_NOT_SERIALIZABLE",
          category: "permanent",
          retryable: false,
          message: "executor result is not JSON-serializable",
        },
      },
    });
  }
}

function logLine(level: string, runId: string, nodeId: string, message: string, data?: Record<string, unknown>): void {
  const suffix = data === undefined ? "" : ` ${JSON.stringify(data)}`;
  process.stderr.write(`[worker:${level}][${runId}/${nodeId}] ${message}${suffix}\n`);
}

function makeLogger(runId: string, nodeId: string): ScopedLogger {
  return {
    debug: (message, data) => logLine("debug", runId, nodeId, message, data),
    info: (message, data) => logLine("info", runId, nodeId, message, data),
    warn: (message, data) => logLine("warn", runId, nodeId, message, data),
    error: (message, data) => logLine("error", runId, nodeId, message, data),
  };
}

/** 无限预算实现：内核在派发前已做过预算控制（G4 / §6.5），执行器侧不设限 */
function makeUnlimitedBudget(): BudgetHandle {
  return {
    snapshot: () => ({}),
    charge: () => undefined,
    canAfford: () => true,
  };
}

/** 进程内内存 map 实现的 ScopedStorage（V1 worker 无共享运行级空间；每次 invoke 独立） */
function makeMemoryStorage(): ScopedStorage {
  const blobs = new Map<string, { data: Uint8Array; meta: ArtifactMeta }>();
  const objects = new Map<string, unknown>();
  return {
    async put(key: string, data: Uint8Array, meta: ArtifactMeta): Promise<ArtifactRef> {
      blobs.set(key, { data, meta });
      const ref: ArtifactRef = { storageKey: key, meta };
      return ref;
    },
    async get(ref: ArtifactRef): Promise<Uint8Array> {
      const entry = blobs.get(ref.storageKey);
      if (entry === undefined) {
        throw new Error(`worker-entry storage: no blob stored under key "${ref.storageKey}"`);
      }
      return entry.data;
    },
    putObject(key: string, value: unknown): void {
      objects.set(key, value);
    },
    getObject<T = unknown>(key: string): T | undefined {
      return objects.get(key) as T | undefined;
    },
  };
}

function makeCapabilityContext(
  invoke: IpcInvoke,
  request: IpcEnvelope,
  signalController: AbortController,
): CapabilityContext {
  // 只读围栏 fs：宿主已在派发前过 Policy（G1/G3 域）；子进程内按 invoke.fsRoots 构造，
  // 根目录钉死防逃逸，不做逐次 G3（V1 简化，与内核口径一致）
  const fs =
    invoke.fsRoots !== undefined && invoke.fsRoots.length > 0
      ? new LocalFilesystemPort().createScope(invoke.fsRoots, "read")
      : undefined;
  return {
    runId: invoke.runId,
    nodeId: invoke.nodeId,
    signal: signalController.signal,
    reportProgress: (p) => writeReply(request, "progress", p),
    emit: (e) => writeReply(request, "event", e),
    fs,
    storage: makeMemoryStorage(),
    logger: makeLogger(invoke.runId, invoke.nodeId),
    budget: makeUnlimitedBudget(),
  };
}

function toIpcResult(result: CapabilityResult<unknown>): IpcResult {
  switch (result.status) {
    case "succeeded":
      return { status: "succeeded", output: result.output, facts: result.facts };
    case "unknown":
      return { status: "unknown", reason: result.reason, partial: result.partial, facts: result.facts };
    case "failed":
      return { status: "failed", error: result.error };
  }
}

/** 未捕获异常统一落为 EXECUTOR_CRASHED（resource / 可重试） */
function crashedResult(err: unknown): IpcResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    status: "failed",
    error: {
      code: "EXECUTOR_CRASHED",
      category: "resource",
      retryable: true,
      message,
      detail: { name: err instanceof Error ? err.name : typeof err },
    },
  };
}

async function loadExecutor(
  modulePath: string,
  exportName: string,
): Promise<CapabilityExecutor<unknown, unknown>> {
  const absolute = resolve(process.cwd(), modulePath);
  const mod = (await import(pathToFileURL(absolute).href)) as Record<string, unknown>;
  const candidate = mod[exportName] as CapabilityExecutor<unknown, unknown> | undefined;
  if (
    candidate === null ||
    candidate === undefined ||
    typeof candidate.describe !== "function" ||
    typeof candidate.execute !== "function"
  ) {
    throw new Error(`worker-entry: export "${exportName}" of "${modulePath}" is not a CapabilityExecutor`);
  }
  return candidate;
}

/** requestId → 在途 AbortController；cancel 信封据此协作中止 */
const inFlight = new Map<string, AbortController>();
/** cancel 先于对应 invoke 的串行处理到达时先记账，handleInvoke 注册 controller 时补中止 */
const cancelledWhilePending = new Set<string>();

function tryParse(line: string): IpcEnvelope | undefined {
  try {
    return JSON.parse(line) as IpcEnvelope;
  } catch {
    return undefined; // 坏帧交由 handleLine 产出 error 信封
  }
}

async function handleInvoke(request: IpcEnvelope, modulePath: string, exportName: string): Promise<void> {
  const invoke = request.payload as IpcInvoke;
  const signalController = new AbortController();
  inFlight.set(request.requestId, signalController);
  // cancel 帧可能先于 invoke 的串行处理到达（同一数据块内）；补中止
  if (cancelledWhilePending.delete(request.requestId)) {
    signalController.abort();
  }
  try {
    const executor = await loadExecutor(modulePath, exportName);
    const descriptor = executor.describe();
    if (descriptor.id !== invoke.capabilityId) {
      writeReply(request, "result", {
        status: "failed",
        error: {
          code: "CAPABILITY_MISMATCH",
          category: "permanent",
          retryable: false,
          message: `executor "${descriptor.id}" does not match invoked capability "${invoke.capabilityId}"`,
        },
      } satisfies IpcResult);
      return;
    }
    const ctx = makeCapabilityContext(invoke, request, signalController);
    const result = await executor.execute(invoke.input, ctx);
    writeReply(request, "result", toIpcResult(result));
  } catch (err) {
    writeReply(request, "result", crashedResult(err));
  } finally {
    inFlight.delete(request.requestId);
    cancelledWhilePending.delete(request.requestId);
  }
}

async function handleLine(line: string, modulePath: string, exportName: string): Promise<void> {
  if (line.trim().length === 0) return;
  let envelope: IpcEnvelope;
  try {
    envelope = JSON.parse(line) as IpcEnvelope;
  } catch (err) {
    writeEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      kind: "error",
      requestId: "",
      payload: { code: "BAD_FRAME", message: err instanceof Error ? err.message : String(err) },
    });
    return;
  }

  // 握手纪律（§7.1）：主版本不一致直接拒绝
  if (majorVersion(envelope.protocolVersion) !== majorVersion(IPC_PROTOCOL_VERSION)) {
    writeEnvelope({
      protocolVersion: IPC_PROTOCOL_VERSION,
      kind: "error",
      requestId: envelope.requestId,
      payload: {
        code: PROTOCOL_VERSION_MISMATCH,
        expected: IPC_PROTOCOL_VERSION,
        received: envelope.protocolVersion,
      },
    });
    process.exit(1);
  }

  switch (envelope.kind) {
    case "hello":
      writeEnvelope({
        protocolVersion: envelope.protocolVersion,
        kind: "hello",
        requestId: envelope.requestId,
        payload: { role: "executor" },
      });
      return;
    case "invoke":
      await handleInvoke(envelope, modulePath, exportName);
      return;
    case "cancel": {
      const controller = inFlight.get(envelope.requestId);
      if (controller !== undefined) controller.abort();
      return;
    }
    default:
      // progress / event / error / bye：宿主→执行器方向未定义，忽略
      return;
  }
}

function main(): void {
  const [, , moduleArg, exportNameArg] = process.argv;
  if (moduleArg === undefined || exportNameArg === undefined) {
    process.stderr.write("worker-entry: usage: node --import tsx worker-entry.ts <module> <exportName>\n");
    process.exit(2);
  }
  const modulePath: string = moduleArg;
  const exportName: string = exportNameArg;

  process.on("uncaughtException", (err) => {
    process.stderr.write(`worker-entry: uncaught exception: ${err.stack ?? err.message}\n`);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(`worker-entry: unhandled rejection: ${String(reason)}\n`);
    process.exit(1);
  });
  process.stdout.on("error", () => {
    stdoutBroken = true; // EPIPE 等：协议通道已断
  });

  // invoke 严格按到达序串行处理；cancel 必须带外即时生效——
  // 否则排在在途 invoke 之后、等待其完成的 cancel 会造成死锁
  let chain: Promise<void> = Promise.resolve();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const cancelTarget = tryParse(line);
    if (cancelTarget !== undefined && cancelTarget.kind === "cancel") {
      const controller = inFlight.get(cancelTarget.requestId);
      if (controller !== undefined) controller.abort();
      else cancelledWhilePending.add(cancelTarget.requestId);
      return;
    }
    chain = chain
      .then(() => handleLine(line, modulePath, exportName))
      .catch((err: unknown) => {
        process.stderr.write(`worker-entry: frame handler failed: ${String(err)}\n`);
      });
  });
  rl.on("close", () => {
    // stdin 收尾：等在途 invoke 处理完；之后不调用 process.exit，让进程自然退出，
    // 以免截断尚未刷盘的最后一条 stdout 信封
    void chain.then(() => {});
  });
}

main();
