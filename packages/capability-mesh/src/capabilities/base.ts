/**
 * 能力实现公共底座：executor 工厂、输入防御校验、fs 守卫、模型装载。
 * 领域只依赖 contracts；所有 IO 经 ctx 注入的句柄完成（G3）。
 */
import type {
  CapabilityContext,
  CapabilityDescriptor,
  CapabilityExecutor,
  CapabilityResult,
  ScopedFileSystem,
} from "@agent-platform/contracts";
import { CapabilityFailure, toCapabilityError } from "../errors.js";
import { parseObj } from "../geometry/obj.js";
import { parseStl } from "../geometry/stl.js";
import type { Mesh } from "../geometry/mesh.js";

export type ModelFormat = "stl-binary" | "stl-ascii" | "obj";

export interface LoadedModel {
  mesh: Mesh;
  format: ModelFormat;
  /** 解析器声明的缺省单位 */
  unit: "mm";
}

/**
 * 带具体 I/O 泛型的 executor 视图：与 CapabilityExecutor 兼容（方法参数双变），
 * 同时让直测/调用方拿到类型化的 CapabilityResult<I/O>。
 */
export interface TypedCapabilityExecutor<I, O> extends CapabilityExecutor {
  execute(input: I, ctx: CapabilityContext): Promise<CapabilityResult<O>>;
}

/** executor 工厂：统一 describe/execute 形态与异常→failed 的边界转换 */
export function defineExecutor<I, O>(
  descriptor: CapabilityDescriptor,
  run: (input: I, ctx: CapabilityContext) => Promise<CapabilityResult<O>>,
): TypedCapabilityExecutor<I, O> {
  return {
    describe: () => descriptor,
    execute: async (input: unknown, ctx: CapabilityContext): Promise<CapabilityResult<O>> => {
      try {
        return await run(input as I, ctx);
      } catch (error) {
        return {
          status: "failed",
          error: toCapabilityError(error, {
            code: "EXECUTOR_ERROR",
            category: "permanent",
            retryable: false,
          }),
        };
      }
    },
  };
}

// ---------- 输入防御校验（wire 侧另有 JSON Schema 校验，这里是执行器自保） ----------

export function inputObject(capabilityId: string, input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new CapabilityFailure({
      code: "INVALID_INPUT",
      category: "permanent",
      retryable: false,
      message: `${capabilityId} 输入必须是对象`,
      detail: { input: typeof input },
    });
  }
  return input as Record<string, unknown>;
}

export function stringField(capabilityId: string, input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new CapabilityFailure({
      code: "INVALID_INPUT",
      category: "permanent",
      retryable: false,
      message: `${capabilityId} 输入字段 ${key} 必须是非空字符串`,
    });
  }
  return value;
}

export function optionalNumberField(
  capabilityId: string,
  input: Record<string, unknown>,
  key: string,
  fallback: number,
  minimum: number,
): number {
  const value = input[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
    throw new CapabilityFailure({
      code: "INVALID_INPUT",
      category: "permanent",
      retryable: false,
      message: `${capabilityId} 输入字段 ${key} 必须是 ≥ ${minimum} 的数字`,
    });
  }
  return value;
}

// ---------- fs 守卫与路径 ----------

/** ctx.fs 由内核按 Policy 注入；缺失即权限/装配问题（policy），不可重试 */
export function requireFs(ctx: CapabilityContext): ScopedFileSystem {
  const fs = ctx.fs;
  if (!fs) {
    throw new CapabilityFailure({
      code: "FS_UNAVAILABLE",
      category: "policy",
      retryable: false,
      message: "CapabilityContext 未注入 ScopedFileSystem（Policy 未授予文件访问）",
    });
  }
  return fs;
}

/** 以 "/" 连接（ScopedFileSystem 的路径约定为正斜杠；根路径尾部多余 "/" 去重） */
export function joinPath(dir: string, entry: string): string {
  const base = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  return base.length === 0 ? entry : `${base}/${entry}`;
}

// ---------- 模型装载（mesh.* 能力共用） ----------

function formatFromExtension(path: string): "stl" | "obj" | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".stl")) return "stl";
  if (lower.endsWith(".obj")) return "obj";
  return undefined;
}

export function isObjPath(path: string): boolean {
  return formatFromExtension(path) === "obj";
}

export async function loadModel(ctx: CapabilityContext, modelPath: string): Promise<LoadedModel> {
  const fs = requireFs(ctx);
  const kind = formatFromExtension(modelPath);
  if (kind === undefined) {
    throw new CapabilityFailure({
      code: "UNSUPPORTED_MODEL_FORMAT",
      category: "permanent",
      retryable: false,
      message: `不支持的模型格式（仅支持 .stl / .obj）：${modelPath}`,
    });
  }
  let data: Uint8Array;
  try {
    data = await fs.readFile(modelPath);
  } catch (error) {
    throw new CapabilityFailure({
      code: "MODEL_READ_FAILED",
      category: "permanent",
      retryable: false,
      message: `读取模型失败：${modelPath}`,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  if (kind === "stl") {
    const parsed = parseStl(data);
    return {
      mesh: parsed.mesh,
      format: parsed.format === "binary" ? "stl-binary" : "stl-ascii",
      unit: parsed.unit,
    };
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(data);
  const parsed = parseObj(text);
  return { mesh: parsed.mesh, format: "obj", unit: parsed.unit };
}
