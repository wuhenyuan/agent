import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  CapabilityBinding,
  CapabilityDescriptor,
  IpcEnvelope,
  IpcInvoke,
  InvocationRequest,
  TransportProcess,
} from "@agent-platform/contracts";
import { NodeBindingTransports, REPO_ROOT, WORKER_ENTRY_PATH } from "./transport.js";
import { echoExecutor } from "./test-helpers/executors.js";

/* ---------- 测试辅助 ---------- */

/** 收集 stdout 信封行，支持按 kind 等待（带超时） */
class EnvelopeCollector {
  private readonly queue: IpcEnvelope[] = [];
  private readonly waiters: Array<{
    kind: IpcEnvelope["kind"];
    resolve: (envelope: IpcEnvelope) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  push(line: string): void {
    const envelope = JSON.parse(line) as IpcEnvelope;
    const index = this.waiters.findIndex((w) => w.kind === envelope.kind);
    if (index >= 0) {
      const waiter = this.waiters.splice(index, 1)[0];
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        waiter.resolve(envelope);
      }
      return;
    }
    this.queue.push(envelope);
  }

  waitFor(kind: IpcEnvelope["kind"], timeoutMs = 15000): Promise<IpcEnvelope> {
    const index = this.queue.findIndex((e) => e.kind === kind);
    if (index >= 0) {
      const found = this.queue.splice(index, 1)[0];
      return Promise.resolve(found!);
    }
    return new Promise<IpcEnvelope>((resolve, reject) => {
      const waiter = {
        kind,
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error(`timed out after ${timeoutMs}ms waiting for "${kind}" envelope`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }
}

const TEST_MODULE = "packages/adapters-node/src/test-helpers/executors.ts";

function makeRequest(descriptor: CapabilityDescriptor, input: unknown): InvocationRequest {
  return {
    runId: "run-t",
    nodeId: "node-t",
    descriptor,
    input,
    timeoutMs: 15000,
    signal: new AbortController().signal,
  };
}

function frame(kind: IpcEnvelope["kind"], requestId: string, payload: unknown): string {
  return JSON.stringify({ protocolVersion: "1", kind, requestId, payload });
}

function invokePayload(capabilityId: string, input: unknown): IpcInvoke {
  return { capabilityId, input, timeoutMs: 10000, runId: "run-t", nodeId: "node-t" };
}

function cliBinding(command: readonly string[]): Extract<CapabilityBinding, { kind: "cli" }> {
  return {
    descriptor: echoExecutor.describe(),
    kind: "cli",
    command,
    io: { input: "file", reportFlag: "--report" },
  };
}

/** 探测可用的 python 命令（Windows Store 的 python 别名桩会以非零退出） */
let pythonCmd: string | null | undefined;
function detectPython(): string | null {
  if (pythonCmd !== undefined) return pythonCmd;
  pythonCmd = null;
  for (const exe of ["python", "python3"] as const) {
    try {
      const result = spawnSync(exe, ["-c", "print(1)"], { encoding: "utf8", timeout: 15000, shell: false });
      if (result.status === 0 && (result.stdout ?? "").trim() === "1") {
        pythonCmd = exe;
        break;
      }
    } catch {
      // ENOENT：该命令不存在，尝试下一个
    }
  }
  return pythonCmd;
}

/* ---------- worker 通道 ---------- */

describe("worker 通道（node --import tsx worker-entry）", () => {
  it("worker argv / cwd 约定：入口为本包 worker-entry.ts（位于仓库根下）", () => {
    // launch 即 spawn；argv 正确性由下方帧流测试端到端验证
    expect(WORKER_ENTRY_PATH).toBe(join(REPO_ROOT, "packages", "adapters-node", "src", "worker-entry.ts"));
    expect(WORKER_ENTRY_PATH.startsWith(REPO_ROOT)).toBe(true);
  });

  describe("echo 执行器：hello → invoke → progress → result", () => {
    let proc: TransportProcess;
    const stdout = new EnvelopeCollector();
    const stderrLines: string[] = [];

    beforeAll(async () => {
      const binding: CapabilityBinding = {
        descriptor: echoExecutor.describe(),
        kind: "worker",
        module: TEST_MODULE,
        exportName: "echoExecutor",
      };
      proc = await NodeBindingTransports.worker.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
      proc.onStdoutLine((line) => stdout.push(line));
      proc.onStderrLine((line) => stderrLines.push(line));
    });

    afterAll(async () => {
      await proc.kill("force");
    });

    it("hello 握手：回 role=executor 并回显 protocolVersion", async () => {
      await proc.write(frame("hello", "h-1", {}));
      const reply = await stdout.waitFor("hello");
      expect(reply.protocolVersion).toBe("1");
      expect(reply.requestId).toBe("h-1");
      expect(reply.payload).toEqual({ role: "executor" });
    });

    it("invoke：progress 帧先行，result 帧携带 output 与 facts（requestId 回显）", async () => {
      await proc.write(frame("invoke", "i-echo", invokePayload("test.echo", { message: "你好 mesh" })));
      const progress = await stdout.waitFor("progress");
      expect(progress.requestId).toBe("i-echo");
      expect(progress.payload).toEqual({ percent: 50, message: "halfway" });
      const result = await stdout.waitFor("result");
      expect(result.requestId).toBe("i-echo");
      expect(result.kind).toBe("result");
      expect(result.payload).toMatchObject({
        status: "succeeded",
        output: { echoed: "你好 mesh" },
      });
      expect((result.payload as { facts: unknown[] }).facts).toHaveLength(1);
    });

    it("ctx.logger 写 stderr（stdout 保持纯协议通道）", () => {
      const loggerLine = stderrLines.find((line) => line.includes("echo executing"));
      expect(loggerLine).toBeDefined();
      expect(loggerLine).toContain("[worker:info]");
      expect(loggerLine).toContain("run-t/node-t");
    });

    it("describe() 的 capabilityId 与 invoke 不一致 → CAPABILITY_MISMATCH（permanent）", async () => {
      await proc.write(frame("invoke", "i-wrong", invokePayload("test.not-registered", {})));
      const result = await stdout.waitFor("result");
      expect(result.requestId).toBe("i-wrong");
      expect(result.payload).toMatchObject({
        status: "failed",
        error: {
          code: "CAPABILITY_MISMATCH",
          category: "permanent",
          retryable: false,
        },
      });
    });
  });

  describe("crash 执行器：未捕获异常 → EXECUTOR_CRASHED", () => {
    let proc: TransportProcess;
    const stdout = new EnvelopeCollector();

    beforeAll(async () => {
      const binding: CapabilityBinding = {
        descriptor: { ...echoExecutor.describe(), id: "test.crash" },
        kind: "worker",
        module: TEST_MODULE,
        exportName: "crashExecutor",
      };
      proc = await NodeBindingTransports.worker.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
      proc.onStdoutLine((line) => stdout.push(line));
    });

    afterAll(async () => {
      await proc.kill("force");
    });

    it("execute 裸抛 → result 信封 error{code=EXECUTOR_CRASHED, category=resource, retryable=true}", async () => {
      await proc.write(frame("hello", "h-c", {}));
      await stdout.waitFor("hello");
      await proc.write(frame("invoke", "i-crash", invokePayload("test.crash", {})));
      const result = await stdout.waitFor("result");
      expect(result.requestId).toBe("i-crash");
      expect(result.payload).toMatchObject({
        status: "failed",
        error: {
          code: "EXECUTOR_CRASHED",
          category: "resource",
          retryable: true,
        },
      });
      expect((result.payload as { error: { message: string } }).error.message).toContain("boom");
      // 崩溃后进程仍存活，可继续处理下一帧
      await proc.write(frame("hello", "h-c2", {}));
      await expect(stdout.waitFor("hello")).resolves.toMatchObject({ requestId: "h-c2" });
    });
  });

  describe("storage 探测执行器：内存 ScopedStorage", () => {
    let proc: TransportProcess;
    const stdout = new EnvelopeCollector();

    beforeAll(async () => {
      const binding: CapabilityBinding = {
        descriptor: { ...echoExecutor.describe(), id: "test.storage.probe" },
        kind: "worker",
        module: TEST_MODULE,
        exportName: "storageProbeExecutor",
      };
      proc = await NodeBindingTransports.worker.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
      proc.onStdoutLine((line) => stdout.push(line));
    });

    afterAll(async () => {
      await proc.kill("force");
    });

    it("put/get 大产物往返 + putObject/getObject 同进程对象传递", async () => {
      await proc.write(frame("invoke", "i-store", invokePayload("test.storage.probe", { blobBase64: "aGVsbG8=", marker: "m-1" })));
      const result = await stdout.waitFor("result");
      expect(result.payload).toEqual({
        status: "succeeded",
        output: { byteSize: 5, markerRoundtrip: "m-1" },
        facts: [],
      });
    });
  });

  describe("cancel 协作取消", () => {
    let proc: TransportProcess;
    const stdout = new EnvelopeCollector();

    beforeAll(async () => {
      const binding: CapabilityBinding = {
        descriptor: { ...echoExecutor.describe(), id: "test.cancel" },
        kind: "worker",
        module: TEST_MODULE,
        exportName: "cancelAwareExecutor",
      };
      proc = await NodeBindingTransports.worker.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
      proc.onStdoutLine((line) => stdout.push(line));
    });

    afterAll(async () => {
      await proc.kill("force");
    });

    it("cancel 信封中止 AbortController，执行器返回 unknown(cancelled)", async () => {
      await proc.write(frame("invoke", "i-cancel", invokePayload("test.cancel", {})));
      await proc.write(frame("cancel", "i-cancel", {}));
      const result = await stdout.waitFor("result");
      expect(result.requestId).toBe("i-cancel");
      expect(result.payload).toMatchObject({ status: "unknown", reason: "cancelled" });
    });
  });
});

/* ---------- python 通道 ---------- */

const PYTHON_INLINE = `
import sys, json
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    env = json.loads(line)
    kind = env.get("kind")
    if kind == "hello":
        reply = {"protocolVersion": env.get("protocolVersion", "1"), "kind": "hello", "requestId": env.get("requestId", ""), "payload": {"role": "executor"}}
    elif kind == "invoke":
        p = env.get("payload") or {}
        reply = {"protocolVersion": env.get("protocolVersion", "1"), "kind": "result", "requestId": env.get("requestId", ""), "payload": {"status": "succeeded", "output": {"echo": p.get("input")}, "facts": []}}
    else:
        continue
    sys.stdout.write(json.dumps(reply) + "\\n")
    sys.stdout.flush()
`;

// python 不在环境里时跳过（CI/离线环境可能没有 python）
describe.skipIf(detectPython() === null)("python 通道（stdin/stdout 帧回显）", () => {
  const python = detectPython() as string;
  let proc: TransportProcess;
  const stdout = new EnvelopeCollector();

  beforeAll(async () => {
    const binding: CapabilityBinding = {
      descriptor: echoExecutor.describe(),
      kind: "python",
      command: [python, "-c", PYTHON_INLINE],
      transport: "stdio-jsonrpc",
    };
    proc = await NodeBindingTransports.python.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
    proc.onStdoutLine((line) => stdout.push(line));
  });

  afterAll(async () => {
    await proc.kill("force");
  });

  it("hello / invoke 帧流往返", async () => {
    await proc.write(frame("hello", "py-h", {}));
    const hello = await stdout.waitFor("hello");
    expect(hello.payload).toEqual({ role: "executor" });

    await proc.write(frame("invoke", "py-i", invokePayload("py.cap", { q: 7 })));
    const result = await stdout.waitFor("result");
    expect(result.requestId).toBe("py-i");
    expect(result.payload).toEqual({ status: "succeeded", output: { echo: { q: 7 } }, facts: [] });
  });
});

/* ---------- cli 通道 ---------- */

describe("cli 通道（占位符替换 + spawn）", () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), "adapters-node-cli-"));
  const fakeCli = join(REPO_ROOT, "packages", "adapters-node", "src", "test-helpers", "fake-cli.mjs");

  afterAll(() => {
    rmSync(artifactsDir, { recursive: true, force: true });
  });

  it("{{input}} / {{report}} / {{artifactsDir}} 整占位符替换为实际路径", async () => {
    // 内核负责把 input.json 写进 artifactsDir；本层只做替换与 spawn
    const inputPath = join(artifactsDir, "input.json");
    writeFileSync(inputPath, JSON.stringify({ model: "part.obj" }), "utf8");

    const binding = cliBinding(["node", fakeCli, "{{input}}", "{{report}}", "{{artifactsDir}}"]);
    const proc = await NodeBindingTransports.cli.launch(binding, makeRequest(binding.descriptor, {}), artifactsDir);
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => proc.onExit(resolve));
    const exitInfo = await exited;

    const report = JSON.parse(readFileSync(join(artifactsDir, "report.json"), "utf8")) as {
      status: string;
      inputPath: string;
      reportPath: string;
      artifactsDir: string;
      echoed: unknown;
    };
    expect(report.status).toBe("succeeded");
    expect(report.inputPath).toBe(inputPath);
    expect(report.reportPath).toBe(join(artifactsDir, "report.json"));
    expect(report.artifactsDir).toBe(artifactsDir);
    expect(report.echoed).toEqual({ model: "part.obj" });
    expect(exitInfo.code).toBe(0);
  });

  it("嵌入在更长参数中的占位符同样被替换（{{artifactsDir}}/report.json）", async () => {
    const inputPath = join(artifactsDir, "input.json");
    writeFileSync(inputPath, JSON.stringify({ model: "second.obj" }), "utf8");

    const binding = cliBinding(["node", fakeCli, "{{input}}", "{{artifactsDir}}/report.json", "{{artifactsDir}}"]);
    const proc = await NodeBindingTransports.cli.launch(binding, makeRequest(binding.descriptor, {}), artifactsDir);
    await new Promise<{ code: number | null; signal: string | null }>((resolve) => proc.onExit(resolve));

    const report = JSON.parse(readFileSync(join(artifactsDir, "report.json"), "utf8")) as { reportPath: string };
    // 替换只作用于占位符本身，占位符外的字面 "/" 原样保留
    expect(report.reportPath).toBe(`${artifactsDir}/report.json`);
  });
});

/* ---------- spawn 封装 ---------- */

describe("spawn 封装（共用）", () => {
  it("stdout 按行缓冲：半行拼接后整行回调，换行分隔多帧", async () => {
    // 子进程分三次、间隔写半行/整行，验证半行拼接；不用 process.exit，避免截断未刷盘的 stdout
    const script =
      "process.stdout.write('ab');setTimeout(function(){process.stdout.write('cd\\n');setTimeout(function(){process.stdout.write('ef\\n')},150)},150)";
    const binding = cliBinding(["node", "-e", script]);
    const proc = await NodeBindingTransports.cli.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
    const lines: string[] = [];
    proc.onStdoutLine((line) => lines.push(line));
    await new Promise<{ code: number | null; signal: string | null }>((resolve) => proc.onExit(resolve));
    expect(lines).toEqual(["abcd", "ef"]);
  });

  it("kill(force) 终止长驻进程并触发 onExit；之后 write 被拒绝", async () => {
    const binding = cliBinding(["node", "-e", "setInterval(function(){},1000)"]);
    const proc = await NodeBindingTransports.cli.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => proc.onExit(resolve));
    await new Promise((resolve) => setTimeout(resolve, 400)); // 等子进程起来
    await proc.kill("force");
    const exitInfo = await exited;
    expect(exitInfo.signal !== null || exitInfo.code !== 0).toBe(true);
    await expect(proc.write(frame("hello", "dead", {}))).rejects.toThrow(/stdin is closed|write after end|EPIPE/);
  });

  it("kill(graceful) 发 SIGTERM——Windows 上与 force 等价（TerminateProcess，无法捕获）", async () => {
    const binding = cliBinding(["node", "-e", "setInterval(function(){},1000)"]);
    const proc = await NodeBindingTransports.cli.launch(binding, makeRequest(binding.descriptor, {}), "/unused");
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => proc.onExit(resolve));
    await new Promise((resolve) => setTimeout(resolve, 400));
    await proc.kill("graceful");
    const exitInfo = await exited;
    expect(exitInfo.signal !== null || exitInfo.code !== 0).toBe(true);
  });
});
