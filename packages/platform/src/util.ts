/**
 * 内核通用小工具（无外部依赖）。
 */

/** ISO 8601 时间戳；注入 clock 时用 clock，否则取系统时间 */
export function nowIso(clock?: () => string): string {
  return clock ? clock() : new Date().toISOString();
}

/** 结构化深度相等（枚举/分支/输出比较用） */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => k in bo && deepEqual(ao[k], bo[k]));
  }
  return false;
}

/**
 * 点路径取值；数组段用数字索引（如 "models.0.name"）。
 * 返回 found=false 表示路径不存在（与 value=undefined 区分）。
 */
export function getPath(
  value: unknown,
  path: string,
): { found: boolean; value: unknown } {
  if (path === "") return { found: true, value };
  let cur: unknown = value;
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        return { found: false, value: undefined };
      }
      cur = cur[idx];
    } else if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cur };
}

/**
 * JSON 往返：保证值可 JSON 序列化并剥除 undefined 字段。
 * 不可序列化（函数/循环/BigInt 等）时抛错——run.outputs 只允许可序列化值（§6.6 快照约束）。
 */
export function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

let idCounter = 0;

/** 进程内唯一 runId：workflow 前缀 + 时间 + 计数 + 随机尾巴 */
export function generateRunId(workflowId: string): string {
  idCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `run-${workflowId.replace(/[^A-Za-z0-9._-]/g, "_")}-${Date.now().toString(36)}-${idCounter.toString(36)}-${rand}`;
}

/** 短退避用 sleep；测试保持 <100ms */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** JSON.parse 失败返回 undefined（不抛错） */
export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
