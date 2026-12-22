/**
 * 内核观测采集（规范 §6.9）：sink 存在时写 log/metric/span。
 * span 三层：run → node → capability/model；因果链由事件 causedBy 构成（span 侧用 parentSpanId 表达）。
 * 无 sink 时全部为空操作。
 */
import type {
  LogLevel,
  ObservabilitySink,
  PlatformEvent,
  SpanRecord,
} from "@agent-platform/contracts";

export class KernelObservability {
  private readonly openSpans = new Map<string, SpanRecord>();
  private leafSeq = 0;

  constructor(
    private readonly sink: ObservabilitySink | undefined,
    private readonly clock: () => string,
  ) {}

  beginRun(runId: string, workflowId: string): void {
    if (this.sink === undefined) return;
    this.openSpans.set(`run:${runId}`, {
      spanId: `run:${runId}`,
      runId,
      name: `workflow ${workflowId}`,
      startedAt: this.clock(),
    });
  }

  endRun(runId: string, outcome: string): void {
    this.close(`run:${runId}`, outcome);
  }

  beginNode(runId: string, nodeId: string): string {
    const spanId = `node:${runId}:${nodeId}`;
    if (this.sink === undefined) return spanId;
    if (!this.openSpans.has(spanId)) {
      this.openSpans.set(spanId, {
        spanId,
        parentSpanId: `run:${runId}`,
        runId,
        nodeId,
        name: `node ${nodeId}`,
        startedAt: this.clock(),
      });
    }
    return spanId;
  }

  endNode(runId: string, nodeId: string, outcome: string): void {
    this.close(`node:${runId}:${nodeId}`, outcome);
  }

  beginLeaf(
    runId: string,
    nodeId: string,
    kind: "capability" | "model",
    name: string,
  ): string {
    this.leafSeq += 1;
    const spanId = `leaf:${runId}:${nodeId}:${kind}:${this.leafSeq}`;
    if (this.sink === undefined) return spanId;
    this.openSpans.set(spanId, {
      spanId,
      parentSpanId: `node:${runId}:${nodeId}`,
      runId,
      nodeId,
      name: `${kind} ${name}`,
      startedAt: this.clock(),
    });
    return spanId;
  }

  endLeaf(
    spanId: string,
    outcome: string,
    attributes?: Record<string, unknown>,
  ): void {
    this.close(spanId, outcome, attributes);
  }

  private close(
    spanId: string,
    outcome: string,
    attributes?: Record<string, unknown>,
  ): void {
    const span = this.openSpans.get(spanId);
    this.openSpans.delete(spanId);
    if (span === undefined || this.sink === undefined) return;
    span.endedAt = this.clock();
    span.outcome = outcome;
    if (attributes !== undefined) span.attributes = attributes;
    this.sink.writeSpan(span);
  }

  log(
    level: LogLevel,
    runId: string | undefined,
    nodeId: string | undefined,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    this.sink?.writeLog({
      level,
      runId,
      nodeId,
      message,
      data,
      timestamp: this.clock(),
    });
  }

  metric(name: string, value: number, tags?: Record<string, string>): void {
    this.sink?.writeMetric({ name, value, tags, timestamp: this.clock() });
  }

  logEvent(event: PlatformEvent): void {
    this.log("info", event.runId, event.nodeId, `event ${event.type}`, {
      eventId: event.eventId,
      payload: event.payload,
    });
  }
}
