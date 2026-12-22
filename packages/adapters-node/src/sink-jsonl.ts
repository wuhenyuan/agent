/**
 * ObservabilitySink 的 JSONL 文件实现（规范 §6.9：V1 输出 = 控制台 + SQLite + JSONL 文件）。
 * writeLog / writeMetric / writeSpan 追加写到指定目录的 logs.jsonl / metrics.jsonl / spans.jsonl，
 * 每条记录一行 JSON。序列化边界走 json.ts。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  LogRecord,
  MetricRecord,
  ObservabilitySink,
  SpanRecord,
} from "@agent-platform/contracts";
import { toJsonText } from "./json.js";

export interface JsonlSinkOptions {
  /** 控制台镜像：日志按级别、指标与 span 一并打到 console */
  mirrorConsole?: boolean;
}

const LOG_FILES = {
  logs: "logs.jsonl",
  metrics: "metrics.jsonl",
  spans: "spans.jsonl",
} as const;

const LEVEL_TO_CONSOLE_METHOD: Record<LogRecord["level"], string> = {
  debug: "debug",
  info: "info",
  warn: "warn",
  error: "error",
};

export class JsonlObservabilitySink implements ObservabilitySink {
  readonly dir: string;
  private readonly mirrorConsole: boolean;

  constructor(dir: string, options: JsonlSinkOptions = {}) {
    this.dir = dir;
    this.mirrorConsole = options.mirrorConsole ?? false;
    try {
      mkdirSync(dir, { recursive: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `JsonlObservabilitySink: cannot create observability directory "${dir}": ${reason}`,
      );
    }
  }

  writeLog(record: LogRecord): void {
    this.append(LOG_FILES.logs, record);
    if (this.mirrorConsole) {
      // 调用时再从 console 取方法（而非模块加载时捕获），保证 console 替换/劫持（测试 spy、日志库接管）生效
      const consoleMethods = console as unknown as Record<string, (...args: unknown[]) => void>;
      const logger = consoleMethods[LEVEL_TO_CONSOLE_METHOD[record.level]] ?? console.log;
      const data = record.data === undefined ? "" : ` ${toJsonText(record.data)}`;
      logger(`[${record.level}]${contextTag(record.runId, record.nodeId)} ${record.message}${data}`);
    }
  }

  writeMetric(record: MetricRecord): void {
    this.append(LOG_FILES.metrics, record);
    if (this.mirrorConsole) {
      const tags = record.tags === undefined ? "" : ` ${toJsonText(record.tags)}`;
      console.log(`[metric] ${record.name}=${record.value}${tags}`);
    }
  }

  writeSpan(record: SpanRecord): void {
    this.append(LOG_FILES.spans, record);
    if (this.mirrorConsole) {
      console.log(`[span] ${record.name} outcome=${record.outcome ?? "n/a"}`);
    }
  }

  private append(file: string, record: unknown): void {
    appendFileSync(join(this.dir, file), `${toJsonText(record)}\n`, "utf8");
  }
}

function contextTag(runId: string | undefined, nodeId: string | undefined): string {
  if (runId === undefined && nodeId === undefined) return "";
  return ` [${runId ?? "-"}${nodeId === undefined ? "" : `/${nodeId}`}]`;
}
