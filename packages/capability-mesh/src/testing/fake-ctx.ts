/**
 * 测试用假 CapabilityContext：内存 storage、内存文件表 fs、即时 logger、
 * 无限 BudgetHandle、永不 abort 的 signal。单测直测 execute()，不走 worker 派发。
 */
import type {
  ArtifactMeta,
  ArtifactRef,
  BudgetHandle,
  BudgetSnapshot,
  CapabilityContext,
  FileStat,
  ScopedFileSystem,
  ScopedLogger,
  ScopedStorage,
} from "@agent-platform/contracts";

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/");
}

/** 内存 ScopedFileSystem：文件表 + 隐式目录；readDir 返回目录直接子项的名称 */
export class InMemoryFs implements ScopedFileSystem {
  readonly roots: readonly string[];
  readonly mode = "read";
  private readonly files = new Map<string, Uint8Array>();

  constructor(files: Record<string, Uint8Array | string>, roots: readonly string[] = ["/data"]) {
    this.roots = roots;
    for (const [path, content] of Object.entries(files)) {
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      this.files.set(normalizePath(path), bytes);
    }
  }

  async readFile(path: string): Promise<Uint8Array> {
    const file = this.files.get(normalizePath(path));
    if (file === undefined) {
      const error = new Error(`ENOENT: no such file: ${path}`);
      (error as NodeJS.ErrnoException).code = "ENOENT";
      throw error;
    }
    return file;
  }

  async readDir(path: string): Promise<string[]> {
    const dir = normalizePath(path).replace(/\/$/, "");
    const prefix = dir.length === 0 ? "" : `${dir}/`;
    const children = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.length === 0) continue;
      const firstSegment = rest.split("/")[0]!;
      children.add(firstSegment);
    }
    return [...children].sort();
  }

  async stat(path: string): Promise<FileStat> {
    const normalized = normalizePath(path);
    const file = this.files.get(normalized);
    if (file !== undefined) {
      return { size: file.byteLength, mtimeMs: 0, isDirectory: false };
    }
    const prefix = `${normalized}/`;
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) return { size: 0, mtimeMs: 0, isDirectory: true };
    }
    const error = new Error(`ENOENT: no such file or directory: ${path}`);
    (error as NodeJS.ErrnoException).code = "ENOENT";
    throw error;
  }
}

class InMemoryStorage implements ScopedStorage {
  readonly refs = new Map<string, ArtifactRef>();
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly objects = new Map<string, unknown>();

  async put(key: string, data: Uint8Array, meta: ArtifactMeta): Promise<ArtifactRef> {
    this.blobs.set(key, data);
    const ref: ArtifactRef = { storageKey: key, meta };
    this.refs.set(key, ref);
    return ref;
  }

  async get(ref: ArtifactRef): Promise<Uint8Array> {
    const blob = this.blobs.get(ref.storageKey);
    if (blob === undefined) throw new Error(`artifact 不存在: ${ref.storageKey}`);
    return blob;
  }

  putObject(key: string, value: unknown): void {
    this.objects.set(key, value);
  }

  getObject<T = unknown>(key: string): T | undefined {
    return this.objects.get(key) as T | undefined;
  }
}

const noopLogger: ScopedLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const unlimitedBudget: BudgetHandle = {
  snapshot(): BudgetSnapshot {
    return {};
  },
  charge(): void {
    // 无限预算
  },
  canAfford(): boolean {
    return true;
  },
};

export interface FakeContextOptions {
  runId?: string;
  nodeId?: string;
  fs?: ScopedFileSystem;
  signal?: AbortSignal;
  logger?: ScopedLogger;
  budget?: BudgetHandle;
}

export interface FakeContext extends CapabilityContext {
  /** 收集到的 emit 事件 */
  events: Array<{ type: string; payload: unknown }>;
  /** 收集到的进度上报 */
  progress: Array<{ percent?: number; message?: string }>;
}

export function makeFakeContext(options: FakeContextOptions = {}): FakeContext {
  const events: FakeContext["events"] = [];
  const progress: FakeContext["progress"] = [];
  return {
    runId: options.runId ?? "run-test",
    nodeId: options.nodeId ?? "node-test",
    signal: options.signal ?? new AbortController().signal,
    reportProgress: (p) => {
      progress.push(p);
    },
    emit: (event) => {
      events.push(event);
    },
    storage: new InMemoryStorage(),
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    logger: options.logger ?? noopLogger,
    budget: options.budget ?? unlimitedBudget,
    events,
    progress,
  };
}
