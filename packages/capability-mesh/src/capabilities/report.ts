/**
 * report.generate —— 确定性报告层（规范 §8.3 / §12.1）。
 * 产出 §8.3 确定性层全部字段：模型清单、逐检测项原始结果、缺陷计数、风险等级、
 * 失败/超时/未知状态如实呈现、检测版本表、generatedAt。
 * 不含任何 LLM 内容：分析层由内核 compose AgentNode 另行产出，此处只带占位标记。
 * output 即报告对象（内核/CLI 负责落盘）；事实 {key:"report", value:{版本表+计数}}。
 */
import type { CapabilityContext, CapabilityDescriptor, FactRecord } from "@agent-platform/contracts";
import { defineExecutor, inputObject, stringField } from "./base.js";
import type { RiskLevel, RiskReason } from "./risk-rules.js";

export const REPORT_GENERATE_ID = "report.generate";
export const REPORT_GENERATE_VERSION = "1.0.0";

export type DetectionStatus = "succeeded" | "unknown" | "failed" | "skipped";

export interface ReportDetection {
  capabilityId: string;
  version: string;
  subject: string;
  status: DetectionStatus;
  summary: string;
}

export interface ReportRisk {
  subject: string;
  level: RiskLevel;
  reasons: RiskReason[];
}

export interface ReportInput {
  runLabel: string;
  /** 实际评估的模型（V1 单模型：取扫描清单首个） */
  models: string[];
  /** 扫描到但未评估的模型清单（V1 单模型限制的诚实披露） */
  unevaluatedModels?: string[];
  detections: ReportDetection[];
  riskResults: ReportRisk[];
  generatedAt: string;
}

export interface DeterministicReport {
  schemaVersion: "1";
  runLabel: string;
  generatedAt: string;
  models: string[];
  modelCount: number;
  /** 扫描到但未评估的模型清单（无则不出现） */
  unevaluatedModels?: string[];
  /** 逐检测项原始结果（原样呈现，不做加工） */
  detections: ReportDetection[];
  statusCounts: Record<DetectionStatus, number>;
  /** 失败/超时/未知/跳过的检测项，如实呈现 */
  unresolvedDetections: Array<ReportDetection & { status: Exclude<DetectionStatus, "succeeded"> }>;
  /** 缺陷计数：每个主体的命中规则数与风险等级（来自规则引擎结果，非 LLM 判断） */
  defectCounts: Array<{ subject: string; matchedRules: number; level: RiskLevel }>;
  risk: ReportRisk[];
  /** 全 run 汇总风险等级：取最高；无风险评估结果时为 unknown（不假装有结论） */
  overallRiskLevel: RiskLevel | "unknown";
  /** 检测版本表：实际执行过的 capabilityId + version + 执行次数 */
  capabilityVersions: Array<{ capabilityId: string; version: string; invocationCount: number }>;
  analysisLayer: {
    included: false;
    producer: "compose";
    note: string;
  };
}

const LEVEL_SEVERITY: Record<RiskLevel, number> = { low: 0, unknown: 1, medium: 2, high: 3 };

export const reportGenerateDescriptor: CapabilityDescriptor = {
  id: REPORT_GENERATE_ID,
  version: REPORT_GENERATE_VERSION,
  domain: "report",
  title: "确定性报告层生成",
  description:
    "聚合模型清单、逐检测项原始结果、缺陷计数、规则引擎风险等级、失败/超时/未知状态、" +
    "检测版本表与 generatedAt，产出确定性报告对象（§8.3 确定性层全部字段）。" +
    "不含任何 LLM 内容——分析层由内核 compose AgentNode 另行产出。纯计算，无 IO。",
  inputSchema: {
    type: "object",
    properties: {
      runLabel: { type: "string" },
      models: { type: "array", items: { type: "string" } },
      unevaluatedModels: { type: "array", items: { type: "string" } },
      detections: {
        type: "array",
        items: {
          type: "object",
          properties: {
            capabilityId: { type: "string" },
            version: { type: "string" },
            subject: { type: "string" },
            status: { enum: ["succeeded", "unknown", "failed", "skipped"] },
            summary: { type: "string" },
          },
          required: ["capabilityId", "version", "subject", "status", "summary"],
          additionalProperties: false,
        },
      },
      riskResults: {
        type: "array",
        items: {
          type: "object",
          properties: {
            subject: { type: "string" },
            level: { enum: ["low", "medium", "high", "unknown"] },
            reasons: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  ruleId: { type: "string" },
                  matched: { type: "boolean" },
                  weight: { type: "number", minimum: 0 },
                  message: { type: "string" },
                  indeterminate: { type: "boolean" },
                  evidence: { type: "object" },
                },
                required: ["ruleId", "matched", "weight", "evidence"],
                additionalProperties: false,
              },
            },
          },
          required: ["subject", "level", "reasons"],
          additionalProperties: false,
        },
      },
      generatedAt: { type: "string" },
    },
    required: ["runLabel", "models", "detections", "riskResults", "generatedAt"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      schemaVersion: { enum: ["1"] },
      runLabel: { type: "string" },
      generatedAt: { type: "string" },
      models: { type: "array", items: { type: "string" } },
      modelCount: { type: "number", minimum: 0 },
      unevaluatedModels: { type: "array", items: { type: "string" } },
      detections: { type: "array", items: { type: "object" } },
      statusCounts: { type: "object" },
      unresolvedDetections: { type: "array", items: { type: "object" } },
      defectCounts: { type: "array", items: { type: "object" } },
      risk: { type: "array", items: { type: "object" } },
      overallRiskLevel: { enum: ["low", "medium", "high", "unknown"] },
      capabilityVersions: { type: "array", items: { type: "object" } },
      analysisLayer: { type: "object" },
    },
    required: [
      "schemaVersion",
      "runLabel",
      "generatedAt",
      "models",
      "modelCount",
      "detections",
      "statusCounts",
      "unresolvedDetections",
      "defectCounts",
      "risk",
      "overallRiskLevel",
      "capabilityVersions",
      "analysisLayer",
    ],
    additionalProperties: false,
  },
  executionHints: {
    timeoutMs: 10_000,
    idempotent: true,
    sideEffects: [],
    costTier: "cheap",
    concurrency: "parallel",
  },
  stability: "stable",
};

export const reportGenerateExecutor = defineExecutor<ReportInput, DeterministicReport>(
  reportGenerateDescriptor,
  async (input, ctx) => {
    const args = inputObject(REPORT_GENERATE_ID, input);
    const runLabel = stringField(REPORT_GENERATE_ID, args, "runLabel");
    const generatedAt = stringField(REPORT_GENERATE_ID, args, "generatedAt");
    const models = stringArray(args.models, "models");
    const unevaluatedModels =
      args.unevaluatedModels === undefined
        ? undefined
        : stringArray(args.unevaluatedModels, "unevaluatedModels");
    const detections = detectionRows(args.detections);
    const riskResults = riskRows(args.riskResults);

    const statusCounts: Record<DetectionStatus, number> = {
      succeeded: 0,
      unknown: 0,
      failed: 0,
      skipped: 0,
    };
    for (const detection of detections) statusCounts[detection.status]++;

    const unresolvedDetections = detections
      .filter((d) => d.status !== "succeeded")
      .map((d) => ({ ...d, status: d.status as Exclude<DetectionStatus, "succeeded"> }));

    // 版本表：同 (capabilityId, version) 合并，统计执行次数；按 id+version 排序保证确定性
    const versionCounts = new Map<string, { capabilityId: string; version: string; invocationCount: number }>();
    for (const detection of detections) {
      const key = `${detection.capabilityId}@${detection.version}`;
      const existing = versionCounts.get(key);
      if (existing) existing.invocationCount++;
      else versionCounts.set(key, { capabilityId: detection.capabilityId, version: detection.version, invocationCount: 1 });
    }
    const capabilityVersions = [...versionCounts.values()].sort((a, b) =>
      `${a.capabilityId}@${a.version}` < `${b.capabilityId}@${b.version}` ? -1 : 1,
    );

    const defectCounts = riskResults.map((risk) => ({
      subject: risk.subject,
      matchedRules: risk.reasons.filter((reason) => reason.matched).length,
      level: risk.level,
    }));

    const overallRiskLevel = riskResults.length === 0
      ? "unknown"
      : riskResults.reduce<RiskLevel>(
          (acc, risk) => (LEVEL_SEVERITY[risk.level] > LEVEL_SEVERITY[acc] ? risk.level : acc),
          "low",
        );

    const report: DeterministicReport = {
      schemaVersion: "1",
      runLabel,
      generatedAt,
      models,
      modelCount: models.length,
      ...(unevaluatedModels !== undefined && unevaluatedModels.length > 0
        ? { unevaluatedModels }
        : {}),
      detections,
      statusCounts,
      unresolvedDetections,
      defectCounts,
      risk: riskResults,
      overallRiskLevel,
      capabilityVersions,
      analysisLayer: {
        included: false,
        producer: "compose",
        note: "分析层（问题解释/风险关联/可能影响/未定结论/后续建议）由内核 compose AgentNode 另行产出，不属确定性层",
      },
    };

    const facts: FactRecord[] = [
      {
        subject: runLabel,
        key: "report",
        value: {
          capabilityVersions: capabilityVersions.map((v) => ({ capabilityId: v.capabilityId, version: v.version })),
          capabilityVersionCount: capabilityVersions.length,
          modelCount: models.length,
          detectionCount: detections.length,
          statusCounts,
        },
        evidence: { schemaVersion: report.schemaVersion, capabilityVersion: REPORT_GENERATE_VERSION },
      },
    ];

    return { status: "succeeded", output: report, facts };
  },
);

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(`report.generate: ${field} 必须是字符串数组`);
  return value.map((entry) => {
    if (typeof entry !== "string") throw new Error(`report.generate: ${field} 项必须是字符串`);
    return entry;
  });
}

function detectionRows(value: unknown): ReportDetection[] {
  if (!Array.isArray(value)) throw new Error("report.generate: detections 必须是数组");
  return value.map((entry) => {
    if (entry === null || typeof entry !== "object") throw new Error("report.generate: detections 项必须是对象");
    const record = entry as Record<string, unknown>;
    for (const key of ["capabilityId", "version", "subject", "summary"]) {
      if (typeof record[key] !== "string") throw new Error(`report.generate: detections 项.${key} 必须是字符串`);
    }
    if (record.status !== "succeeded" && record.status !== "unknown" && record.status !== "failed" && record.status !== "skipped") {
      throw new Error("report.generate: detections 项.status 非法");
    }
    return {
      capabilityId: record.capabilityId as string,
      version: record.version as string,
      subject: record.subject as string,
      status: record.status,
      summary: record.summary as string,
    };
  });
}

function riskRows(value: unknown): ReportRisk[] {
  if (!Array.isArray(value)) throw new Error("report.generate: riskResults 必须是数组");
  return value.map((entry) => {
    if (entry === null || typeof entry !== "object") throw new Error("report.generate: riskResults 项必须是对象");
    const record = entry as Record<string, unknown>;
    if (typeof record.subject !== "string") throw new Error("report.generate: riskResults 项.subject 必须是字符串");
    if (record.level !== "low" && record.level !== "medium" && record.level !== "high" && record.level !== "unknown") {
      throw new Error("report.generate: riskResults 项.level 非法");
    }
    if (!Array.isArray(record.reasons)) throw new Error("report.generate: riskResults 项.reasons 必须是数组");
    const reasons: RiskReason[] = record.reasons.map((reason) => {
      if (reason === null || typeof reason !== "object") throw new Error("report.generate: reason 必须是对象");
      const r = reason as Record<string, unknown>;
      if (typeof r.ruleId !== "string" || typeof r.matched !== "boolean" || typeof r.weight !== "number") {
        throw new Error("report.generate: reason 字段非法");
      }
      if (r.evidence === null || typeof r.evidence !== "object") throw new Error("report.generate: reason.evidence 必须是对象");
      return {
        ruleId: r.ruleId,
        matched: r.matched,
        weight: r.weight,
        message: typeof r.message === "string" ? r.message : "",
        ...(r.indeterminate === true ? { indeterminate: true } : {}),
        evidence: r.evidence as RiskReason["evidence"],
      };
    });
    return { subject: record.subject, level: record.level, reasons };
  });
}
