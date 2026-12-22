import { describe, expect, it } from "vitest";
import { validateJsonSchema } from "./schema.js";

describe("validateJsonSchema（最小 JSON Schema 校验器）", () => {
  it("type 校验：六种标量/容器类型", () => {
    expect(validateJsonSchema({ type: "string" }, "hi")).toEqual([]);
    expect(validateJsonSchema({ type: "number" }, 3.14)).toEqual([]);
    expect(validateJsonSchema({ type: "number" }, 3)).toEqual([]); // 整数也是 number
    expect(validateJsonSchema({ type: "boolean" }, true)).toEqual([]);
    expect(validateJsonSchema({ type: "null" }, null)).toEqual([]);
    expect(validateJsonSchema({ type: "object" }, { a: 1 })).toEqual([]);
    expect(validateJsonSchema({ type: "array" }, [1])).toEqual([]);

    expect(validateJsonSchema({ type: "string" }, 5).length).toBeGreaterThan(0);
    expect(validateJsonSchema({ type: "object" }, null).length).toBeGreaterThan(0); // null 不是 object
    expect(validateJsonSchema({ type: "number" }, "5").length).toBeGreaterThan(0);
    expect(validateJsonSchema({ type: "boolean" }, "true").length).toBeGreaterThan(0);
  });

  it("嵌套 properties 错误带完整路径", () => {
    const schema = {
      type: "object",
      properties: {
        user: {
          type: "object",
          properties: {
            name: { type: "string" },
            age: { type: "number" },
          },
          required: ["name", "age"],
        },
      },
      required: ["user"],
    };
    expect(validateJsonSchema(schema, { user: { name: "x", age: 1 } })).toEqual([]);
    // 两个错误并存：user.name 类型错误 + user.age 缺失（required 含 age）
    const issues = validateJsonSchema(schema, { user: { name: 42 } });
    expect(issues).toHaveLength(2);
    expect(issues.map((i) => i.path).sort()).toEqual(["user.age", "user.name"]);
    expect(issues.some((i) => i.message.includes("required"))).toBe(true);
  });

  it("根路径错误记为 (root)", () => {
    const issues = validateJsonSchema({ type: "string" }, 5);
    expect(issues[0]?.path).toBe("(root)");
  });

  it("required 缺失指向缺失属性的路径", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a", "b"],
    };
    const issues = validateJsonSchema(schema, { a: "x" });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe("b");
    expect(issues[0]?.message).toContain('required property "b"');
  });

  it("additionalProperties:false 拒绝未知键", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" } },
      additionalProperties: false,
    };
    expect(validateJsonSchema(schema, { a: "x" })).toEqual([]);
    const issues = validateJsonSchema(schema, { a: "x", extra: 1 });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe("extra");
  });

  it("数组 items 逐项校验，路径带下标", () => {
    const schema = {
      type: "array",
      items: {
        type: "object",
        properties: { capabilityId: { type: "string" } },
        required: ["capabilityId"],
        additionalProperties: false,
      },
    };
    expect(validateJsonSchema(schema, [{ capabilityId: "a" }, { capabilityId: "b" }])).toEqual([]);
    // 第 1 项 capabilityId 类型错误 → 恰好一条、路径 "[1].capabilityId"
    const issues = validateJsonSchema(schema, [{ capabilityId: "a" }, { capabilityId: 42 }]);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe("[1].capabilityId");
    // 缺失 required + 多余键 → 两条独立错误（缺 capabilityId + additionalProperties）
    const issues2 = validateJsonSchema(schema, [{ capabilityId: "a" }, { purpose: "x" }]);
    expect(issues2.map((i) => i.path).sort()).toEqual(["[1].capabilityId", "[1].purpose"]);
  });

  it("enum 匹配与拒绝", () => {
    const schema = { enum: ["stable", "experimental"] };
    expect(validateJsonSchema(schema, "stable")).toEqual([]);
    expect(validateJsonSchema(schema, "deprecated").length).toBeGreaterThan(0);
    // 结构化比较而非字符串比较
    expect(validateJsonSchema({ enum: [1, 2] }, 2)).toEqual([]);
    expect(validateJsonSchema({ enum: [true] }, "true").length).toBeGreaterThan(0);
  });

  it("minimum / maximum", () => {
    const schema = { type: "number", minimum: 1, maximum: 10 };
    expect(validateJsonSchema(schema, 1)).toEqual([]);
    expect(validateJsonSchema(schema, 10)).toEqual([]);
    expect(validateJsonSchema(schema, 0.5)[0]?.message).toContain("below minimum");
    expect(validateJsonSchema(schema, 11)[0]?.message).toContain("above maximum");
  });

  it("anyOf：任一支通过即通过", () => {
    const schema = {
      anyOf: [{ type: "string" }, { type: "number", minimum: 5 }],
    };
    expect(validateJsonSchema(schema, "hello")).toEqual([]);
    expect(validateJsonSchema(schema, 7)).toEqual([]);
    const issues = validateJsonSchema(schema, 2);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.some((i) => i.message.includes("anyOf[1]"))).toBe(true);
  });

  it("anyOf 与其余关键字交叉生效（标准语义）", () => {
    const schema = {
      type: "object",
      properties: { v: { anyOf: [{ type: "string" }, { type: "number" }] } },
      required: ["v"],
      additionalProperties: false,
    };
    expect(validateJsonSchema(schema, { v: "s" })).toEqual([]);
    expect(validateJsonSchema(schema, { v: 3 })).toEqual([]);
    expect(validateJsonSchema(schema, { v: true }).length).toBe(2); // anyOf + 类型
    expect(validateJsonSchema(schema, {}).length).toBe(1);
  });

  it("boolean schema：true 放行一切，false 拒绝一切", () => {
    expect(validateJsonSchema(true, { anything: [1, 2, 3] })).toEqual([]);
    expect(validateJsonSchema(false, null).length).toBe(1);
  });

  it("空 schema / 未约束 schema 放行一切", () => {
    expect(validateJsonSchema({}, { x: 1 })).toEqual([]);
    expect(validateJsonSchema(undefined, "x")).toEqual([]);
    // description/title 等注解关键字被忽略
    expect(
      validateJsonSchema({ type: "string", description: "d", title: "t" }, "x"),
    ).toEqual([]);
  });

  it("深度嵌套数组+对象路径（DetectionPlan 形态）", () => {
    const schema = {
      type: "object",
      properties: {
        rationale: { type: "string" },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              capabilityId: { type: "string" },
              input: {},
              purpose: { type: "string" },
            },
            required: ["capabilityId", "input", "purpose"],
            additionalProperties: false,
          },
        },
      },
      required: ["rationale", "steps"],
      additionalProperties: false,
    };
    const good = {
      rationale: "r",
      steps: [{ capabilityId: "a", input: { k: 1 }, purpose: "p" }],
    };
    expect(validateJsonSchema(schema, good)).toEqual([]);
    const bad = { rationale: 1, steps: [{ capabilityId: "a", purpose: "p" }] };
    const paths = validateJsonSchema(schema, bad).map((i) => i.path);
    expect(paths).toContain("rationale");
    expect(paths).toContain("steps[0].input");
    const bad2 = { rationale: "r", steps: [], extra: true };
    const paths2 = validateJsonSchema(schema, bad2).map((i) => i.path);
    expect(paths2).toContain("extra");
  });
});
