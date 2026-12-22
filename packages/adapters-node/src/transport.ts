/**
 * BindingTransport 的 Node 实现（规范 §7 / §7.1 / §7.2）。
 * 适配器只负责进程 spawn 与原始行流；信封协议帧（hello/invoke/result 等）由内核的
 * ExecutionManager 解析（§7.1——"信封协议帧由内核解析，适配器只提供流"）。
 *
 * 三个通道共用一个 spawn 封装（stdout/stderr 按行缓冲，半行拼接后整行回调）：
 * - python：直接 spawn binding.command；
 * - cli：spawn 前把 command 里的 {{input}} / {{report}} / {{artifactsDir}} 占位符替换为实际路径；
 * - worker：spawn `node --import tsx <本包 worker-entry.ts> <module> <exportName>`，cwd=仓库根。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BindingTransport,
  InvocationRequest,
  TransportProcess,
} from "@agent-platform/contracts";
import type { CapabilityBinding } from "@agent-platform/contracts";

const THIS_FILE_DIR = dirname(fileURLToPath(import.meta.url)); // …/packages/adapters-node/src
const PACKAGE_DIR = resolve(THIS_FILE_DIR, ".."); // …/packages/adapters-node

/** 仓库根（worker 通道 spawn cwd）；由本包位置推导，与父进程 process.cwd() 无关 */
export const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");
/** worker 通道的通用 stdio 执行器（本包自带，内核不知道入口路径，§7 BindingTransport 注释） */
export const WORKER_ENTRY_PATH = join(THIS_FILE_DIR, "worker-entry.ts");

export interface NodeTransportOptions {
  /** 覆盖 worker 通道 spawn cwd（默认仓库根；binding.module 相对该目录解析） */
  repoRoot?: string;
}

/** cli 通道占位符替换（内核负责把 input.json 写入 artifactsDir，本层只做替换与 spawn） */
function substitutePlaceholders(arg: string, artifactsDir: string): string {
  return arg
    .replaceAll("{{artifactsDir}}", artifactsDir)
    .replaceAll("{{input}}", join(artifactsDir, "input.json"))
    .replaceAll("{{report}}", join(artifactsDir, "report.json"));
}

/** 按行读取流：UTF-8 跨 chunk 安全（StringDecoder），半行留在缓冲，整行（去 \r）回调；空行不投递 */
function attachLineReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): void {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  stream.on("data", (chunk: Buffer) => {
    pending += decoder.write(chunk);
    for (;;) {
      const nl = pending.indexOf("\n");
      if (nl < 0) break;
      const line = pending.slice(0, nl).replace(/\r$/, "");
      pending = pending.slice(nl + 1);
      if (line.trim().length > 0) onLine(line);
    }
  });
  stream.once("end", () => {
    // 进程结束时把残缺的最后一行（无换行符）也投递出去，避免半帧丢失
    pending += decoder.end();
    const tail = pending.replace(/\r$/, "");
    if (tail.trim().length > 0) onLine(tail);
  });
}

type ExitInfo = { code: number | null; signal: string | null };

class NodeTransportProcess implements TransportProcess {
  readonly pid: number;

  private readonly stdoutListeners: Array<(line: string) => void> = [];
  private readonly stderrListeners: Array<(line: string) => void> = [];
  private readonly exitListeners: Array<(info: ExitInfo) => void> = [];
  private readonly exitWaiters: Array<(info: ExitInfo) => void> = [];

  private exited = false;
  private exitInfo: ExitInfo = { code: null, signal: null };
  private spawnError: Error | undefined;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.pid = child.pid ?? -1;
    attachLineReader(child.stdout, (line) => {
      for (const l of this.stdoutListeners) l(line);
    });
    attachLineReader(child.stderr, (line) => {
      for (const l of this.stderrListeners) l(line);
    });
    // stdin 写入 EPIPE（进程已死）经 write() 的回调 rejection 上报，不让 error 事件炸掉宿主进程
    child.stdin.on("error", () => {});
    child.on("error", (err) => {
      // spawn 失败（ENOENT 等）：不会触发 exit，收敛为一次退出通知
      this.spawnError = err;
      this.settleExit();
    });
    child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      this.settleExit();
    });
  }

  write(line: string): Promise<void> {
    return new Promise((resolveWrite, reject) => {
      const stdin = this.child.stdin;
      if (this.exited || !stdin.writable) {
        reject(new Error(`transport process ${this.pid}: stdin is closed, cannot write frame`));
        return;
      }
      stdin.write(`${line}\n`, "utf8", (err) => {
        if (err !== undefined && err !== null) reject(err);
        else resolveWrite();
      });
    });
  }

  endInput(): void {
    this.child.stdin.end();
  }

  onStdoutLine(listener: (line: string) => void): void {
    this.stdoutListeners.push(listener);
  }

  onStderrLine(listener: (line: string) => void): void {
    this.stderrListeners.push(listener);
  }

  onExit(listener: (info: ExitInfo) => void): void {
    if (this.exited) listener(this.exitInfo);
    else this.exitListeners.push(listener);
  }

  /**
   * graceful = SIGTERM，force = SIGKILL。
   * Windows：Node 把两种信号都映射为 TerminateProcess，进程无法捕获、二者无差异，
   * 因此"优雅退出"实际靠协议 cancel 信封的协作语义（内核先发 cancel 再 kill）；
   * POSIX 下 SIGTERM 可被进程捕获用于清理。
   * 注：graceful 在 POSIX 上若进程捕获 SIGTERM 不退出会一直等，内核应按 §7.2
   * 宽限期后升级为 force。
   */
  async kill(mode: "graceful" | "force"): Promise<void> {
    if (this.exited) return;
    try {
      this.child.kill(mode === "graceful" ? "SIGTERM" : "SIGKILL");
    } catch {
      // 进程可能已退出（kill 对死进程抛错），等待收敛即可
    }
    if (this.spawnError !== undefined) return; // spawn 失败：无进程可等
    await new Promise<ExitInfo>((settle) => this.exitWaiters.push(settle));
  }

  private settleExit(): void {
    if (this.exited) return;
    this.exited = true;
    for (const l of this.exitListeners) l(this.exitInfo);
    for (const w of this.exitWaiters.splice(0)) w(this.exitInfo);
  }
}

function spawnTransport(argv: readonly string[], options: { cwd?: string }): TransportProcess {
  const [command, ...args] = argv;
  if (command === undefined || command.length === 0) {
    throw new Error("transport: spawn command must not be empty");
  }
  const child = spawn(command, args, {
    shell: false, // 参数逐个传递，不经 shell 解释（占位符路径含空格也安全）
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return new NodeTransportProcess(child);
}

function requireBindingKind<K extends CapabilityBinding["kind"]>(
  binding: CapabilityBinding,
  transportName: string,
  expected: K,
): Extract<CapabilityBinding, { kind: K }> {
  if (binding.kind !== expected) {
    throw new Error(`${transportName} transport: expected binding kind "${expected}", got "${binding.kind}"`);
  }
  return binding as Extract<CapabilityBinding, { kind: K }>;
}

function createPythonTransport(): BindingTransport {
  return {
    async launch(binding, _request: InvocationRequest, _artifactsDir: string) {
      const python = requireBindingKind(binding, "python", "python");
      // python 通道：binding.command 即最终 argv（readonly 数组拷贝后逐个传给 spawn）
      return spawnTransport([...python.command], {});
    },
  };
}

function createCliTransport(): BindingTransport {
  return {
    async launch(binding, _request: InvocationRequest, artifactsDir: string) {
      const cli = requireBindingKind(binding, "cli", "cli");
      const argv = cli.command.map((arg) => substitutePlaceholders(arg, artifactsDir));
      return spawnTransport(argv, {});
    },
  };
}

function createWorkerTransport(options: NodeTransportOptions): BindingTransport {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  return {
    async launch(binding, _request: InvocationRequest, _artifactsDir: string) {
      const worker = requireBindingKind(binding, "worker", "worker");
      // 入口脚本由适配器自带；cwd=仓库根：binding.module 相对它解析，tsx 也从根 node_modules 解析
      return spawnTransport(
        ["node", "--import", "tsx", WORKER_ENTRY_PATH, worker.module, worker.exportName],
        { cwd: repoRoot },
      );
    },
  };
}

export type NodeBindingTransportsMap = {
  python: BindingTransport;
  cli: BindingTransport;
  worker: BindingTransport;
};

export function createNodeBindingTransports(
  options: NodeTransportOptions = {},
): NodeBindingTransportsMap {
  return {
    python: createPythonTransport(),
    cli: createCliTransport(),
    worker: createWorkerTransport(options),
  };
}

/** 默认实例（组合根无特殊需求时直接注入） */
export const NodeBindingTransports: NodeBindingTransportsMap = createNodeBindingTransports();
