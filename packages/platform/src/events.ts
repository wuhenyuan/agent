/**
 * EventBus 实现（规范 §6.7）：进程内有序同步分发；订阅者按订阅顺序收到事件。
 * 持久化由调用方（WorkflowRuntime）在发布时经 StoragePort 追加写完成（D12）。
 */
import type {
  EventCause,
  EventBus,
  EventListener,
  PlatformEvent,
  PlatformEventType,
} from "@agent-platform/contracts";

export class InProcessEventBus implements EventBus {
  private readonly listeners = new Set<EventListener>();

  publish(event: PlatformEvent): void {
    // 迭代副本：订阅者在回调里退订不影响本轮分发
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export interface EventOptions {
  nodeId?: string;
  causedBy?: EventCause;
}

/**
 * 事件工厂：eventId = `${runId}#${seq}` —— runId 前缀 + run 内单调计数。
 * resume 时以该 run 已有事件数作为种子，避免恢复后撞号。
 */
export class EventFactory {
  private seq: number;

  constructor(
    readonly runId: string,
    private readonly clock: () => string,
    seedSeq = 0,
  ) {
    this.seq = seedSeq;
  }

  next(
    type: PlatformEventType,
    payload: unknown,
    opts?: EventOptions,
  ): PlatformEvent {
    this.seq += 1;
    const event: PlatformEvent = {
      eventId: `${this.runId}#${this.seq}`,
      runId: this.runId,
      type,
      timestamp: this.clock(),
      payload,
    };
    if (opts?.nodeId !== undefined) event.nodeId = opts.nodeId;
    if (opts?.causedBy !== undefined) event.causedBy = opts.causedBy;
    return event;
  }
}

/** 内核内部统一的发事件签名（发布 + 追加持久化） */
export type RunEventEmitter = (
  type: PlatformEventType,
  payload: unknown,
  opts?: { nodeId?: string },
) => Promise<void>;
