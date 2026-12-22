/**
 * JSON 序列化边界 —— 持久化 / 落盘的所有 stringify/parse 集中在本模块（规范 §5.3 / D13）。
 * 跨边界只传输纯 JSON 数据；解析失败是明确错误，不做静默兜底。
 */

/** 序列化为 JSON 文本（JSONL 一行 / SQLite JSON 列共用） */
export function toJsonText(value: unknown): string {
  return JSON.stringify(value);
}

/** 从 JSON 文本解析；解析失败抛 SyntaxError（边界处不允许静默吞掉坏数据） */
export function fromJsonText<T>(text: string): T {
  return JSON.parse(text) as T;
}
