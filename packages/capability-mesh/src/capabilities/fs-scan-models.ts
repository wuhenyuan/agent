/**
 * fs.scan_models —— 目录扫描建模资产清单（规范 §12.1）。
 * 经 ctx.fs（内核按 Policy 注入）递归枚举 .stl/.obj/.glb，产出文件清单 + 逐文件事实。
 * 事实：逐文件 {subject: path, key: "asset.discovered", value: {format, byteSize}, evidence: {scanRoot}}
 */
import type {
  CapabilityContext,
  CapabilityDescriptor,
  FactRecord,
} from "@agent-platform/contracts";
import { CapabilityFailure } from "../errors.js";
import {
  defineExecutor,
  inputObject,
  joinPath,
  requireFs,
  stringField,
} from "./base.js";

export const FS_SCAN_MODELS_ID = "fs.scan_models";
export const FS_SCAN_MODELS_VERSION = "1.0.0";

/** 防御上限：条目数 / 目录深度，超出即落 failed(resource)，绝不静默截断清单 */
const MAX_ENTRIES = 100_000;
const MAX_DEPTH = 32;

const SUPPORTED_EXTENSIONS: ReadonlyMap<string, "stl" | "obj" | "glb"> = new Map([
  [".stl", "stl"],
  [".obj", "obj"],
  [".glb", "glb"],
]);

export interface ScanModelsInput {
  root: string;
}

export interface ScannedModel {
  path: string;
  format: "stl" | "obj" | "glb";
  byteSize: number;
}

export interface ScanModelsOutput {
  models: ScannedModel[];
}

export const fsScanModelsDescriptor: CapabilityDescriptor = {
  id: FS_SCAN_MODELS_ID,
  version: FS_SCAN_MODELS_VERSION,
  domain: "fs",
  title: "目录扫描建模资产清单",
  description:
    "递归扫描一个目录，枚举 .stl/.obj/.glb 模型资产，返回 {models:[{path,format,byteSize}]}（按路径排序）。" +
    "需要 ctx.fs（Policy 授予的只读范围）。不解析文件内容，格式仅由扩展名判定。",
  inputSchema: {
    type: "object",
    properties: { root: { type: "string" } },
    required: ["root"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      models: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            format: { enum: ["stl", "obj", "glb"] },
            byteSize: { type: "number", minimum: 0 },
          },
          required: ["path", "format", "byteSize"],
          additionalProperties: false,
        },
      },
    },
    required: ["models"],
    additionalProperties: false,
  },
  executionHints: {
    timeoutMs: 15_000,
    idempotent: true,
    sideEffects: ["fs.read"],
    costTier: "cheap",
    concurrency: "parallel",
  },
  stability: "experimental",
};

export const fsScanModelsExecutor = defineExecutor<ScanModelsInput, ScanModelsOutput>(
  fsScanModelsDescriptor,
  async (input, ctx) => {
    const args = inputObject(FS_SCAN_MODELS_ID, input);
    const root = stringField(FS_SCAN_MODELS_ID, args, "root");
    const fs = requireFs(ctx);

    try {
      await fs.stat(root);
    } catch (error) {
      throw new CapabilityFailure({
        code: "FS_ROOT_NOT_FOUND",
        category: "permanent",
        retryable: false,
        message: `扫描根目录不可访问：${root}`,
        detail: error instanceof Error ? error.message : String(error),
      });
    }

    const models: ScannedModel[] = [];
    const facts: FactRecord[] = [];
    const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

    while (stack.length > 0) {
      const { dir, depth } = stack.pop()!;
      if (depth > MAX_DEPTH) {
        throw new CapabilityFailure({
          code: "SCAN_LIMIT_EXCEEDED",
          category: "resource",
          retryable: false,
          message: `目录深度超过 ${MAX_DEPTH}：${dir}`,
        });
      }
      let entries: string[];
      try {
        entries = await fs.readDir(dir);
      } catch (error) {
        // 单个目录不可读 → 跳过并告警，不中断整体扫描（清单仍如实产出）
        ctx.logger.warn("readDir 失败，跳过目录", { dir, error: String(error) });
        continue;
      }
      for (const entry of entries.slice().sort()) {
        if (models.length >= MAX_ENTRIES) {
          throw new CapabilityFailure({
            code: "SCAN_LIMIT_EXCEEDED",
            category: "resource",
            retryable: false,
            message: `扫描条目数超过 ${MAX_ENTRIES}，已停止`,
          });
        }
        const path = joinPath(dir, entry);
        let stat;
        try {
          stat = await fs.stat(path);
        } catch (error) {
          ctx.logger.warn("stat 失败，跳过条目", { path, error: String(error) });
          continue;
        }
        if (stat.isDirectory) {
          stack.push({ dir: path, depth: depth + 1 });
          continue;
        }
        const format = formatForEntry(entry);
        if (format === undefined) continue;
        const model: ScannedModel = { path, format, byteSize: stat.size };
        models.push(model);
        facts.push({
          subject: path,
          key: "asset.discovered",
          value: { format, byteSize: stat.size },
          evidence: { scanRoot: root },
        });
        ctx.emit({
          type: "mesh.asset.discovered",
          payload: { path, format, byteSize: stat.size, scanRoot: root },
        });
      }
    }

    models.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    ctx.reportProgress({ percent: 100, message: `发现 ${models.length} 个模型` });

    return { status: "succeeded", output: { models }, facts };
  },
);

function formatForEntry(entry: string): "stl" | "obj" | "glb" | undefined {
  const lower = entry.toLowerCase();
  if (lower.endsWith(".stl")) return "stl";
  if (lower.endsWith(".obj")) return "obj";
  if (lower.endsWith(".glb")) return "glb";
  return undefined;
}
