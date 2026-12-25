/**
 * Event 契约 —— 平台事件（规范 §6.7）。
 * V1 实现：进程内有序总线 + Storage 追加持久化；不引入外部消息中间件。
 */

export type PlatformEventType =
  | "run.started"
  | "run.planned"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "node.started"
  | "node.completed"
  | "node.skipped"
  | "capability.invoked"
  | "capability.progress"
  | "capability.completed"
  | "capability.failed"
  | "plan.proposed"
  | "plan.validated"
  | "plan.replayed"
  | "plan.rejected"
  | "model.invoked"
  | "model.completed"
  | "model.failed"
  | "policy.evaluated"
  | "policy.denied"
  | "budget.exceeded"
  | "execution.started"
  | "execution.progress"
  | "execution.completed"
  | "execution.failed"
  | "execution.cancelled";

export interface EventCause {
  eventId?: string;
  nodeId?: string;
}

export interface PlatformEvent<P = unknown> {
  eventId: string;
  runId: string;
  nodeId?: string;
  type: PlatformEventType;
  /** ISO 8601 */
  timestamp: string;
  payload: P;
  /** 因果链：trace 由 causedBy 天然构成（§6.9） */
  causedBy?: EventCause;
}

export type EventListener = (event: PlatformEvent) => void;

export interface EventBus {
  publish(event: PlatformEvent): void;
  /** 返回退订函数 */
  subscribe(listener: EventListener): () => void;
}
