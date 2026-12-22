/**
 * 最小 JSON Schema 校验器（规范 §11：内核内置，不引入 zod/ajv）。
 * 支持子集：type(string/number/boolean/object/array/null) / properties / required /
 * additionalProperties:false / items / enum / minimum / maximum / anyOf；
 * description/title 等注解关键字忽略；boolean schema（true/false）按 JSON Schema 语义处理。
 *
 * 这是 LLM 结构化输出与 Capability I/O 的唯一边界校验器（规范 §5.3：校验发生在内核边界处）。
 * 失败返回带路径的错误数组（路径形如 "steps[0].capabilityId"，根为 "(root)"）。
 */
import { deepEqual } from "./util.js";

export interface SchemaIssue {
  /** 点/括号路径；根为 "(root)" */
  path: string;
  message: string;
}

const SCALAR_TYPES = new Set(["string", "number", "boolean", "object", "array", "null"]);

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function joinKey(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

function joinIndex(base: string, i: number): string {
  return `${base}[${i}]`;
}

function asObject(schema: unknown): Record<string, unknown> | undefined {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  return schema as Record<string, unknown>;
}

export function validateJsonSchema(
  schema: unknown,
  value: unknown,
  path = "",
): SchemaIssue[] {
  // boolean schema：true = 恒通过；false = 恒拒绝
  if (schema === true) return [];
  if (schema === false) {
    return [{ path: path || "(root)", message: "schema false rejects any value" }];
  }
  const s = asObject(schema);
  if (s === undefined) return []; // undefined / null / 非对象 → 视为无约束（空 schema {} 同样放行一切）

  const here = path || "(root)";
  const issues: SchemaIssue[] = [];

  // anyOf：任一支通过即通过；全失败时合并各支错误（带支序号便于回喂修复）
  if (Array.isArray(s.anyOf)) {
    const branches = s.anyOf as unknown[];
    const allIssues: SchemaIssue[] = [];
    let matched = false;
    for (let i = 0; i < branches.length; i++) {
      const sub = validateJsonSchema(branches[i], value, path);
      if (sub.length === 0) {
        matched = true;
        break;
      }
      for (const issue of sub) {
        allIssues.push({ path: issue.path, message: `anyOf[${i}] ${issue.message}` });
      }
    }
    if (!matched) {
      if (allIssues.length > 0) return allIssues;
      return [{ path: here, message: "value does not match any anyOf branch" }];
    }
  }

  // type（字符串或字符串数组）
  if (typeof s.type === "string") {
    const t = s.type;
    if (!SCALAR_TYPES.has(t)) {
      issues.push({ path: here, message: `unsupported schema type "${t}"` });
    } else if (jsonTypeOf(value) !== t) {
      issues.push({
        path: here,
        message: `expected type "${t}", got "${jsonTypeOf(value)}"`,
      });
    }
  } else if (Array.isArray(s.type)) {
    const types = (s.type as unknown[]).filter(
      (t): t is string => typeof t === "string" && SCALAR_TYPES.has(t),
    );
    if (!types.some((t) => jsonTypeOf(value) === t)) {
      issues.push({
        path: here,
        message: `expected one of types [${types.join(", ")}], got "${jsonTypeOf(value)}"`,
      });
    }
  }

  // enum
  if (Array.isArray(s.enum) && !s.enum.some((v) => deepEqual(v, value))) {
    issues.push({
      path: here,
      message: `value ${JSON.stringify(value) ?? String(value)} does not match enum [${s.enum
        .map((v) => JSON.stringify(v))
        .join(", ")}]`,
    });
  }

  // minimum / maximum（仅数字）
  if (jsonTypeOf(value) === "number") {
    const n = value as number;
    if (typeof s.minimum === "number" && n < s.minimum) {
      issues.push({ path: here, message: `value ${n} is below minimum ${s.minimum}` });
    }
    if (typeof s.maximum === "number" && n > s.maximum) {
      issues.push({ path: here, message: `value ${n} is above maximum ${s.maximum}` });
    }
  }

  // array items
  if (jsonTypeOf(value) === "array" && s.items !== undefined) {
    (value as unknown[]).forEach((item, i) => {
      issues.push(...validateJsonSchema(s.items, item, joinIndex(path, i)));
    });
  }

  // object：properties / required / additionalProperties:false
  if (jsonTypeOf(value) === "object") {
    const obj = value as Record<string, unknown>;
    const props = asObject(s.properties);
    if (Array.isArray(s.required)) {
      for (const req of s.required as unknown[]) {
        if (typeof req === "string" && !(req in obj)) {
          issues.push({
            path: joinKey(path, req),
            message: `missing required property "${req}"`,
          });
        }
      }
    }
    if (props !== undefined) {
      for (const [k, sub] of Object.entries(props)) {
        if (k in obj) issues.push(...validateJsonSchema(sub, obj[k], joinKey(path, k)));
      }
      if (s.additionalProperties === false) {
        for (const k of Object.keys(obj)) {
          if (!(k in props)) {
            issues.push({
              path: joinKey(path, k),
              message: `unexpected additional property "${k}" (additionalProperties: false)`,
            });
          }
        }
      }
    }
  }

  return issues;
}
