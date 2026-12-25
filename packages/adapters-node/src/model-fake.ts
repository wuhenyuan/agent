/**
 * FakeModelPort —— ModelPort 的测试替身（规范 §6.4）。
 * 按脚本数组顺序匹配请求；respond 返回 ModelResponse（可省略 usage/modelId/stopReason，
 * 由本 Port 填默认值）或 ModelPortError（原样抛出）。
 * 纪律：本 Port 是 Adapter，一切失败都以 ModelPortError 类型化抛出，禁止裸抛（§6.4）。
 */
import {
  ModelPortError,
  type ModelPort,
  type SchemaIssue,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelUsage,
} from "@agent-platform/contracts";

/** respond 允许省略 usage / modelId / stopReason，缺省由 FakeModelPort 填充 */
export type FakeModelResponse = Omit<ModelResponse, "usage" | "modelId" | "stopReason"> & {
  usage?: ModelUsage;
  modelId?: string;
  stopReason?: ModelResponse["stopReason"];
};

export interface FakeModelScript {
  /** 省略 match 视为匹配一切请求；按数组顺序取第一个匹配 */
  match?: (req: ModelRequest) => boolean;
  respond: (req: ModelRequest, callIndex: number) => FakeModelResponse | ModelPortError;
}

export interface FakeModelPortOptions {
  /** 自定义默认 usage：第 callIndex 次（0 基）调用返回多少 token；缺省线性递增 */
  usage?: (callIndex: number) => ModelUsage;
}

const DEFAULT_MODEL_ID = "fake-model";

function defaultUsage(callIndex: number): ModelUsage {
  return { inputTokens: 100 + callIndex * 10, outputTokens: 50 + callIndex * 10 };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class FakeModelPort implements ModelPort {
  readonly modelId: string = DEFAULT_MODEL_ID;
  /** 每次收到的 ModelRequest（供测试断言 prompt 内容） */
  readonly requests: ModelRequest[] = [];

  private callCount = 0;

  constructor(
    private readonly scripts: readonly FakeModelScript[],
    private readonly options: FakeModelPortOptions = {},
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const callIndex = this.callCount;
    this.callCount += 1;
    this.requests.push(request);

    const script = this.scripts.find((s) => s.match === undefined || s.match(request));
    if (script === undefined) {
      throw new ModelPortError(
        "unavailable",
        `${this.modelId}: no script matched request #${callIndex}`,
      );
    }

    let produced: FakeModelResponse | ModelPortError;
    try {
      produced = script.respond(request, callIndex);
    } catch (err) {
      if (err instanceof ModelPortError) throw err;
      // 脚本裸抛也必须类型化（§6.4 禁止裸抛）
      throw new ModelPortError("unavailable", `${this.modelId}: script threw: ${describeError(err)}`);
    }
    if (produced instanceof ModelPortError) throw produced;

    return {
      stopReason: "end_turn",
      ...produced,
      usage: produced.usage ?? this.options.usage?.(callIndex) ?? defaultUsage(callIndex),
      modelId: this.modelId,
    };
  }

  /** 流式契约：测试替身不产出增量，直接以 done 交付与 generate 相同的结果 */
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    yield { type: "done", response };
  }
}

/** structuredOutput 原样返回；content 为其 JSON 文本 */
export function fakeStructuredOutput(obj: unknown): FakeModelScript {
  return {
    respond: () => ({
      content: JSON.stringify(obj),
      structuredOutput: obj,
      stopReason: "end_turn",
    }),
  };
}

/** 注入服务不可用（走 §8.3 降级路径） */
export function failUnavailable(message?: string): FakeModelScript {
  return {
    respond: () =>
      new ModelPortError("unavailable", message ?? "fake-model: unavailable (injected failure)"),
  };
}

/** 注入超时 */
export function failTimeout(): FakeModelScript {
  return {
    respond: () => new ModelPortError("timeout", "fake-model: timeout (injected failure)"),
  };
}

/**
 * 第一次抛 invalid_output（携带 { raw, validationErrors }，供内核修复轮回喂，§6.4），
 * 第二次起返回合法响应（structuredOutput = validObj）。
 */
export function invalidThenValid(
  validObj: unknown,
  options?: { invalidRaw?: string; validationErrors?: Array<SchemaIssue | string> },
): FakeModelScript {
  let calls = 0;
  return {
    respond: () => {
      calls += 1;
      if (calls === 1) {
        return new ModelPortError(
          "invalid_output",
          "fake-model: structured output failed schema validation (injected)",
          {
            raw: options?.invalidRaw ?? '{"unexpected":',
            validationErrors:
              (options?.validationErrors ?? [
                "structuredOutput does not match schema (fake injected)",
              ]).map((issue) =>
                typeof issue === "string"
                  ? { path: "(root)", message: issue }
                  : issue,
              ),
          },
        );
      }
      return {
        content: JSON.stringify(validObj),
        structuredOutput: validObj,
        stopReason: "end_turn",
      };
    },
  };
}
