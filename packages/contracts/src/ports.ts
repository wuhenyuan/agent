/**
 * Infrastructure Ports 契约 —— 外部环境接口（规范 §7 / D3）。
 * 接口定义在契约层；具体 Adapter 在适配器包实现，经组合根装配注入。
 */
import type { ArtifactMeta, ArtifactRef } from "./artifact.js";
import type { PlatformEvent } from "./events.js";
import type {
  PersistedAnnotation,
  PersistedDecision,
  PersistedFact,
  RunSnapshot,
  RunSummary,
} from "./state.js";

/** 运行级存储句柄：能力间大产物传递走引用，不走内存/IPC（D14） */
export interface ScopedStorage {
  /** 大产物落盘并返回引用 */
  put(key: string, data: Uint8Array, meta: ArtifactMeta): Promise<ArtifactRef>;
  get(ref: ArtifactRef): Promise<Uint8Array>;
  /** 同进程内对象引用传递（不跨进程、不持久化） */
  putObject(key: string, value: unknown): void;
  getObject<T = unknown>(key: string): T | undefined;
}

export interface FileStat {
  size: number;
  mtimeMs: number;
  isDirectory: boolean;
}

/**
 * 范围化文件访问句柄：根目录钉死、路径规范化防逃逸。
 * 内核负责每次访问过 Policy（G3）后委托底层 FilesystemPort 执行真实 IO。
 */
export interface ScopedFileSystem {
  readonly roots: readonly string[];
  readonly mode: "read" | "read-write";
  readFile(path: string): Promise<Uint8Array>;
  readDir(path: string): Promise<string[]>;
  stat(path: string): Promise<FileStat>;
}

export interface FilesystemPort {
  createScope(roots: readonly string[], mode: "read" | "read-write"): ScopedFileSystem;
}

/** 持久化端口：run 快照 / 事件追加 / facts / annotations / decisions（D12） */
export interface StoragePort {
  appendEvent(event: PlatformEvent): Promise<void>;
  listEvents(runId: string): Promise<PlatformEvent[]>;
  saveRun(snapshot: RunSnapshot): Promise<void>;
  loadRun(runId: string): Promise<RunSnapshot | undefined>;
  listRuns(): Promise<RunSummary[]>;
  appendFacts(rows: PersistedFact[]): Promise<void>;
  appendAnnotations(rows: PersistedAnnotation[]): Promise<void>;
  appendDecisions(rows: PersistedDecision[]): Promise<void>;
  listFacts(runId: string): Promise<PersistedFact[]>;
  listAnnotations(runId: string): Promise<PersistedAnnotation[]>;
  /** 恢复时回读历史决策（plan.accepted 重放 / outcome.decisions 完整性） */
  listDecisions(runId: string): Promise<PersistedDecision[]>;
}
