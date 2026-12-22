/**
 * IPC 契约 —— 跨进程协议（规范 §7.1 / D13 / D14）。
 * 跨进程边界只传输本信封包裹的 JSON 数据；禁止传递 TS 对象、类实例、函数或共享引用。
 */
import type { CapabilityError, FactRecord } from "./capability.js";

/** 主版本；握手不一致直接拒绝（PROTOCOL_VERSION_MISMATCH） */
export const IPC_PROTOCOL_VERSION = "1";

export type IpcMessageKind =
  | "hello"
  | "invoke"
  | "progress"
  | "result"
  | "event"
  | "error"
  | "cancel"
  | "bye";

export interface IpcEnvelope<P = unknown> {
  protocolVersion: string;
  kind: IpcMessageKind;
  requestId: string;
  payload: P;
}

export interface IpcHello {
  role: "host" | "executor";
}

export interface IpcInvoke {
  capabilityId: string;
  input: unknown;
  timeoutMs: number;
  runId: string;
  nodeId: string;
  /**
   * 只读文件根目录（V1 约定）：宿主已在派发前过 Policy（G1/G3 域），
   * 子进程内据此构造只读围栏 fs；不做逐次 G3（简化，见规范 §7.1 注记）。
   */
  fsRoots?: readonly string[];
}

/** 与 CapabilityResult 对齐，但全部为纯 JSON 数据 */
export interface IpcResult {
  status: "succeeded" | "unknown" | "failed";
  output?: unknown;
  facts?: FactRecord[];
  reason?: string;
  partial?: unknown;
  error?: CapabilityError;
}

export interface IpcProgress {
  percent?: number;
  message?: string;
}

export const PROTOCOL_VERSION_MISMATCH = "PROTOCOL_VERSION_MISMATCH";
