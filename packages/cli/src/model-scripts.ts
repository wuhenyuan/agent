/**
 * FakeModelPort 脚本（V1 无真实 LLM 网关）：按 mesh workflow 三个 AgentNode 的
 * instructions 关键词路由（解读员/规划员/撰写员），产出契约形状的结构化输出。
 * 真实模型接入只需换 modelPorts["fake"] 的实现，其余不动（D8：LLM 可替换）。
 */
import {
  FakeModelPort,
  type FakeModelPortOptions,
  type FakeModelResponse,
  type FakeModelScript,
} from "@agent-platform/adapters-node";
import type { ModelPort, ModelRequest } from "@agent-platform/contracts";

function mention(request: ModelRequest, keyword: string): boolean {
  return request.messages.some((m) => m.content.includes(keyword));
}

/** 合法 FakeModelResponse（structuredOutput 已是过 schema 的对象） */
export function respondWith(obj: unknown): FakeModelResponse {
  return { content: JSON.stringify(obj), structuredOutput: obj, stopReason: "end_turn" };
}

const INTERPRET_OUTPUT = {
  summary: "检测链已完成：拓扑、自相交、Manifold 导入与布尔差的组合结论见证据项。",
  evidence_backed: ["全部结论以 run facts 为准，均为确定性算法产出。"],
  speculation: [],
  open_questions: [],
};

/** 快乐路径：解读/撰写给合规注解，规划给空计划（无缺口 → 不提议） */
export function meshAssessmentModelScripts(): FakeModelScript[] {
  return [
    { match: (req) => mention(req, "解读员"), respond: () => respondWith(INTERPRET_OUTPUT) },
    {
      match: (req) => mention(req, "规划员"),
      respond: () =>
        respondWith({
          rationale: "固定检测链已覆盖全部项目，未发现信息缺口，不提议补充检测。",
          steps: [],
        }),
    },
    {
      match: (req) => mention(req, "撰写员"),
      respond: () =>
        respondWith({
          summary: "模型通过全部确定性检测，未观察到需要说明的异常组合。",
          evidence_backed: ["检测项状态以确定性报告层为准。"],
          speculation: [],
          open_questions: [],
        }),
    },
  ];
}

export function newHappyPathModelPort(options?: FakeModelPortOptions): ModelPort {
  return new FakeModelPort(meshAssessmentModelScripts(), options);
}

/** A2 降级验收：无任何脚本 → 一切调用 unavailable */
export function newUnavailableModelPort(): ModelPort {
  return new FakeModelPort([]);
}

export type { FakeModelResponse };
