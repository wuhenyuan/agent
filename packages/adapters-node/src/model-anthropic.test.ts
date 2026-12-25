/**
 * AnthropicModelPort 单元测试（注入假 fetch，全离线）。
 * 覆盖：请求映射（system/tools/强制工具/鉴权头）、结构化输出解析、invalid_output 映射、
 * HTTP/网络/超时失败映射、usage 与 modelId 透传。
 */
import { describe, expect, it } from "vitest";
import type { ModelResponse } from "@agent-platform/contracts";
import { ModelPortError } from "@agent-platform/contracts";
import {
  AnthropicModelPort,
  resolveAnthropicOptions,
} from "./model-anthropic.js";

const SCHEMA = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function capturedFetch(status = 200, body?: unknown): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (body !== undefined) return jsonResponse(body, status);
    return jsonResponse({
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "hello" }],
      usage: { input_tokens: 11, output_tokens: 7 },
      stop_reason: "end_turn",
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** SSE 流式假 fetch：把事件数组编码为 text/event-stream 响应体 */
function sseFetch(events: unknown[]): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const body = events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("resolveAnthropicOptions", () => {
  it("环境变量作缺省、显式参数优先、baseUrl 无 scheme 时补 https", () => {
    const r1 = resolveAnthropicOptions(
      {},
      { ANTHROPIC_BASE_URL: "claude.jlcops.com", ANTHROPIC_AUTH_TOKEN: "t" },
    );
    expect(r1.baseUrl).toBe("https://claude.jlcops.com");
    expect(r1.authToken).toBe("t");
    const r2 = resolveAnthropicOptions(
      { baseUrl: "https://x.example", authToken: "a", apiKey: "b" },
      { ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" },
    );
    expect(r2.authToken).toBe("a"); // 显式参数优先
    expect(r2.apiKey).toBe("b");
  });
});

describe("AnthropicModelPort", () => {
  it("文本调用：请求映射正确，content/usage/modelId 透传，鉴权头为 Bearer", async () => {
    const { fetchImpl, calls } = capturedFetch();
    const port = new AnthropicModelPort({
      baseUrl: "gw.example.com",
      authToken: "tok",
      model: "claude-sonnet-5-5",
      fetchImpl,
    });
    const res = await port.generate({
      messages: [{ role: "user", content: "你好" }],
      systemPrompt: "你是评测助手",
      timeoutMs: 5000,
    });
    const init = calls[0]?.init as { headers: Record<string, string>; body: string };
    expect(calls[0]?.url).toBe("https://gw.example.com/v1/messages");
    expect(init.headers["authorization"]).toBe("Bearer tok");
    expect(init.headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body["model"]).toBe("claude-sonnet-5-5");
    expect(body["system"]).toBe("你是评测助手");
    expect(body["messages"]).toEqual([{ role: "user", content: "你好" }]);
    expect(res.content).toBe("hello");
    expect(res.usage).toEqual({ inputTokens: 11, outputTokens: 7 });
    expect(res.modelId).toBe("claude-sonnet-5-5");
    expect(res.stopReason).toBe("end_turn");
  });

  it("流式：SSE 解析 → thinking 增量产出，done 携带完整 ModelResponse（强制工具 + schema 预校验）", async () => {
    const { fetchImpl, calls } = sseFetch([
      { type: "message_start", message: { model: "glm-5.2", usage: { input_tokens: 20 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想一想" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "structured_output", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"summary":"流式完成"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 33 } },
      { type: "message_stop" },
    ]);
    const port = new AnthropicModelPort({
      baseUrl: "gw.example.com",
      authToken: "tok",
      model: "m",
      fetchImpl,
    });
    const got: Array<{ type: string; text?: string }> = [];
    let done: ModelResponse | undefined;
    for await (const evt of port.stream({ messages: [{ role: "user", content: "hi" }], structuredOutputSchema: SCHEMA, timeoutMs: 5000 })) {
      if (evt.type === "done") done = evt.response;
      else got.push({ type: evt.type, text: evt.text });
    }
    expect(got).toEqual([{ type: "thinking_delta", text: "想一想" }]);
    expect(done?.structuredOutput).toEqual({ summary: "流式完成" });
    expect(done?.usage).toEqual({ inputTokens: 20, outputTokens: 33 });
    expect(done?.stopReason).toBe("tool_use");
    expect(done?.modelId).toBe("glm-5.2");
    const body = JSON.parse((calls[0]?.init as { body: string }).body) as Record<string, unknown>;
    expect(body["stream"]).toBe(true);
  });

  it("结构化输出：合成强制工具 + tool_choice 锁定，tool_use.input 作为 structuredOutput", async () => {
    const body = {
      model: "m",
      content: [
        { type: "tool_use", name: "structured_output", input: { summary: "完成" } },
      ],
      usage: { input_tokens: 5, output_tokens: 5 },
      stop_reason: "tool_use",
    };
    const { fetchImpl, calls } = capturedFetch(200, body);
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    const res = await port.generate({
      messages: [{ role: "user", content: "解读" }],
      structuredOutputSchema: SCHEMA,
      timeoutMs: 5000,
    });
    const sentBody = JSON.parse((calls[0]?.init as { body: string }).body) as Record<string, unknown>;
    const tools = sentBody["tools"] as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]?.["name"]).toBe("structured_output");
    expect(tools[0]?.["input_schema"]).toEqual(SCHEMA);
    expect(sentBody["tool_choice"]).toEqual({ type: "tool", name: "structured_output" });
    expect(res.structuredOutput).toEqual({ summary: "完成" });
    expect(res.stopReason).toBe("tool_use");
  });

  it("强制工具未被调用但正文是合法 JSON 文本 → 回退解析并通过校验", async () => {
    const ok = { summary: "文本回退" };
    const { fetchImpl } = capturedFetch(200, {
      model: "m",
      content: [{ type: "text", text: "结论如下：\n```json\n" + JSON.stringify(ok) + "\n```\n以上。" }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    });
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    const res = await port.generate({
      messages: [{ role: "user", content: "x" }],
      structuredOutputSchema: SCHEMA,
      timeoutMs: 5000,
    });
    expect(res.structuredOutput).toEqual(ok);
  });

  it("强制工具未调用且文本 JSON 不符 schema → invalid_output 携带 validationErrors", async () => {
    const { fetchImpl } = capturedFetch(200, {
      model: "m",
      content: [{ type: "text", text: '{"summary":"ok","extra":1}' }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    });
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    try {
      await port.generate({
        messages: [{ role: "user", content: "x" }],
        structuredOutputSchema: SCHEMA,
        timeoutMs: 5000,
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as ModelPortError).kind).toBe("invalid_output");
      const detail = (err as ModelPortError).detail as { validationErrors?: unknown[] };
      expect(Array.isArray(detail.validationErrors)).toBe(true);
      expect(detail.validationErrors?.length).toBeGreaterThan(0);
    }
  });

  it("强制工具未被调用且正文非 JSON → invalid_output（原始口径保留）", async () => {
    const { fetchImpl } = capturedFetch(200, {
      model: "m",
      content: [{ type: "text", text: "我不用工具" }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    });
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    await expect(
      port.generate({
        messages: [{ role: "user", content: "x" }],
        structuredOutputSchema: SCHEMA,
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ kind: "invalid_output", name: "ModelPortError" });
  });

  it("HTTP 401 → config（配置类错误不当作临时不可用）；网络错误 → unavailable；AbortSignal 超时 → timeout", async () => {
    const { fetchImpl } = capturedFetch(401, { error: { message: "bad token" } });
    const port = new AnthropicModelPort({ authToken: "bad", fetchImpl });
    await expect(
      port.generate({ messages: [{ role: "user", content: "x" }], timeoutMs: 5000 }),
    ).rejects.toMatchObject({ kind: "config" });

    const failing = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const port2 = new AnthropicModelPort({ authToken: "t", fetchImpl: failing });
    await expect(
      port2.generate({ messages: [{ role: "user", content: "x" }], timeoutMs: 5000 }),
    ).rejects.toMatchObject({ kind: "unavailable" });

    const aborting = (async (_url: string | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const e = new Error("The operation was aborted due to timeout");
          e.name = "TimeoutError";
          reject(e);
        });
      });
    }) as unknown as typeof fetch;
    const port3 = new AnthropicModelPort({ authToken: "t", fetchImpl: aborting });
    await expect(
      port3.generate({ messages: [{ role: "user", content: "x" }], timeoutMs: 20 }),
    ).rejects.toMatchObject({ kind: "timeout" });
  });

  it("无任何鉴权配置 → 直接 unavailable（不发请求）", async () => {
    const { fetchImpl, calls } = capturedFetch();
    // 显式空 env：测试机可能真实配置了 ANTHROPIC_AUTH_TOKEN
    const port = new AnthropicModelPort({ fetchImpl, env: {} });
    await expect(
      port.generate({ messages: [{ role: "user", content: "x" }], timeoutMs: 1000 }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(calls).toHaveLength(0);
  });

  it("ModelPortError 类型化纪律：所有失败都是 ModelPortError 实例", async () => {
    const { fetchImpl } = capturedFetch(500, {});
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    try {
      await port.generate({ messages: [{ role: "user", content: "x" }], timeoutMs: 1000 });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelPortError);
    }
  });
});

describe("AnthropicModelPort 修复回归（预算/截断/错误分类/完整回喂）", () => {
  it("costBudget.maxTokens 限制请求 max_tokens；额度为 0 → budget 且不发请求", async () => {
    const { fetchImpl, calls } = capturedFetch();
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    await port.generate({
      messages: [{ role: "user", content: "x" }],
      timeoutMs: 5000,
      maxTokens: 5000,
      costBudget: { maxTokens: 100 },
    });
    const body = JSON.parse(String(calls[0]?.init.body)) as { max_tokens: number };
    expect(body.max_tokens).toBe(100);

    const { fetchImpl: fetch2, calls: calls2 } = capturedFetch();
    const port2 = new AnthropicModelPort({ authToken: "t", fetchImpl: fetch2 });
    await expect(
      port2.generate({
        messages: [{ role: "user", content: "x" }],
        timeoutMs: 5000,
        costBudget: { maxTokens: 0 },
      }),
    ).rejects.toMatchObject({ kind: "budget" });
    expect(calls2).toHaveLength(0);
  });

  it("结构化输出下 stop_reason=max_tokens → invalid_output（携带 usage 与完整正文）", async () => {
    const longText = "x".repeat(1500);
    const { fetchImpl } = capturedFetch(200, {
      model: "m",
      content: [{ type: "text", text: longText }],
      usage: { input_tokens: 30, output_tokens: 8192 },
      stop_reason: "max_tokens",
    });
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    const err = await port
      .generate({
        messages: [{ role: "user", content: "x" }],
        structuredOutputSchema: SCHEMA,
        timeoutMs: 5000,
      })
      .catch((e: unknown) => e) as ModelPortError;
    expect(err.kind).toBe("invalid_output");
    expect(err.detail).toMatchObject({
      raw: longText,
      usage: { inputTokens: 30, outputTokens: 8192 },
    });
  });

  it("200 但响应体为 HTML（非 JSON content-type）→ unavailable，而非 invalid_output", async () => {
    const fetchImpl = (async () =>
      new Response("<html>gateway</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    await expect(
      port.generate({ messages: [{ role: "user", content: "x" }], timeoutMs: 5000 }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("schema 预校验失败回喂完整模型正文（不截断）", async () => {
    const longText = `{"summary": 42, "pad": "${"y".repeat(1200)}"}`;
    const { fetchImpl } = capturedFetch(200, {
      model: "m",
      content: [{ type: "text", text: longText }],
      usage: { input_tokens: 10, output_tokens: 20 },
      stop_reason: "end_turn",
    });
    const port = new AnthropicModelPort({ authToken: "t", fetchImpl });
    const err = await port
      .generate({
        messages: [{ role: "user", content: "x" }],
        structuredOutputSchema: SCHEMA,
        timeoutMs: 5000,
      })
      .catch((e: unknown) => e) as ModelPortError;
    expect(err.kind).toBe("invalid_output");
    expect((err.detail as { raw: string }).raw).toBe(longText);
    expect((err.detail as { raw: string }).raw.length).toBeGreaterThan(1200);
  });
});
