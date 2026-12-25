import { describe, expect, it } from "vitest";
import { ModelPortError, type ModelRequest } from "@agent-platform/contracts";
import {
  FakeModelPort,
  fakeStructuredOutput,
  failTimeout,
  failUnavailable,
  invalidThenValid,
} from "./model-fake.js";

function makeRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    messages: [{ role: "user", content: "评估 models 目录" }],
    timeoutMs: 1000,
    ...overrides,
  };
}

describe("FakeModelPort", () => {
  it("脚本按顺序匹配：第一个命中的生效", async () => {
    const model = new FakeModelPort([
      {
        match: (req) => req.messages.some((m) => m.content.includes("models")),
        respond: () => ({ content: "mesh plan" }),
      },
      { respond: () => ({ content: "fallback" }) },
    ]);
    const response = await model.generate(makeRequest());
    expect(response.content).toBe("mesh plan");
    expect(response.stopReason).toBe("end_turn");
    expect(response.modelId).toBe("fake-model");
  });

  it("无匹配脚本 → ModelPortError(unavailable)", async () => {
    const model = new FakeModelPort([
      { match: () => false, respond: () => ({ content: "never" }) },
    ]);
    await expect(model.generate(makeRequest())).rejects.toMatchObject({
      name: "ModelPortError",
      kind: "unavailable",
    });
  });

  it("失败注入：failUnavailable / failTimeout 按类型抛出", async () => {
    const model = new FakeModelPort([
      { ...failUnavailable("llm 网关离线"), match: (req) => req.messages[0]?.content === "first" },
      failTimeout(),
    ]);
    const first = await model
      .generate(makeRequest({ messages: [{ role: "user", content: "first" }] }))
      .catch((err: unknown) => err);
    expect(first).toBeInstanceOf(ModelPortError);
    expect((first as ModelPortError).kind).toBe("unavailable");
    expect((first as ModelPortError).message).toContain("llm 网关离线");
    const second = await model
      .generate(makeRequest({ messages: [{ role: "user", content: "second" }] }))
      .catch((err: unknown) => err);
    expect(second).toBeInstanceOf(ModelPortError);
    expect((second as ModelPortError).kind).toBe("timeout");
  });

  it("脚本裸抛也被类型化为 ModelPortError（禁止裸抛纪律）", async () => {
    const model = new FakeModelPort([
      {
        respond: () => {
          throw new Error("raw boom");
        },
      },
    ]);
    await expect(model.generate(makeRequest())).rejects.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("raw boom"),
    });
  });

  it("invalid → valid 序列：第一次 invalid_output 携带 {raw, validationErrors}，第二次合法", async () => {
    const valid = { annotation: "边界边较多", followUps: ["mesh.manifold.import_test"] };
    const model = new FakeModelPort([invalidThenValid(valid)]);

    const firstError = await model.generate(makeRequest()).catch((err: unknown) => err);
    expect(firstError).toBeInstanceOf(ModelPortError);
    const invalid = firstError as ModelPortError;
    expect(invalid.kind).toBe("invalid_output");
    expect(invalid.detail).toMatchObject({
      raw: expect.any(String),
      validationErrors: [{ path: "(root)", message: expect.any(String) }],
    });

    const second = await model.generate(makeRequest());
    expect(second.structuredOutput).toEqual(valid);
    expect(JSON.parse(second.content)).toEqual(valid);
  });

  it("invalidThenValid 支持自定义 raw / validationErrors", async () => {
    const model = new FakeModelPort([
      invalidThenValid({ ok: true }, { invalidRaw: "NOT_JSON", validationErrors: ["e1", "e2"] }),
    ]);
    const err = await model.generate(makeRequest()).catch((err: unknown) => err) as ModelPortError;
    expect(err.detail).toEqual({
      raw: "NOT_JSON",
      validationErrors: [
        { path: "(root)", message: "e1" },
        { path: "(root)", message: "e2" },
      ],
    });
  });

  it("fakeStructuredOutput 原样返回 structuredOutput", async () => {
    const obj = { risk: "medium", score: 3 };
    const model = new FakeModelPort([fakeStructuredOutput(obj)]);
    const response = await model.generate(
      makeRequest({ structuredOutputSchema: { type: "object" } }),
    );
    expect(response.structuredOutput).toBe(obj); // 原样（同一引用）
  });

  it("requests 记录每次 ModelRequest；usage 按 callIndex 递增", async () => {
    const model = new FakeModelPort([fakeStructuredOutput({ a: 1 })]);
    const r1 = makeRequest({ messages: [{ role: "user", content: "第一轮 prompt" }] });
    const r2 = makeRequest({ messages: [{ role: "user", content: "第二轮 prompt" }], temperature: 0.2 });
    await model.generate(r1);
    await model.generate(r2);
    expect(model.requests).toEqual([r1, r2]);
    expect(model.requests[0]?.messages[0]?.content).toContain("第一轮");

    const responses = [
      await model.generate(makeRequest()),
      await model.generate(makeRequest()),
      await model.generate(makeRequest()),
    ];
    // callIndex 跨脚本延续（本实例累计第 3/4/5 次调用）
    expect(responses[0]?.usage).toEqual({ inputTokens: 120, outputTokens: 70 });
    expect(responses[1]?.usage).toEqual({ inputTokens: 130, outputTokens: 80 });
    expect(responses[2]?.usage).toEqual({ inputTokens: 140, outputTokens: 90 });
  });

  it("usage 可通过 options 自定义", async () => {
    const model = new FakeModelPort([fakeStructuredOutput({})], {
      usage: (callIndex) => ({ inputTokens: 1000 + callIndex, outputTokens: 7 }),
    });
    const first = await model.generate(makeRequest());
    const second = await model.generate(makeRequest());
    expect(first.usage).toEqual({ inputTokens: 1000, outputTokens: 7 });
    expect(second.usage).toEqual({ inputTokens: 1001, outputTokens: 7 });
  });

  it("脚本提供的完整 ModelResponse 优先于默认值（modelId 仍固定）", async () => {
    const model = new FakeModelPort([
      {
        respond: () => ({
          content: "hi",
          stopReason: "max_tokens",
          usage: { inputTokens: 1, outputTokens: 2 },
          toolCalls: [{ name: "inspect_mesh_topology", arguments: {} }],
        }),
      },
    ]);
    const response = await model.generate(makeRequest());
    expect(response.stopReason).toBe("max_tokens");
    expect(response.usage).toEqual({ inputTokens: 1, outputTokens: 2 });
    expect(response.toolCalls).toHaveLength(1);
    expect(response.modelId).toBe("fake-model");
  });
});
