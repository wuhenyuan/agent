/**
 * Observability 契约 —— 日志 / 指标 / Span（规范 §6.9）。
 * V1 落盘：控制台 + Storage + JSONL（由适配器实现 Sink）。
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  level: LogLevel;
  runId?: string;
  nodeId?: string;
  message: string;
  data?: Record<string, unknown>;
  timestamp: string;
}

export interface MetricRecord {
  name: string;
  value: number;
  tags?: Record<string, string>;
  timestamp: string;
}

export interface SpanRecord {
  spanId: string;
  parentSpanId?: string;
  runId: string;
  nodeId?: string;
  name: string;
  startedAt: string;
  endedAt?: string;
  outcome?: string;
  attributes?: Record<string, unknown>;
}

/** Observability 的落盘出口；内核采集，适配器落盘 */
export interface ObservabilitySink {
  writeLog(record: LogRecord): void;
  writeMetric(record: MetricRecord): void;
  writeSpan(record: SpanRecord): void;
}

/** 领域能力拿到的日志句柄（runId/nodeId 已绑定） */
export interface ScopedLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}
