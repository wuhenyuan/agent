/**
 * ExecutionManager 协议帧测试（§7.1 / §7.2）：信封协议帧在内核实现。
 * 用假 BindingTransport/TransportProcess（无真实子进程、无网络）驱动：
 *   握手 hello / 版本不匹配 / invoke / result / 超时 graceful→force→unknown / 崩溃 resource /
 *   inprocess costTier 机械规则（D17）/ 通道缺失。
 */
import { describe, expect, it } from "vitest";
import {
  IPC_PROTOCOL_VERSION,
  PROTOCOL_VERSION_MISMATCH,
} from "@agent-platform/contracts";
import type {
  BindingTransport,
  CapabilityBinding,
  CapabilityDescriptor,
  IpcEnvelope,
  InvocationRequest,
  TransportProcess,
  WorkflowDefinition,
} from "@agent-platform/contracts";
import { KernelExecutionManager } from "./execution.js";
import { createKernel } from "./kernel.js";
import { InMemoryStoragePort } from "./memory-storage.js";
import { CapabilityRegistryImpl } from "./registry.js";

// ---------------------------------------------------------------- 假进程 / 假通道

class FakeProcess implements TransportProcess {
  pid = 4242;
  /** host → peer 的帧顺序日志（write:kind / kill:mode） */
  readonly frameLog: string[] = [];
  readonly written: IpcEnvelope[] = [];
  readonly killed: Array<"graceful" | "force"> = [];
  inputEnded = false;
  /** peer 行为脚本：收到 host 帧时回调（测试在此回写 hello/result） */
  onWrite?: (env: IpcEnvelope, proc: FakeProcess) => void;
  private readonly stdoutListeners: Array<(line: string) => void> = [];
  private readonly stderrListeners: Array<(line: string) => void> = [];
  private readonly exitListeners: Array<(info: { code: number | null; signal: string | null }) => void> = [];

  async write(line: string): Promise<void> {
    this.written.push(JSON.parse(line) as IpcEnvelope);
    const env = JSON.parse(line) as IpcEnvelope;
    this.frameLog.push(`write:${env.kind}`);
    this.onWrite?.(env, this);
  }

  endInput(): void {
    this.inputEnded = true;
  }

  onStdoutLine(listener: (line: string) => void): void {
    this.stdoutListeners.push(listener);
  }

  onStderrLine(listener: (line: string) => void): void {
    this.stderrListeners.push(listener);
  }

  onExit(listener: (info: { code: number | null; signal: string | null }) => void): void {
    this.exitListeners.push(listener);
  }

  /** 模拟对端输出一行 JSON 信封 */
  emitLine(env: unknown): void {
    const line = JSON.stringify(env);
    for (const listener of this.stdoutListeners) listener(line);
  }

  /** 模拟对端进程退出 */
  emitExit(code: number | null, signal: string | null): void {
    for (const listener of this.exitListeners) listener({ code, signal });
  }

  async kill(mode: "graceful" | "force"): Promise<void> {
    this.killed.push(mode);
    this.frameLog.push(`kill:${mode}`);
    this.emitExit(mode === "force" ? 137 : null, mode === "force" ? "SIGKILL" : "SIGTERM");
  }
}

class FakeTransport implements BindingTransport {
  readonly processes: FakeProcess[] = [];
  readonly launched: Array<{ binding: CapabilityBinding; request: InvocationRequest; artifactsDir: string }> = [];
  constructor(
    private readonly script?: (proc: FakeProcess, request: InvocationRequest) => void,
  ) {}
  async launch(
    binding: CapabilityBinding & { kind: "python" | "cli" | "worker" },
    request: InvocationRequest,
    artifactsDir: string,
  ): Promise<TransportProcess> {
    const proc = new FakeProcess();
    this.processes.push(proc);
    this.launched.push({ binding, request, artifactsDir });
    proc.onWrite = (env, p) => {
      // 标准应答脚本：hello → 回 hello(executor)；invoke → 由测试自定义
      if (env.kind === "hello") {
        p.emitLine({ protocolVersion: IPC_PROTOCOL_VERSION, kind: "hello", requestId: env.requestId, payload: { role: "executor" } });
      }
    };
    this.script?.(proc, request);
    return proc;
  }
}

function remoteDescriptor(id: string, over: Partial<CapabilityDescriptor> = {}): CapabilityDescriptor {
  return {
    id,
    version: "1.0.0",
    domain: "test",
    title: id,
    description: id,
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    executionHints: {
      timeoutMs: 200,
      idempotent: false,
      sideEffects: ["none"],
      costTier: "cheap",
      concurrency: "exclusive",
    },
    stability: "stable",
    ...over,
  };
}

function cliBinding(id: string, over: Partial<CapabilityDescriptor> = {}): CapabilityBinding {
  return {
    kind: "cli",
    command: ["fake-bin", "--report"],
    io: { input: "stdin", reportFlag: "--report" },
    descriptor: remoteDescriptor(id, over),
  };
}

function singleNodeDef(capabilityId: string, timeoutMs?: number): WorkflowDefinition {
  return {
    id: "wf-proto",
    version: "1.0.0",
    initialNode: "n",
    nodes: {
      n: {
        kind: "capability",
        capabilityRef: { id: capabilityId, versionRange: "*" },
        input: { type: "literal", value: { q: 1 } },
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    },
    errorPolicy: { maxRetries: 0, backoffMs: 0, failFast: true },
  };
}

/** 组装带 cli 假通道的 kernel（每个用例自建，避免注册表串扰） */
function makeKernel(transport: BindingTransport, registry: CapabilityRegistryImpl, graceMs = 50) {
  const storage = new InMemoryStoragePort();
  const events: Array<{ type: string; payload: unknown }> = [];
  const kernel = createKernel({
    registry,
    policy: { default: "allow", rules: [] },
    storage,
    modelPorts: {},
    transports: { cli: transport },
    executionGraceMs: graceMs,
  });
  kernel.bus.subscribe((e) => events.push({ type: e.type, payload: e.payload }));
  return { kernel, storage, events };
}

function reg(id: string): CapabilityRegistryImpl {
  const registry = new CapabilityRegistryImpl();
  registry.register(cliBinding(id));
  return registry;
}

// ---------------------------------------------------------------- 协议帧

describe("ExecutionManager 协议帧（假 BindingTransport，无真实子进程）", () => {
  it("握手 + invoke + result：帧顺序与 payload 正确，输出/facts 落盘", async () => {
    const transport = new FakeTransport((proc) => {
      const baseOnWrite = proc.onWrite;
      proc.onWrite = (env, p) => {
        baseOnWrite?.(env, p);
        if (env.kind === "invoke") {
          p.emitLine({
            protocolVersion: IPC_PROTOCOL_VERSION,
            kind: "result",
            requestId: env.requestId,
            payload: {
              status: "succeeded",
              output: { answer: 42 },
              facts: [{ subject: "s", key: "k", value: 1, evidence: {} }],
            },
          });
        }
      };
    });
    const registry = new CapabilityRegistryImpl();
    registry.register(cliBinding("t.remote"));
    const storage = new InMemoryStoragePort();
    const kernel = createKernel({
      registry,
      policy: { default: "allow", rules: [] },
      storage,
      modelPorts: {},
      transports: { cli: transport },
      executionGraceMs: 50,
    });

    const outcome = await kernel.run(singleNodeDef("t.remote"), {});

    expect(outcome.status).toBe("completed");
    expect(outcome.outputs.n).toEqual({ answer: 42 });
    expect(outcome.facts).toHaveLength(1);
    expect(outcome.facts[0]?.key).toBe("k");
    // host 先发 hello，握手后发 invoke
    const written = transport.processes[0]?.written ?? [];
    expect(written[0]?.kind).toBe("hello");
    expect(written[0]?.protocolVersion).toBe(IPC_PROTOCOL_VERSION);
    expect(written[0]?.payload).toEqual({ role: "host" });
    expect(written[1]?.kind).toBe("invoke");
    const invokePayload = written[1]?.payload as { capabilityId: string; input: unknown; runId: string; nodeId: string; timeoutMs: number };
    expect(invokePayload.capabilityId).toBe("t.remote");
    expect(invokePayload.input).toEqual({ q: 1 });
    expect(invokePayload.nodeId).toBe("n");
    expect(typeof invokePayload.runId).toBe("string");
    expect(typeof invokePayload.timeoutMs).toBe("number");
    // §7.2 结束必清理：result 交付后立即回收进程（V1 每次执行独占进程）
    expect(transport.processes[0]?.frameLog.join(",")).toBe("write:hello,write:invoke,kill:force");
  });

  it("hello 版本不匹配 → failed(PROTOCOL_VERSION_MISMATCH, permanent)", async () => {
    const transport = new FakeTransport((proc) => {
      proc.onWrite = (env, p) => {
        if (env.kind === "hello") {
          p.emitLine({ protocolVersion: "2", kind: "hello", requestId: env.requestId, payload: { role: "executor" } });
        }
      };
    });
    const { kernel, events } = makeKernel(transport, reg("t.mismatch"));

    const outcome = await kernel.run(singleNodeDef("t.mismatch"), {});
    expect(outcome.status).toBe("failed");
    const failed = events.find((e) => e.type === "capability.failed");
    const error = (failed?.payload as { error?: { code?: string; category?: string } }).error;
    expect(error?.code).toBe(PROTOCOL_VERSION_MISMATCH);
    expect(error?.category).toBe("permanent");
    // 不匹配后立即终止进程
    expect(transport.processes[0]?.killed).toContain("force");
  });

  it("非 hello 首帧同样视为握手违例", async () => {
    const transport = new FakeTransport((proc) => {
      proc.onWrite = (env, p) => {
        if (env.kind === "hello") {
          // 跳过握手直接发 invoke（违例）
          p.emitLine({ protocolVersion: IPC_PROTOCOL_VERSION, kind: "invoke", requestId: env.requestId, payload: {} });
        }
      };
    });
    const { kernel, events } = makeKernel(transport, reg("t.nohello"));
    const outcome = await kernel.run(singleNodeDef("t.nohello"), {});
    expect(outcome.status).toBe("failed");
    const error = (events.find((e) => e.type === "capability.failed")?.payload as { error?: { code?: string } }).error;
    expect(error?.code).toBe(PROTOCOL_VERSION_MISMATCH);
  });

  it("超时 → cancel 信封（graceful）→ 宽限 → kill(force) → unknown(timeout)", async () => {
    const transport = new FakeTransport(); // 回 hello，但不回 result（挂死）
    const { kernel, events } = makeKernel(transport, reg("t.hang"), 20);

    const started = Date.now();
    const outcome = await kernel.run(singleNodeDef("t.hang", 40), {});
    const elapsed = Date.now() - started;

    expect(outcome.status).toBe("completed"); // unknown 是一等终态，run 不失败
    const proc = transport.processes[0]!;
    const log = proc.frameLog.join(",");
    expect(log).toBe("write:hello,write:invoke,write:cancel,kill:force");
    // 宽限后 force（40ms 超时 + 20ms 宽限 ≈ 60ms，上限放宽到 400ms）
    expect(elapsed).toBeLessThan(400);
    expect(elapsed).toBeGreaterThanOrEqual(50);
    // cancel 信封在 force 之前
    expect(log.indexOf("write:cancel")).toBeLessThan(log.indexOf("kill:force"));
    const completed = events.find((e) => e.type === "capability.completed");
    expect((completed?.payload as { status?: string; reason?: string }).status).toBe("unknown");
    expect((completed?.payload as { reason?: string }).reason).toBe("timeout");
    const snap = await kernel.storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.n?.status).toBe("unknown");
    expect(snap?.nodeStates.n?.unknownReason).toBe("timeout");
  }, 10000);

  it("request.signal abort → cancel 信封 → unknown(cancelled)", async () => {
    const transport = new FakeTransport(); // 挂死
    const { kernel, events } = makeKernel(transport, reg("t.abort"), 20);

    const def = singleNodeDef("t.abort", 100000);
    const running = kernel.run(def, {});
    // 等条件而不是固定 sleep：等到 invoke 帧真实发出再取消（消除负载下的偶发失败）
    for (let i = 0; i < 400; i++) {
      if (transport.processes[0]?.written.some((e) => e.kind === "invoke") === true) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(transport.processes[0]?.written.some((e) => e.kind === "invoke")).toBe(true);
    const runId = transport.launched[0]?.request.runId ?? "";
    kernel.cancel(runId);
    const outcome = await running;
    expect(outcome.status).toBe("cancelled");
    const log = transport.processes[0]?.frameLog.join(",") ?? "";
    expect(log).toContain("write:cancel");
    expect(log.indexOf("write:cancel")).toBeLessThan(log.indexOf("kill:force"));
  }, 10000);

  it("signal 在 start 之前已中止 → 远端不拉起进程、立即 cancelled（取消不丢）", async () => {
    const transport = new FakeTransport();
    const manager = new KernelExecutionManager({
      transports: { cli: transport },
      graceMs: 20,
    });
    const binding = cliBinding("t.preabort");
    const controller = new AbortController();
    controller.abort();
    const { done } = manager.startAwait(binding, {
      runId: "run-pre",
      nodeId: "n",
      descriptor: binding.descriptor,
      input: {},
      timeoutMs: 1000,
      signal: controller.signal,
    });
    const ev = await done;
    expect(ev.kind).toBe("cancelled");
    expect(transport.launched).toHaveLength(0);
  });

  it("signal 在 start 之前已中止 → in-process 不执行执行器、立即 cancelled", async () => {
    let executed = false;
    const descriptor = remoteDescriptor("t.inproc");
    const binding: CapabilityBinding = {
      kind: "inprocess",
      descriptor,
      executor: {
        describe: () => descriptor,
        execute: async () => {
          executed = true;
          return { status: "succeeded", output: {}, facts: [] };
        },
      },
    };
    const manager = new KernelExecutionManager({});
    const controller = new AbortController();
    controller.abort();
    const { done } = manager.startAwait(binding, {
      runId: "run-inproc",
      nodeId: "n",
      descriptor,
      input: {},
      timeoutMs: 1000,
      signal: controller.signal,
    });
    const ev = await done;
    expect(ev.kind).toBe("cancelled");
    expect(executed).toBe(false);
  });

  it("远端 event 信封保留 domainEvent 与完整 payload", async () => {
    const transport = new FakeTransport((proc) => {
      const baseOnWrite = proc.onWrite;
      proc.onWrite = (env, p) => {
        baseOnWrite?.(env, p);
        if (env.kind === "invoke") {
          p.emitLine({
            protocolVersion: IPC_PROTOCOL_VERSION,
            kind: "event",
            requestId: env.requestId,
            payload: { type: "mesh.detection.concluded", payload: { capabilityId: "mesh.parse", count: 12 } },
          });
          p.emitLine({
            protocolVersion: IPC_PROTOCOL_VERSION,
            kind: "result",
            requestId: env.requestId,
            payload: { status: "succeeded", output: { ok: true }, facts: [] },
          });
        }
      };
    });
    const { kernel, events } = makeKernel(transport, reg("t.event"));
    const outcome = await kernel.run(singleNodeDef("t.event"), {});
    expect(outcome.status).toBe("completed");
    const progress = events.filter((e) => e.type === "capability.progress");
    const domain = progress.find((e) => (e.payload as { domainEvent?: string }).domainEvent !== undefined);
    expect(domain?.payload).toMatchObject({
      domainEvent: "mesh.detection.concluded",
      payload: { capabilityId: "mesh.parse", count: 12 },
    });
  });

  it("进程非正常退出且无 result → failed(category=resource)", async () => {
    const transport = new FakeTransport((proc) => {
      proc.onWrite = (env, p) => {
        if (env.kind === "hello") {
          p.emitLine({ protocolVersion: IPC_PROTOCOL_VERSION, kind: "hello", requestId: env.requestId, payload: { role: "executor" } });
          // 随即崩溃
          p.emitExit(1, null);
        }
      };
    });
    const { kernel, events } = makeKernel(transport, reg("t.crash"));

    const outcome = await kernel.run(singleNodeDef("t.crash"), {});
    expect(outcome.status).toBe("failed");
    const error = (events.find((e) => e.type === "capability.failed")?.payload as { error?: { code?: string; category?: string } }).error;
    expect(error?.code).toBe("PROCESS_EXITED_ABNORMALLY");
    expect(error?.category).toBe("resource");
  });

  it("peer 发 error 信封 → failed（payload 映射为 CapabilityError）", async () => {
    const transport = new FakeTransport((proc) => {
      const base = proc.onWrite;
      proc.onWrite = (env, p) => {
        base?.(env, p);
        if (env.kind === "invoke") {
          p.emitLine({
            protocolVersion: IPC_PROTOCOL_VERSION,
            kind: "error",
            requestId: env.requestId,
            payload: { code: "PY_FAIL", category: "transient", message: "python 异常", retryable: true },
          });
        }
      };
    });
    const { kernel, events } = makeKernel(transport, reg("t.pyerr"));
    const outcome = await kernel.run(singleNodeDef("t.pyerr"), {});
    expect(outcome.status).toBe("failed");
    const error = (events.find((e) => e.type === "capability.failed")?.payload as { error?: { code?: string; category?: string } }).error;
    expect(error?.code).toBe("PY_FAIL");
    expect(error?.category).toBe("transient");
  });

  it("progress 信封逐行映射为 capability.progress", async () => {
    const transport = new FakeTransport((proc) => {
      const base = proc.onWrite;
      proc.onWrite = (env, p) => {
        base?.(env, p);
        if (env.kind === "invoke") {
          p.emitLine({ protocolVersion: IPC_PROTOCOL_VERSION, kind: "progress", requestId: env.requestId, payload: { percent: 50, message: "half" } });
          p.emitLine({
            protocolVersion: IPC_PROTOCOL_VERSION,
            kind: "result",
            requestId: env.requestId,
            payload: { status: "succeeded", output: { done: true }, facts: [] },
          });
        }
      };
    });
    const { kernel, events } = makeKernel(transport, reg("t.progress"));
    const outcome = await kernel.run(singleNodeDef("t.progress"), {});
    expect(outcome.status).toBe("completed");
    const progress = events.find((e) => e.type === "capability.progress");
    expect((progress?.payload as { percent?: number }).percent).toBe(50);
  });

  it("通道未配置 → TRANSPORT_UNAVAILABLE（permanent）", async () => {
    const registry = new CapabilityRegistryImpl();
    registry.register(cliBinding("t.notransport"));
    const events: Array<{ type: string; payload: unknown }> = [];
    const kernel = createKernel({
      registry,
      policy: { default: "allow", rules: [] },
      storage: new InMemoryStoragePort(),
      modelPorts: {},
      // 不注入 transports
      executionGraceMs: 50,
    });
    kernel.bus.subscribe((e) => events.push({ type: e.type, payload: e.payload }));
    const outcome = await kernel.run(singleNodeDef("t.notransport"), {});
    expect(outcome.status).toBe("failed");
    const error = (events.find((e) => e.type === "capability.failed")?.payload as { error?: { code?: string; category?: string } }).error;
    expect(error?.code).toBe("TRANSPORT_UNAVAILABLE");
    expect(error?.category).toBe("permanent");
  });
});

// ---------------------------------------------------------------- inprocess 机械规则（D17）

describe("ExecutionManager：inprocess costTier 机械规则（D17）", () => {
  it("costTier=medium + inprocess → INPROCESS_TIER_VIOLATION（permanent），executor 不执行", async () => {
    let executed = false;
    const binding: CapabilityBinding = {
      kind: "inprocess",
      descriptor: remoteDescriptor("t.heavy", {
        executionHints: {
          timeoutMs: 100,
          idempotent: false,
          sideEffects: ["none"],
          costTier: "medium",
          concurrency: "exclusive",
        },
      }),
      executor: {
        describe: () => remoteDescriptor("t.heavy"),
        execute: async () => {
          executed = true;
          return { status: "succeeded", output: {}, facts: [] };
        },
      },
    };
    const registry = new CapabilityRegistryImpl();
    registry.register(binding);
    const events: Array<{ type: string; payload: unknown }> = [];
    const kernel = createKernel({
      registry,
      policy: { default: "allow", rules: [] },
      storage: new InMemoryStoragePort(),
      modelPorts: {},
      executionGraceMs: 50,
    });
    kernel.bus.subscribe((e) => events.push({ type: e.type, payload: e.payload }));
    const outcome = await kernel.run(singleNodeDef("t.heavy"), {});
    expect(outcome.status).toBe("failed");
    expect(executed).toBe(false);
    const error = (events.find((e) => e.type === "capability.failed")?.payload as { error?: { code?: string; category?: string } }).error;
    expect(error?.code).toBe("INPROCESS_TIER_VIOLATION");
    expect(error?.category).toBe("permanent");
  });

  it("costTier=cheap + inprocess 正常执行", async () => {
    const registry = new CapabilityRegistryImpl();
    registry.register({
      kind: "inprocess",
      descriptor: remoteDescriptor("t.light"),
      executor: {
        describe: () => remoteDescriptor("t.light"),
        execute: async () => ({ status: "succeeded", output: { ok: 1 }, facts: [] }),
      },
    });
    const kernel = createKernel({
      registry,
      policy: { default: "allow", rules: [] },
      storage: new InMemoryStoragePort(),
      modelPorts: {},
      executionGraceMs: 50,
    });
    const outcome = await kernel.run(singleNodeDef("t.light"), {});
    expect(outcome.status).toBe("completed");
    expect(outcome.outputs.n).toEqual({ ok: 1 });
  });
});
