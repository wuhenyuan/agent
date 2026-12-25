/**
 * 最小 JSON Schema 校验器（规范 §11：不引入 zod/ajv）。
 * 支持子集：type(string/number/boolean/object/array/null) / properties / required /
 * additionalProperties:false / items / enum / minimum / maximum / anyOf；
 * description/title 等注解关键字忽略；boolean schema（true/false）按 JSON Schema 语义处理。
 *
 * 归属契约层（纯函数、零依赖）：内核边界（§5.3）与适配器（ModelPort 结构化输出预检）共用
 * 同一实现，避免两份校验器语义漂移。
 * 失败返回带路径的错误数组（路径形如 "steps[0].capabilityId"，根为 "(root)"）。
 */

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

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    return (
      ka.length === kb.length &&
      ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
    );
  }
  return false;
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
        if (typeof req === "string" && !Object.hasOwn(obj, req)) {
          issues.push({
            path: joinKey(path, req),
            message: `missing required property "${req}"`,
          });
        }
      }
    }
    if (props !== undefined) {
      for (const [k, sub] of Object.entries(props)) {
        if (Object.hasOwn(obj, k)) issues.push(...validateJsonSchema(sub, obj[k], joinKey(path, k)));
      }
      if (s.additionalProperties === false) {
        for (const k of Object.keys(obj)) {
          if (!Object.hasOwn(props, k)) {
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
