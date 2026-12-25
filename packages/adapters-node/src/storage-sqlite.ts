/**
 * StoragePort 的 SQLite 实现（规范 §6.6 / §7 / D12）。
 * node:sqlite 内置模块（零原生依赖），单文件库，也支持 ":memory:"。
 *
 * 表设计：
 * - runs   —— 标量列供 listRuns 查询，snapshot 列存完整 RunSnapshot JSON；saveRun 为 upsert（恢复场景反复保存）。
 * - events —— 自增 id 保证插入序（追加写）；listEvents 按 id 排序返回。
 * - facts / annotations / decisions —— 同 events 风格（自增 id + JSON 列）。
 *
 * JSON stringify/parse 边界集中在 json.ts（D13）；除 JSON 列外不序列化任何东西。
 */
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type {
  EventCause,
  PersistedAnnotation,
  PersistedDecision,
  PersistedFact,
  PlatformEvent,
  RunSnapshot,
  RunSummary,
  StoragePort,
} from "@agent-platform/contracts";
import { fromJsonText, toJsonText } from "./json.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id           TEXT PRIMARY KEY,
  workflow_id      TEXT NOT NULL,
  workflow_version TEXT NOT NULL,
  status           TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  snapshot         TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id  TEXT NOT NULL,
  run_id    TEXT NOT NULL,
  node_id   TEXT,
  type      TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  payload   TEXT NOT NULL,
  caused_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_run ON events (run_id, id);
CREATE TABLE IF NOT EXISTS facts (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id             TEXT NOT NULL,
  node_id            TEXT NOT NULL,
  capability_id      TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  subject            TEXT NOT NULL,
  key                TEXT NOT NULL,
  value              TEXT NOT NULL,
  evidence           TEXT NOT NULL,
  recorded_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_run ON facts (run_id, id);
CREATE TABLE IF NOT EXISTS annotations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL,
  node_id    TEXT NOT NULL,
  key        TEXT NOT NULL,
  content    TEXT NOT NULL,
  model_id   TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_annotations_run ON annotations (run_id, id);
CREATE TABLE IF NOT EXISTS decisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL,
  node_id    TEXT,
  kind       TEXT NOT NULL,
  detail     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_run ON decisions (run_id, id);
`;

/** 单行读取辅助：node:sqlite 返回 Record<string, SQLOutputValue>，在此统一收窄 */
function requireText(value: SQLOutputValue | undefined, column: string): string {
  if (typeof value !== "string") {
    throw new Error(`sqlite storage: column "${column}" expected TEXT, got ${value === null || value === undefined ? "NULL" : typeof value}`);
  }
  return value;
}

function optionalText(value: SQLOutputValue | undefined, column: string): string | undefined {
  return value === null || value === undefined ? undefined : requireText(value, column);
}

function requireJson<T>(value: SQLOutputValue | undefined, column: string): T {
  return fromJsonText<T>(requireText(value, column));
}

function optionalJson<T>(value: SQLOutputValue | undefined, column: string): T | undefined {
  return value === null || value === undefined ? undefined : requireJson<T>(value, column);
}

/** 可空列绑定：SQL 参数不接受 undefined，统一转 null */
function bindNullable(value: string | undefined): string | null {
  return value ?? null;
}

export class SqliteStoragePort implements StoragePort {
  readonly filePath: string;
  private readonly db: DatabaseSync;

  /** filePath 为任意路径（父目录需已存在）或 ":memory:" */
  constructor(filePath: string) {
    this.filePath = filePath;
    this.db = new DatabaseSync(filePath);
    this.db.exec(SCHEMA_SQL);
    // 旧库可能已有重复事实行：唯一索引创建失败时保持向后兼容（写入仍走事务内查询 upsert）
    try {
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_facts_unique ON facts (run_id, node_id, subject, key)",
      );
    } catch {
      // legacy duplicate rows: ignore
    }
  }

  /** 事务包装：批量追加要么全成功要么全回滚 */
  private inTransaction(fn: () => void): void {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  async appendEvent(event: PlatformEvent): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO events (event_id, run_id, node_id, type, timestamp, payload, caused_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.eventId,
        event.runId,
        bindNullable(event.nodeId),
        event.type,
        event.timestamp,
        toJsonText(event.payload),
        event.causedBy === undefined ? null : toJsonText(event.causedBy),
      );
  }

  async listEvents(runId: string): Promise<PlatformEvent[]> {
    const rows = this.db
      .prepare(
        "SELECT event_id, run_id, node_id, type, timestamp, payload, caused_by FROM events WHERE run_id = ? ORDER BY id ASC",
      )
      .all(runId);
    return rows.map((row) => ({
      eventId: requireText(row["event_id"], "event_id"),
      runId: requireText(row["run_id"], "run_id"),
      nodeId: optionalText(row["node_id"], "node_id"),
      type: requireText(row["type"], "type") as PlatformEvent["type"],
      timestamp: requireText(row["timestamp"], "timestamp"),
      payload: requireJson<unknown>(row["payload"], "payload"),
      causedBy: optionalJson<EventCause>(row["caused_by"], "caused_by"),
    }));
  }

  /** upsert：恢复场景同一 run 会反复保存 */
  async saveRun(snapshot: RunSnapshot): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO runs (run_id, workflow_id, workflow_version, status, created_at, updated_at, snapshot)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           workflow_id = excluded.workflow_id,
           workflow_version = excluded.workflow_version,
           status = excluded.status,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           snapshot = excluded.snapshot`,
      )
      .run(
        snapshot.runId,
        snapshot.workflowId,
        snapshot.workflowVersion,
        snapshot.status,
        snapshot.createdAt,
        snapshot.updatedAt,
        toJsonText(snapshot),
      );
  }

  async loadRun(runId: string): Promise<RunSnapshot | undefined> {
    const row = this.db.prepare("SELECT snapshot FROM runs WHERE run_id = ?").get(runId);
    if (row === undefined) return undefined;
    return fromJsonText<RunSnapshot>(requireText(row["snapshot"], "snapshot"));
  }

  async listRuns(): Promise<RunSummary[]> {
    const rows = this.db
      .prepare(
        "SELECT run_id, workflow_id, workflow_version, status, created_at, updated_at FROM runs ORDER BY created_at ASC, rowid ASC",
      )
      .all();
    return rows.map((row) => ({
      runId: requireText(row["run_id"], "run_id"),
      workflowId: requireText(row["workflow_id"], "workflow_id"),
      workflowVersion: requireText(row["workflow_version"], "workflow_version"),
      status: requireText(row["status"], "status") as RunSummary["status"],
      createdAt: requireText(row["created_at"], "created_at"),
      updatedAt: requireText(row["updated_at"], "updated_at"),
    }));
  }

  async appendFacts(rows: PersistedFact[]): Promise<void> {
    if (rows.length === 0) return;
    const insert = this.db.prepare(
      `INSERT INTO facts (run_id, node_id, capability_id, capability_version, subject, key, value, evidence, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const update = this.db.prepare(
      `UPDATE facts SET capability_id = ?, capability_version = ?, value = ?, evidence = ?, recorded_at = ?
       WHERE run_id = ? AND node_id = ? AND subject = ? AND key = ?`,
    );
    const exists = this.db.prepare(
      `SELECT id FROM facts WHERE run_id = ? AND node_id = ? AND subject = ? AND key = ?`,
    );
    this.inTransaction(() => {
      for (const row of rows) {
        const value = toJsonText(row.value);
        const evidence = toJsonText(row.evidence ?? {});
        // 幂等 upsert：崩溃恢复重跑同一节点不会产生重复事实（无唯一索引的旧库同样生效）
        if (exists.get(row.runId, row.nodeId, row.subject, row.key) !== undefined) {
          update.run(
            row.capabilityId,
            row.capabilityVersion,
            value,
            evidence,
            row.recordedAt,
            row.runId,
            row.nodeId,
            row.subject,
            row.key,
          );
        } else {
          insert.run(
            row.runId,
            row.nodeId,
            row.capabilityId,
            row.capabilityVersion,
            row.subject,
            row.key,
            value,
            evidence,
            row.recordedAt,
          );
        }
      }
    });
  }

  async listFacts(runId: string): Promise<PersistedFact[]> {
    const rows = this.db
      .prepare(
        `SELECT run_id, node_id, capability_id, capability_version, subject, key, value, evidence, recorded_at
         FROM facts WHERE run_id = ? ORDER BY id ASC`,
      )
      .all(runId);
    return rows.map((row) => ({
      runId: requireText(row["run_id"], "run_id"),
      nodeId: requireText(row["node_id"], "node_id"),
      capabilityId: requireText(row["capability_id"], "capability_id"),
      capabilityVersion: requireText(row["capability_version"], "capability_version"),
      subject: requireText(row["subject"], "subject"),
      key: requireText(row["key"], "key"),
      value: requireJson<unknown>(row["value"], "value"),
      evidence: requireJson<Record<string, unknown>>(row["evidence"], "evidence"),
      recordedAt: requireText(row["recorded_at"], "recorded_at"),
    }));
  }

  async appendAnnotations(rows: PersistedAnnotation[]): Promise<void> {
    if (rows.length === 0) return;
    const statement = this.db.prepare(
      `INSERT INTO annotations (run_id, node_id, key, content, model_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.inTransaction(() => {
      for (const row of rows) {
        statement.run(
          row.runId,
          row.nodeId,
          row.key,
          toJsonText(row.content),
          bindNullable(row.modelId),
          row.createdAt,
        );
      }
    });
  }

  async listAnnotations(runId: string): Promise<PersistedAnnotation[]> {
    const rows = this.db
      .prepare(
        `SELECT run_id, node_id, key, content, model_id, created_at
         FROM annotations WHERE run_id = ? ORDER BY id ASC`,
      )
      .all(runId);
    return rows.map((row) => ({
      runId: requireText(row["run_id"], "run_id"),
      nodeId: requireText(row["node_id"], "node_id"),
      key: requireText(row["key"], "key"),
      content: requireJson<unknown>(row["content"], "content"),
      modelId: optionalText(row["model_id"], "model_id"),
      createdAt: requireText(row["created_at"], "created_at"),
    }));
  }

  async appendDecisions(rows: PersistedDecision[]): Promise<void> {
    if (rows.length === 0) return;
    const statement = this.db.prepare(
      `INSERT INTO decisions (run_id, node_id, kind, detail, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.inTransaction(() => {
      for (const row of rows) {
        statement.run(
          row.runId,
          bindNullable(row.nodeId),
          row.kind,
          toJsonText(row.detail ?? {}),
          row.createdAt,
        );
      }
    });
  }

  async listDecisions(runId: string): Promise<PersistedDecision[]> {
    const rows = this.db
      .prepare(
        `SELECT run_id, node_id, kind, detail, created_at
         FROM decisions WHERE run_id = ? ORDER BY id ASC`,
      )
      .all(runId);
    return rows.map((row) => ({
      runId: requireText(row["run_id"], "run_id"),
      nodeId: optionalText(row["node_id"], "node_id"),
      kind: requireText(row["kind"], "kind"),
      detail: requireJson<Record<string, unknown>>(row["detail"], "detail"),
      createdAt: requireText(row["created_at"], "created_at"),
    }));
  }

  /** 释放库句柄（StoragePort 之外的生命周期辅助，测试与组合根关闭时使用） */
  close(): void {
    this.db.close();
  }
}
