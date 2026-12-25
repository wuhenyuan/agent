/**
 * Workflow Runtime 内存 e2e（inprocess 假能力，存储用 InMemoryStoragePort 测试替身）。
 * 覆盖：固定流程 / DecisionNode facts 分支 / PlanGate 校验链（有效、无效+修复轮、去重、G2 拒绝）/
 * LLM 不可用降级矩阵 / G1/G4 拒绝 / 审批 / 预算耗尽 / 去重 skip / transient+idempotent 重试 /
 * resume 恢复 / 输入输出边界 / 并行节点 / 协作取消 / 事件与审计。
 */
import { describe, expect, it } from "vitest";
import {
  ModelPortError,
} from "@agent-platform/contracts";
import type {
  CapabilityBinding,
  CapabilityContext,
  CapabilityDescriptor,
  CapabilityResult,
  ModelPort,
  ModelRequest,
  ModelResponse,
  PlatformEvent,
  PolicySet,
  WorkflowDefinition,
} from "@agent-platform/contracts";
import type { RunOutcome } from "./run-outcome.js";
import { createKernel } from "./kernel.js";
import { InMemoryStoragePort } from "./memory-storage.js";
import { CapabilityRegistryImpl } from "./registry.js";
import { sleep } from "./util.js";

// ---------------------------------------------------------------- 测试基建

function testDescriptor(id: string, over: Partial<CapabilityDescriptor> = {}): CapabilityDescriptor {
  return {
    id,
    version: "1.0.0",
    domain: "test",
    title: id,
    description: `${id} test capability`,
    // 缺省无约束 schema：测试能力常经 ref 接收标量/数组；schema 违例由显式用例覆盖
    inputSchema: {},
    outputSchema: {},
    executionHints: {
      timeoutMs: 200,
      idempotent: false,
      sideEffects: ["none"],
      costTier: "cheap",
      concurrency: "exclusive",
    },
    stability: "stable",
    // 测试能力默认允许被 LLM 计划引用（生产描述符缺省 fail-closed）
    allowInPlan: true,
    ...over,
  };
}

function makeCapability(
  id: string,
  execute: (input: unknown, ctx: CapabilityContext) => Promise<CapabilityResult<unknown>>,
  over: Partial<CapabilityDescriptor> = {},
): CapabilityBinding {
  const descriptor = testDescriptor(id, over);
  return {
    kind: "inprocess",
    descriptor,
    executor: { describe: () => descriptor, execute },
  };
}

/** 简单回显能力：把输入原样作为输出，并记录每次调用（seen 记 capabilityId + 输入） */
function echoCapability(id: string, seen: Array<{ id: string; input: unknown }>): CapabilityBinding {
  return makeCapability(id, async (input) => {
    seen.push({ id, input });
    return { status: "succeeded", output: { echo: input, from: id }, facts: [] };
  });
}

class FakeModelPort implements ModelPort {
  readonly calls: ModelRequest[] = [];
  constructor(
    private readonly respond: (call: number) => ModelResponse | Promise<ModelResponse>,
  ) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls.push(request);
    return await this.respond(this.calls.length);
  }
}

function modelResponse(structuredOutput: unknown, modelId = "fake-model"): ModelResponse {
  return {
    content: JSON.stringify(structuredOutput),
    structuredOutput,
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: "end_turn",
    modelId,
  };
}

type ApprovalFn = (req: { subject: unknown; reason: string }) => Promise<"approve" | "deny">;

function setup(opts: {
  bindings?: CapabilityBinding[];
  policy?: PolicySet;
  modelPorts?: Record<string, ModelPort>;
  approval?: ApprovalFn;
  onModelStreamDelta?: (delta: { node: string; kind: "thinking" | "text"; text: string }) => void;
}): {
  kernel: ReturnType<typeof createKernel>;
  storage: InMemoryStoragePort;
  events: PlatformEvent[];
} {
  const registry = new CapabilityRegistryImpl();
  for (const binding of opts.bindings ?? []) registry.register(binding);
  const storage = new InMemoryStoragePort();
  const events: PlatformEvent[] = [];
  const kernel = createKernel({
    registry,
    policy: opts.policy ?? { default: "allow", rules: [] },
    storage,
    modelPorts: opts.modelPorts ?? {},
    approval: opts.approval as never,
    onModelStreamDelta: opts.onModelStreamDelta,
  });
  kernel.bus.subscribe((e) => events.push(e));
  return { kernel, storage, events };
}

function errorPolicy(over: Partial<WorkflowDefinition["errorPolicy"]> = {}): WorkflowDefinition["errorPolicy"] {
  return { maxRetries: 0, backoffMs: 1, failFast: true, ...over };
}

function countEvents(events: PlatformEvent[], type: string): number {
  return events.filter((e) => e.type === type).length;
}

function eventErrorCode(events: PlatformEvent[], type: string): string | undefined {
  const event = events.find((e) => e.type === type);
  return (event?.payload as { error?: { code?: string } } | undefined)?.error?.code;
}

async function until(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met within timeout");
    await sleep(5);
  }
}

const INTERPRET_SCHEMA = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
};

// ---------------------------------------------------------------- 固定流程

describe("Workflow e2e：固定流程（inprocess 假能力）", () => {
  it("scan → report 线性跑通：输出/facts/事件/输入引用/能力上下文齐全", async () => {
    const seen: Array<{ input: unknown; ctx: CapabilityContext }> = [];
    const scan = makeCapability("t.scan", async (input, ctx) => {
      seen.push({ input, ctx });
      // 能力句柄：budget / storage / progress / 领域事件全部可用
      expect(ctx.budget.snapshot()).toBeDefined();
      ctx.storage.putObject("scratch", { n: 1 });
      expect(ctx.storage.getObject<{ n: number }>("scratch")?.n).toBe(1);
      ctx.reportProgress({ percent: 50, message: "halfway" });
      ctx.emit({ type: "model_scanned", payload: { file: "a.obj" } });
      return {
        status: "succeeded",
        output: { models: ["a.obj", "b.obj"] },
        facts: [{ subject: "dir", key: "model_count", value: 2, evidence: { method: "readdir" } }],
      };
    });
    const seenEcho: Array<{ id: string; input: unknown }> = [];
    const report = echoCapability("t.report", seenEcho);
    const { kernel, storage, events } = setup({ bindings: [scan, report] });

    const def: WorkflowDefinition = {
      id: "wf-fixed",
      version: "1.0.0",
      initialNode: "scan",
      nodes: {
        scan: {
          kind: "capability",
          capabilityRef: { id: "t.scan", versionRange: "*" },
          input: { type: "ref", path: "input.root" },
        },
        report: {
          kind: "capability",
          capabilityRef: { id: "t.report", versionRange: "*" },
          input: { type: "ref", path: "nodes.scan.output" },
        },
      },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(def, { root: "models" });

    expect(outcome.status).toBe("completed");
    expect(outcome.outputs.scan).toEqual({ models: ["a.obj", "b.obj"] });
    expect(outcome.outputs.report).toEqual({ echo: { models: ["a.obj", "b.obj"] }, from: "t.report" });
    // 输入引用 "input.root" 解析为顶层输入字段（内核扩展语法）
    expect(seen[0]?.input).toBe("models");
    expect(seenEcho[0]?.input).toEqual({ models: ["a.obj", "b.obj"] });
    // facts 持久化进 outcome 与 storage
    expect(outcome.facts).toHaveLength(1);
    expect(outcome.facts[0]?.key).toBe("model_count");
    expect(await storage.listFacts(outcome.runId)).toHaveLength(1);
    // capability 上下文事件（progress + 领域事件）都映射为 capability.progress
    expect(countEvents(events, "capability.progress")).toBe(2);
    // 事件族完整且 eventId = runId#单调计数
    const types = events.map((e) => e.type);
    expect(types).toContain("run.started");
    expect(types).toContain("run.planned");
    expect(types).toContain("run.completed");
    expect(types).toContain("node.started");
    expect(types).toContain("capability.invoked");
    expect(types).toContain("capability.completed");
    expect(types).toContain("policy.evaluated");
    expect(events[0]?.eventId).toBe(`${outcome.runId}#1`);
    expect(events[1]?.eventId).toBe(`${outcome.runId}#2`);
    for (const e of events) expect(e.runId).toBe(outcome.runId);
  });
});

// ---------------------------------------------------------------- DecisionNode

describe("Workflow e2e：DecisionNode 依 facts 分支", () => {
  function makeDef(): WorkflowDefinition {
    return {
      id: "wf-decision",
      version: "1.0.0",
      initialNode: "scan",
      nodes: {
        scan: {
          kind: "capability",
          capabilityRef: { id: "t.scan", versionRange: "*" },
          input: { type: "literal", value: {} },
        },
        branch: {
          kind: "decision",
          branches: [{ when: { factEquals: { key: "boundary_edges", value: 42 } }, to: "deep" }],
          else: "shallow",
        },
        deep: { kind: "capability", capabilityRef: { id: "t.deep", versionRange: "*" }, input: { type: "literal", value: {} } },
        deepJoin: { kind: "decision", branches: [], else: "report" },
        shallow: { kind: "capability", capabilityRef: { id: "t.shallow", versionRange: "*" }, input: { type: "literal", value: {} } },
        shallowJoin: { kind: "decision", branches: [], else: "report" },
        report: {
          kind: "capability",
          capabilityRef: { id: "t.report", versionRange: "*" },
          input: { type: "ref", path: "nodes.scan.output.models.0" },
        },
        consume: {
          kind: "capability",
          capabilityRef: { id: "t.consume", versionRange: "*" },
          input: { type: "ref", path: "facts:*#boundary_edges" },
        },
      },
      errorPolicy: errorPolicy(),
    };
  }

  function scanWith(edges: number): CapabilityBinding {
    return makeCapability("t.scan", async () => ({
      status: "succeeded",
      output: { models: ["a.obj", "b.obj"] },
      facts: [{ subject: "m1", key: "boundary_edges", value: edges, evidence: {} }],
    }));
  }

  it("fact 命中 → deep 分支执行、shallow 分支被跳过", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const deep = echoCapability("t.deep", seen);
    const report = echoCapability("t.report", seen);
    const consume = echoCapability("t.consume", seen);
    const { kernel, storage, events } = setup({
      bindings: [scanWith(42), deep, echoCapability("t.shallow", []), report, consume],
    });
    const outcome = await kernel.run(makeDef(), {});

    expect(outcome.status).toBe("completed");
    expect(seen.map((s) => s.id)).toEqual(["t.deep", "t.report", "t.consume"]);
    // facts ref → 匹配 FactRecord 的 value 列表（内核定义的返回形态）
    expect(seen[2]?.input).toEqual([42]);
    // 点路径取字段：report 拿到 models[0]
    expect(seen[1]?.input).toBe("a.obj");
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.shallow?.status).toBe("skipped");
    expect(snap?.nodeStates.deep?.status).toBe("succeeded");
    expect(events.some((e) => e.type === "node.skipped" && (e.payload as { reason?: string }).reason === "branch_not_taken")).toBe(true);
    expect(outcome.decisions.some((d) => d.kind === "branch.taken" && (d.detail as { to?: string }).to === "deep")).toBe(true);
  });

  it("fact 不命中 → else 分支（shallow），deep 被跳过", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const shallow = echoCapability("t.shallow", seen);
    const report = echoCapability("t.report", seen);
    const consume = echoCapability("t.consume", seen);
    const { kernel, storage } = setup({
      bindings: [scanWith(0), echoCapability("t.deep", []), shallow, report, consume],
    });
    const outcome = await kernel.run(makeDef(), {});
    expect(outcome.status).toBe("completed");
    expect(seen.map((s) => s.id)).toEqual(["t.shallow", "t.report", "t.consume"]);
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.deep?.status).toBe("skipped");
    expect(outcome.decisions.some((d) => d.kind === "branch.taken" && (d.detail as { to?: string }).to === "shallow")).toBe(true);
  });

  it("nodeStatusEquals 条件：unknown 节点路由到兜底分支（unknown 是一等终态）", async () => {
    const flaky = makeCapability("t.flaky", async () => ({
      status: "unknown",
      reason: "timeout",
      facts: [],
    }));
    const seen: Array<{ id: string; input: unknown }> = [];
    const fallback = echoCapability("t.fallback", seen);
    const { kernel, storage } = setup({ bindings: [flaky, fallback] });
    const def: WorkflowDefinition = {
      id: "wf-unknown",
      version: "1.0.0",
      initialNode: "check",
      nodes: {
        check: { kind: "capability", capabilityRef: { id: "t.flaky", versionRange: "*" }, input: { type: "literal", value: {} } },
        route: {
          kind: "decision",
          branches: [{ when: { nodeStatusEquals: { node: "check", status: "unknown" } }, to: "fallback" }],
          else: "fallback",
        },
        fallback: { kind: "capability", capabilityRef: { id: "t.fallback", versionRange: "*" }, input: { type: "literal", value: {} } },
      },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.check?.status).toBe("unknown");
    expect(snap?.nodeStates.check?.unknownReason).toBe("timeout");
    expect(seen).toHaveLength(1);
    expect(outcome.outputs.fallback).toBeDefined();
  });
});

// ---------------------------------------------------------------- PlanGate

describe("Workflow e2e：PlanGate 计划校验链", () => {
  const EXTRA_SCHEMA = {
    type: "object",
    properties: { label: { type: "string" } },
    required: ["label"],
    additionalProperties: false,
  };

  function gateDef(): WorkflowDefinition {
    return {
      id: "wf-gate",
      version: "1.0.0",
      initialNode: "detect",
      // 顺序语义：propose 位于 gate 与 afterSupplement/defaultBranch 之间的被跳过区间，
      // 由 gate 以完整 AgentNode 生命周期执行；线性控制流到达它时按终态跳过。
      nodes: {
        detect: { kind: "capability", capabilityRef: { id: "t.detect", versionRange: "*" }, input: { type: "literal", value: { kind: "base" } } },
        gate: {
          kind: "planGate",
          propose: "propose",
          maxSupplementRounds: 2,
          defaultBranch: "fallback",
          afterSupplement: "after",
        },
        propose: {
          kind: "agent",
          agentKind: "propose",
          modelRef: "main",
          instructions: "提议补充检测",
          degradation: "default_branch",
        },
        fallback: { kind: "capability", capabilityRef: { id: "t.fallback", versionRange: "*" }, input: { type: "literal", value: {} } },
        after: { kind: "capability", capabilityRef: { id: "t.after", versionRange: "*" }, input: { type: "literal", value: {} } },
      },
      errorPolicy: errorPolicy(),
    };
  }

  function gateSetup(port: ModelPort, policy?: PolicySet) {
    return setup({
      bindings: [
        echoCapability("t.detect", []),
        echoCapability("t.fallback", []),
        echoCapability("t.after", []),
        makeCapability("t.extra", async (input) => ({
          status: "succeeded",
          output: { extra: input },
          facts: [],
        }), { inputSchema: EXTRA_SCHEMA }),
      ],
      modelPorts: { main: port },
      policy,
    });
  }

  it("有效计划：plan.validated → 合成节点 gate.supplement.0 执行 → afterSupplement", async () => {
    const plan = { rationale: "需要补充", steps: [{ capabilityId: "t.extra", input: { label: "x" }, purpose: "补充检测" }] };
    const port = new FakeModelPort(() => modelResponse(plan));
    const { kernel, storage, events } = gateSetup(port);
    const outcome = await kernel.run(gateDef(), {});

    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(1);
    // 合成节点名 "<gate>.supplement.<i>"
    expect(outcome.outputs["gate.supplement.0"]).toEqual({ extra: { label: "x" } });
    expect(outcome.outputs.after).toBeDefined();
    expect(outcome.outputs.fallback).toBeUndefined();
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates["gate.supplement.0"]?.status).toBe("succeeded");
    expect(snap?.nodeStates.gate?.status).toBe("succeeded");
    expect(snap?.nodeStates.gate?.supplementRounds).toBe(1);
    expect(events.some((e) => e.type === "plan.proposed")).toBe(true);
    expect(events.some((e) => e.type === "plan.validated")).toBe(true);
    expect(outcome.decisions.some((d) => d.kind === "plan.accepted")).toBe(true);
    // 补充步骤先于 afterSupplement 节点执行
    const supplementInvoked = events.findIndex((e) => e.type === "capability.invoked" && (e.payload as { node?: string }).node === "gate.supplement.0");
    const afterStarted = events.findIndex((e) => e.type === "node.started" && (e.payload as { node?: string }).node === "after");
    expect(supplementInvoked).toBeGreaterThanOrEqual(0);
    expect(afterStarted).toBeGreaterThan(supplementInvoked);
    // propose 提示词里带已注册能力目录（LLM 只能引用已注册 capability）
    expect(port.calls[0]?.messages[0]?.content).toContain("t.extra");
  });

  it("无效计划：plan.rejected → 拒绝原因回喂一次修复轮 → 仍失败走 defaultBranch，run 不中断", async () => {
    const badPlan = { rationale: "r", steps: [{ capabilityId: "t.missing", input: {}, purpose: "p" }] };
    const port = new FakeModelPort(() => modelResponse(badPlan));
    const { kernel, events } = gateSetup(port);
    const outcome = await kernel.run(gateDef(), {});

    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(2); // 修复轮恰一次
    // 第二次调用的提示词带拒绝原因
    expect(port.calls[1]?.messages.at(-1)?.content).toContain("t.missing");
    expect(countEvents(events, "plan.rejected")).toBe(2);
    expect(outcome.decisions.some((d) => d.kind === "plan.rejected")).toBe(true);
    expect(outcome.decisions.some((d) => d.kind === "plan.rejected_after_repair")).toBe(true);
    expect(outcome.outputs.fallback).toBeDefined(); // defaultBranch
    expect(outcome.outputs["gate.supplement.0"]).toBeUndefined();
  });

  it("修复轮成功：第一次不符 step inputSchema，第二次通过 → 补充步骤执行", async () => {
    const bad = { rationale: "r", steps: [{ capabilityId: "t.extra", input: { label: 42 }, purpose: "p" }] };
    const good = { rationale: "r", steps: [{ capabilityId: "t.extra", input: { label: "ok" }, purpose: "p" }] };
    const port = new FakeModelPort((call) => modelResponse(call === 1 ? bad : good));
    const { kernel, storage } = gateSetup(port);
    const outcome = await kernel.run(gateDef(), {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(2);
    expect(outcome.outputs["gate.supplement.0"]).toEqual({ extra: { label: "ok" } });
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.gate?.supplementRounds).toBe(1);
  });

  it("计划步骤与已成功 capability+input 重复 → 去重拒绝（allowRetry 未声明）", async () => {
    // t.detect 已以 {kind:"base"} 成功执行；计划重复同 id+input
    const dupPlan = { rationale: "r", steps: [{ capabilityId: "t.detect", input: { kind: "base" }, purpose: "重复检测" }] };
    const port = new FakeModelPort(() => modelResponse(dupPlan));
    const { kernel, events } = gateSetup(port);
    const outcome = await kernel.run(gateDef(), {});
    expect(outcome.status).toBe("completed");
    expect(countEvents(events, "plan.rejected")).toBe(2);
    expect(JSON.stringify(events.filter((e) => e.type === "plan.rejected"))).toContain("duplicate of already-succeeded");
    expect(outcome.outputs.fallback).toBeDefined();
  });

  it("G2 拒绝：计划步骤被 policy deny → 计划被拒 → defaultBranch，补充能力零调用", async () => {
    const plan = { rationale: "r", steps: [{ capabilityId: "t.extra", input: { label: "x" }, purpose: "p" }] };
    const port = new FakeModelPort(() => modelResponse(plan));
    const { kernel, events } = gateSetup(port, {
      default: "allow",
      rules: [{ subject: { planAction: "t.extra" }, effect: "deny" }],
    });
    const outcome = await kernel.run(gateDef(), {});
    expect(outcome.status).toBe("completed");
    expect(countEvents(events, "policy.denied")).toBe(2); // 两轮各一次
    expect(JSON.stringify(events.filter((e) => e.type === "plan.rejected"))).toContain("denied by policy");
    expect(outcome.outputs.fallback).toBeDefined();
    // defaultBranch = 继续标准流程：detect + fallback + after 都执行；补充步骤（gate.supplement.*）零调用
    expect(countEvents(events, "capability.invoked")).toBe(3);
    expect(events.some((e) => e.type === "capability.invoked" && String((e.payload as { node?: string }).node).includes("supplement"))).toBe(false);
  });

  it("propose 节点 LLM 不可用 + degradation=default_branch → gate 走默认分支，run 不中断", async () => {
    const port = new FakeModelPort(() => {
      throw new ModelPortError("unavailable", "provider down");
    });
    const { kernel, events } = gateSetup(port);
    const outcome = await kernel.run(gateDef(), {});
    expect(outcome.status).toBe("completed");
    expect(outcome.outputs.fallback).toBeDefined();
    expect(outcome.decisions.some((d) => d.kind === "plan.degraded")).toBe(true);
    expect(events.some((e) => e.type === "model.failed")).toBe(true);
  });

  it("轮数耗尽（maxSupplementRounds=0）→ 直接 defaultBranch，不调用模型", async () => {
    const port = new FakeModelPort(() => modelResponse({ rationale: "r", steps: [] }));
    const { kernel } = gateSetup(port);
    const def = gateDef();
    const gate = def.nodes.gate;
    if (gate?.kind === "planGate") gate.maxSupplementRounds = 0;
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(0);
    expect(outcome.outputs.fallback).toBeDefined();
    expect(outcome.decisions.some((d) => d.kind === "plan.rounds_exhausted")).toBe(true);
  });
});

// ---------------------------------------------------------------- AgentNode：解读/降级矩阵

describe("Workflow e2e：LLM 降级矩阵与结构化输出", () => {
  function interpDef(degradation: "skip_with_marker" | "reject_run" | "default_branch"): WorkflowDefinition {
    return {
      id: "wf-agent",
      version: "1.0.0",
      initialNode: "detect",
      nodes: {
        detect: { kind: "capability", capabilityRef: { id: "t.detect", versionRange: "*" }, input: { type: "literal", value: {} } },
        interp: {
          kind: "agent",
          agentKind: "interpret",
          modelRef: "main",
          instructions: "解读检测事实",
          structuredOutputSchema: INTERPRET_SCHEMA,
          annotationKey: "interp",
          degradation,
        },
      },
      errorPolicy: errorPolicy(),
    };
  }

  function agentSetup(
    port: ModelPort,
    policy?: PolicySet,
    onModelStreamDelta?: (delta: { node: string; kind: "thinking" | "text"; text: string }) => void,
  ) {
    return setup({
      bindings: [makeCapability("t.detect", async () => ({
        status: "succeeded",
        output: { n: 1 },
        facts: [{ subject: "m", key: "k", value: 1, evidence: {} }],
      }))],
      modelPorts: { main: port },
      policy,
      onModelStreamDelta,
    });
  }

  it("正常 interpret：annotations 落盘带 modelId；usedModels 进快照；提示词带 facts", async () => {
    const port = new FakeModelPort(() => modelResponse({ summary: "一切正常" }));
    const { kernel, storage, events } = agentSetup(port);
    const outcome = await kernel.run(interpDef("skip_with_marker"), {});

    expect(outcome.status).toBe("completed");
    expect(outcome.annotations).toHaveLength(1);
    expect(outcome.annotations[0]?.key).toBe("interp");
    expect(outcome.annotations[0]?.content).toEqual({ summary: "一切正常" });
    expect(outcome.annotations[0]?.modelId).toBe("fake-model");
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.usedModels).toEqual(["fake-model"]);
    // interpret 提示词带 facts（JSON 化）与 annotations 通道
    expect(port.calls[0]?.messages[0]?.content).toContain('"key": "k"');
    expect(countEvents(events, "model.invoked")).toBe(1);
    expect(countEvents(events, "model.completed")).toBe(1);
  });

  it("invalid structured output：一次修复轮回喂后成功", async () => {
    const port = new FakeModelPort((call) =>
      modelResponse(call === 1 ? { summary: 42 } : { summary: "已修复" }),
    );
    const { kernel, events } = agentSetup(port);
    const outcome = await kernel.run(interpDef("skip_with_marker"), {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(2);
    expect(outcome.annotations[0]?.content).toEqual({ summary: "已修复" });
    expect(countEvents(events, "model.invoked")).toBe(2);
    expect(countEvents(events, "model.completed")).toBe(2);
  });

  it("adapter 抛 invalid_output 带 detail → 修复轮回喂原始回复与逐项校验错误", async () => {
    // 回归：内核 catch 必须取回 ModelPortError.detail（§6.4 精准回喂），
    // 否则修复轮 assistant 消息为空、错误只剩一行汇总，退化为原样重试。
    const port = new FakeModelPort((call) => {
      if (call === 1) {
        throw new ModelPortError("invalid_output", "structured output failed (1 issue(s))", {
          raw: '{"summary": 42',
          validationErrors: [{ path: "summary", message: "expected string" }],
        });
      }
      return modelResponse({ summary: "已修复" });
    });
    const { kernel } = agentSetup(port);
    const outcome = await kernel.run(interpDef("skip_with_marker"), {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(2);
    const repair = port.calls[1]?.messages ?? [];
    expect(repair).toHaveLength(3);
    expect(repair[1]?.content).toBe('{"summary": 42'); // assistant 消息 = 原始回复（唯一承载处）
    expect(repair[2]?.content).toContain("summary: expected string"); // 逐项校验错误
    expect(repair[2]?.content).not.toContain('{"summary": 42'); // 指令不再重复内嵌原始回复
  });

  it("流式：thinking/text 增量转发回调，done 结果正常落 annotation（不走 generate）", async () => {
    const deltas: Array<{ kind: string; text: string }> = [];
    let generateCalled = false;
    const streamingPort: ModelPort = {
      generate: () => {
        generateCalled = true;
        return Promise.reject(new Error("流式模式下不应走 generate"));
      },
      stream: async function* () {
        yield { type: "thinking_delta", text: "推理中" };
        yield { type: "text_delta", text: "部分文本" };
        yield { type: "done", response: modelResponse({ summary: "流式结果" }) };
      },
    };
    const { kernel } = agentSetup(streamingPort, undefined, (d) =>
      deltas.push({ kind: d.kind, text: d.text }),
    );
    const outcome = await kernel.run(interpDef("skip_with_marker"), {});
    expect(outcome.status).toBe("completed");
    expect(generateCalled).toBe(false);
    expect(deltas).toEqual([
      { kind: "thinking", text: "推理中" },
      { kind: "text", text: "部分文本" },
    ]);
    expect(outcome.annotations[0]?.content).toEqual({ summary: "流式结果" });
  });

  it("invalid structured output 且修复轮仍失败 → skip_with_marker 降级", async () => {
    const port = new FakeModelPort(() => modelResponse({ summary: 42 }));
    const { kernel, events } = agentSetup(port);
    const outcome = await kernel.run(interpDef("skip_with_marker"), {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(2); // 修复轮只一次
    expect((outcome.annotations[0]?.content as { degraded?: boolean }).degraded).toBe(true);
    expect(countEvents(events, "node.skipped")).toBe(1);
  });

  it("ModelPort unavailable + skip_with_marker → 带标记的空 annotation，run 正常完成", async () => {
    const port = new FakeModelPort(() => {
      throw new ModelPortError("unavailable", "down");
    });
    const { kernel, events } = agentSetup(port);
    const outcome = await kernel.run(interpDef("skip_with_marker"), {});
    expect(outcome.status).toBe("completed");
    expect(outcome.annotations).toHaveLength(1);
    expect((outcome.annotations[0]?.content as { degraded?: boolean }).degraded).toBe(true);
    expect((outcome.annotations[0]?.content as { marker?: string }).marker).toBe("llm_unavailable");
    expect(events.some((e) => e.type === "model.failed")).toBe(true);
    expect(events.some((e) => e.type === "node.skipped")).toBe(true);
  });

  it("ModelPort unavailable + reject_run → run 失败", async () => {
    const port = new FakeModelPort(() => {
      throw new ModelPortError("unavailable", "down");
    });
    const { kernel, events } = agentSetup(port);
    const outcome = await kernel.run(interpDef("reject_run"), {});
    expect(outcome.status).toBe("failed");
    expect(events.some((e) => e.type === "run.failed")).toBe(true);
  });

  it("G4 deny：model.call 被 policy 拒绝 → 降级 marker，模型零调用", async () => {
    const port = new FakeModelPort(() => modelResponse({ summary: "s" }));
    const { kernel, events } = agentSetup(port, {
      default: "allow",
      rules: [{ subject: { tool: "main" }, effect: "deny" }],
    });
    const outcome = await kernel.run(interpDef("skip_with_marker"), {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(0);
    expect(countEvents(events, "model.invoked")).toBe(0);
    expect(countEvents(events, "policy.denied")).toBe(1);
    expect((outcome.annotations[0]?.content as { degraded?: boolean }).degraded).toBe(true);
  });

  it("G4 预算耗尽：model_tokens 用完 → budget.exceeded → 第二个解读节点走预算降级", async () => {
    const port = new FakeModelPort(() => modelResponse({ summary: "s" }));
    const { kernel, events } = agentSetup(port);
    const def = interpDef("skip_with_marker");
    def.nodes.interp2 = {
      kind: "agent",
      agentKind: "interpret",
      modelRef: "main",
      instructions: "第二次解读",
      structuredOutputSchema: INTERPRET_SCHEMA,
      annotationKey: "interp2",
      degradation: "skip_with_marker",
    };
    def.budget = { maxModelTokens: 15 }; // 每次调用恰好耗尽（10+5）
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(1); // 第二次不再发起调用
    expect(events.some((e) => e.type === "budget.exceeded")).toBe(true);
    // 第一个 annotation 正常、第二个是降级 marker
    expect(outcome.annotations[0]?.key).toBe("interp");
    expect((outcome.annotations[1]?.content as { degraded?: boolean }).degraded).toBe(true);
  });
});

// ---------------------------------------------------------------- G1 / 审批 / 预算

describe("Workflow e2e：G1 / require_approval / 预算耗尽", () => {
  function singleNodeDef(id: string, capId: string, budget?: { maxCapabilityInvocations: number }): WorkflowDefinition {
    return {
      id,
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: capId, versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: errorPolicy(),
      budget,
    };
  }

  it("G1 deny：capability.dispatch 被拒 → run 失败，能力零调用", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel, events } = setup({
      bindings: [echoCapability("t.blocked", seen)],
      policy: { default: "allow", rules: [{ subject: { capability: "t.blocked" }, effect: "deny" }] },
    });
    const outcome = await kernel.run(singleNodeDef("wf-g1", "t.blocked"), {});
    expect(outcome.status).toBe("failed");
    expect(seen).toHaveLength(0);
    expect(countEvents(events, "policy.denied")).toBe(1);
    expect(countEvents(events, "capability.invoked")).toBe(0);
    expect(eventErrorCode(events, "capability.failed")).toBe("POLICY_DENIED");
  });

  it("require_approval：approve → waiting_approval 后继续执行完成", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel } = setup({
      bindings: [echoCapability("t.needs_ok", seen)],
      policy: { default: "allow", rules: [{ subject: { capability: "t.needs_ok" }, effect: "require_approval" }] },
      approval: async () => "approve",
    });
    const outcome = await kernel.run(singleNodeDef("wf-approve", "t.needs_ok"), {});
    expect(outcome.status).toBe("completed");
    expect(seen).toHaveLength(1);
    expect(outcome.decisions.some((d) => d.kind === "approval.granted")).toBe(true);
  });

  it("require_approval：deny → 按该次 policy 拒绝处理，run 失败；无 handler 默认 deny", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const cap = echoCapability("t.needs_ok", seen);
    const policy: PolicySet = { default: "allow", rules: [{ subject: { capability: "t.needs_ok" }, effect: "require_approval" }] };
    const denied = setup({ bindings: [cap], policy, approval: async () => "deny" });
    const outcome = await denied.kernel.run(singleNodeDef("wf-deny", "t.needs_ok"), {});
    expect(outcome.status).toBe("failed");
    expect(seen).toHaveLength(0);
    expect(outcome.decisions.some((d) => d.kind === "approval.denied")).toBe(true);

    const noHandler = setup({ bindings: [echoCapability("t.needs_ok", [])], policy });
    const outcome2 = await noHandler.kernel.run(singleNodeDef("wf-deny2", "t.needs_ok"), {});
    expect(outcome2.status).toBe("failed");
  });

  it("预算耗尽：maxCapabilityInvocations=1，第二个节点 BUDGET_EXCEEDED → run 失败", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const cap = echoCapability("t.echo", seen);
    const { kernel, events, storage } = setup({ bindings: [cap] });
    const def: WorkflowDefinition = {
      id: "wf-budget",
      version: "1.0.0",
      initialNode: "a",
      nodes: {
        a: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { i: 1 } } },
        b: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { i: 2 } } },
      },
      errorPolicy: errorPolicy(),
      budget: { maxCapabilityInvocations: 1 },
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("failed");
    expect(seen).toHaveLength(1);
    expect(events.some((e) => e.type === "budget.exceeded")).toBe(true);
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.b?.status).toBe("failed");
  });
});

// ---------------------------------------------------------------- 去重与重试

describe("Workflow e2e：去重与重试", () => {
  it("相同 capability+input 第二次执行 → skipped，输出复用首次结果", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel, storage, events } = setup({ bindings: [echoCapability("t.echo", seen)] });
    const def: WorkflowDefinition = {
      id: "wf-dedupe",
      version: "1.0.0",
      initialNode: "one",
      nodes: {
        one: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { x: 1 } } },
        two: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { x: 1 } } },
        three: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { x: 2 } } },
      },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    expect(seen).toHaveLength(2); // x=1 只执行一次，x=2 不同输入正常执行
    expect(outcome.outputs.two).toEqual(outcome.outputs.one);
    expect(outcome.outputs.three).not.toEqual(outcome.outputs.one);
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.two?.status).toBe("skipped");
    expect(events.some((e) => e.type === "node.skipped" && (e.payload as { reason?: string }).reason === "dedupe")).toBe(true);
    expect(outcome.decisions.some((d) => d.kind === "capability.dedupe_skipped")).toBe(true);
  });

  it("transient+idempotent：失败一次后按 errorPolicy 自动重试成功（attempts=2）", async () => {
    let calls = 0;
    const cap = makeCapability("t.flaky", async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: "failed",
          error: { code: "TRANSIENT", category: "transient", message: "网络抖动", retryable: true },
        };
      }
      return { status: "succeeded", output: { attempt: calls }, facts: [] };
    }, {
      executionHints: { timeoutMs: 200, idempotent: true, sideEffects: ["none"], costTier: "cheap", concurrency: "exclusive" },
    });
    const { kernel, storage, events } = setup({ bindings: [cap] });
    const def: WorkflowDefinition = {
      id: "wf-retry",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.flaky", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: { maxRetries: 1, backoffMs: 1, failFast: true },
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    expect(calls).toBe(2);
    expect(outcome.outputs.n).toEqual({ attempt: 2 });
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.n?.attempts).toBe(2);
    expect(outcome.decisions.some((d) => d.kind === "retry.scheduled")).toBe(true);
    expect(countEvents(events, "capability.invoked")).toBe(2);
  });

  it("transient 但非 idempotent → 不重试直接失败（failFast → run 失败）", async () => {
    let calls = 0;
    const cap = makeCapability("t.flaky", async () => {
      calls += 1;
      return {
        status: "failed",
        error: { code: "TRANSIENT", category: "transient", message: "抖动", retryable: true },
      };
    });
    const { kernel } = setup({ bindings: [cap] });
    const def: WorkflowDefinition = {
      id: "wf-noretry",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.flaky", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: { maxRetries: 3, backoffMs: 1, failFast: true },
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("failed");
    expect(calls).toBe(1); // idempotent=false → Workflow 不允许自动重试
  });

  it("failFast=false：节点失败后继续控制流", async () => {
    let calls = 0;
    const cap = makeCapability("t.fail", async () => {
      calls += 1;
      return { status: "failed", error: { code: "PERM", category: "permanent", message: "坏", retryable: false } };
    });
    const seen: Array<{ id: string; input: unknown }> = [];
    const ok = echoCapability("t.ok", seen);
    const { kernel } = setup({ bindings: [cap, ok] });
    const def: WorkflowDefinition = {
      id: "wf-failfast-false",
      version: "1.0.0",
      initialNode: "n",
      nodes: {
        n: { kind: "capability", capabilityRef: { id: "t.fail", versionRange: "*" }, input: { type: "literal", value: {} } },
        next: { kind: "capability", capabilityRef: { id: "t.ok", versionRange: "*" }, input: { type: "literal", value: {} } },
      },
      errorPolicy: { maxRetries: 0, backoffMs: 0, failFast: false },
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    expect(calls).toBe(1);
    expect(seen).toHaveLength(1);
    expect(outcome.outputs.next).toBeDefined();
  });
});

// ---------------------------------------------------------------- resume

describe("Workflow e2e：resume 恢复", () => {
  function threeStepDef(): WorkflowDefinition {
    return {
      id: "wf-resume",
      version: "1.0.0",
      initialNode: "first",
      nodes: {
        first: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { i: 1 } } },
        second: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { i: 2 } } },
        third: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: { i: 3 } } },
      },
      errorPolicy: errorPolicy(),
    };
  }

  it("完整 run 后 resume：全部节点跳过、输出保持、能力零重跑、eventId 续号", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel, events } = setup({ bindings: [echoCapability("t.echo", seen)] });
    const def = threeStepDef();
    const first = await kernel.run(def, {});
    expect(first.status).toBe("completed");
    const callsAfterRun = seen.length;
    const eventsAfterRun = events.length;

    const resumed: RunOutcome = await kernel.resume(def, first.runId);
    expect(resumed.status).toBe("completed");
    expect(seen.length).toBe(callsAfterRun); // 已成功节点零重跑
    expect(resumed.outputs).toEqual(first.outputs);
    // 终态 run 的 resume 不再重复发 run.completed（旧实现重复 emit，事件与状态矛盾）
    const newEvents = events.slice(eventsAfterRun);
    expect(newEvents.filter((e) => e.type === "run.completed")).toHaveLength(0);
    const ids = events.map((e) => e.eventId);
    expect(new Set(ids).size).toBe(ids.length); // 全程无撞号
  });

  it("部分快照恢复：succeeded 节点跳过且输出从快照恢复；running 重置为 pending 后续跑", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel, storage } = setup({ bindings: [echoCapability("t.echo", seen)] });
    const def = threeStepDef();
    const t = "2026-01-01T00:00:00Z";
    await storage.saveRun({
      runId: "run-part",
      workflowId: def.id,
      workflowVersion: def.version,
      status: "running",
      createdAt: t,
      updatedAt: t,
      nodeStates: {
        first: { status: "succeeded", attempts: 1, startedAt: t, endedAt: t },
        second: { status: "running", attempts: 1 }, // 崩溃时正在执行
        third: { status: "pending", attempts: 0 },
      },
      outputs: { first: { marker: "from-snapshot" } },
      usedModels: [],
    });

    const outcome = await kernel.resume(def, "run-part");
    expect(outcome.status).toBe("completed");
    // 只有 second/third 真正执行；first 的输出从快照恢复
    expect(seen.map((s) => (s.input as { i: number }).i).sort()).toEqual([2, 3]);
    expect(outcome.outputs.first).toEqual({ marker: "from-snapshot" });
    expect(outcome.outputs.second).toBeDefined();
    expect(outcome.outputs.third).toBeDefined();
    const snap = await storage.loadRun("run-part");
    expect(snap?.nodeStates.first?.status).toBe("succeeded");
    expect(snap?.nodeStates.second?.status).toBe("succeeded");
    expect(snap?.nodeStates.second?.attempts).toBe(2); // running→pending 重置后再执行一次
  });

  it("workflowId/version 不一致 → 抛错；未知 runId → 抛错", async () => {
    const { kernel } = setup({ bindings: [echoCapability("t.echo", [])] });
    const def = threeStepDef();
    const outcome = await kernel.run(def, {});

    const otherVersion: WorkflowDefinition = { ...threeStepDef(), version: "2.0.0" };
    await expect(kernel.resume(otherVersion, outcome.runId)).rejects.toThrow(/mismatch/);
    const otherId: WorkflowDefinition = { ...threeStepDef(), id: "wf-other" };
    await expect(kernel.resume(otherId, outcome.runId)).rejects.toThrow(/mismatch/);
    await expect(kernel.resume(def, "no-such-run")).rejects.toThrow(/not found/);
  });

  it("终态 run 的 resume 是幂等重驱动：全部节点跳过、直接再落 completed", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel } = setup({ bindings: [echoCapability("t.echo", seen)] });
    const def = threeStepDef();
    const first = await kernel.run(def, {});
    expect(first.status).toBe("completed");
    const callsAfterRun = seen.length;
    const again = await kernel.resume(def, first.runId);
    expect(again.status).toBe("completed");
    expect(seen.length).toBe(callsAfterRun); // 零重跑
    expect(again.outputs).toEqual(first.outputs);
    // 已 completed 的 run 不再发第二个 run.completed
    const events = await kernel.storage.listEvents(first.runId);
    expect(events.filter((e) => e.type === "run.completed")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- 输入/输出边界与执行语义

describe("Workflow e2e：边界校验与执行语义", () => {
  it("输入不符 inputSchema → INPUT_SCHEMA_VIOLATION（capability I/O 边界）", async () => {
    const cap = makeCapability("t.strict", async () => ({ status: "succeeded", output: {}, facts: [] }), {
      inputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false },
    });
    const { kernel, events } = setup({ bindings: [cap] });
    const def: WorkflowDefinition = {
      id: "wf-io",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.strict", versionRange: "*" }, input: { type: "literal", value: { n: "nope" } } } },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("failed");
    expect(eventErrorCode(events, "capability.failed")).toBe("INPUT_SCHEMA_VIOLATION");
  });

  it("输出不符 outputSchema → OUTPUT_SCHEMA_VIOLATION", async () => {
    const cap = makeCapability("t.badout", async () => ({ status: "succeeded", output: { wrong: true }, facts: [] }), {
      outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false },
    });
    const { kernel, events } = setup({ bindings: [cap] });
    const def: WorkflowDefinition = {
      id: "wf-io2",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.badout", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("failed");
    expect(eventErrorCode(events, "capability.failed")).toBe("OUTPUT_SCHEMA_VIOLATION");
  });

  it("未注册 capability → CAPABILITY_NOT_FOUND；ref 无法解析 → INPUT_REF_UNRESOLVED", async () => {
    const cap = echoCapability("t.echo", []);
    const { kernel, events } = setup({ bindings: [cap] });
    const missing: WorkflowDefinition = {
      id: "wf-missing",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "ghost", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: errorPolicy(),
    };
    expect(await missingRejects()).toBe(true);
    async function missingRejects(): Promise<boolean> {
      const outcome = await kernel.run(missing, {});
      if (outcome.status !== "failed") return false;
      return eventErrorCode(events, "capability.failed") === "CAPABILITY_NOT_FOUND";
    }

    const eventsLen = events.length;
    const badRef: WorkflowDefinition = {
      id: "wf-ref",
      version: "1.0.0",
      initialNode: "a",
      nodes: {
        a: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: {} } },
        b: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "ref", path: "nodes.a.output.missing.deep" } },
      },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(badRef, {});
    expect(outcome.status).toBe("failed");
    expect(eventErrorCode(events.slice(eventsLen), "capability.failed")).toBe("INPUT_REF_UNRESOLVED");
  });

  it("inprocess 超时 → unknown(reason=timeout)，run 正常完成", async () => {
    const cap = makeCapability("t.slow", async () => {
      await sleep(80);
      return { status: "succeeded", output: {}, facts: [] };
    }, { executionHints: { timeoutMs: 20, idempotent: false, sideEffects: ["none"], costTier: "cheap", concurrency: "exclusive" } });
    const { kernel, storage } = setup({ bindings: [cap] });
    const def: WorkflowDefinition = {
      id: "wf-timeout",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.slow", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    const snap = await storage.loadRun(outcome.runId);
    expect(snap?.nodeStates.n?.status).toBe("unknown");
    expect(snap?.nodeStates.n?.unknownReason).toBe("timeout");
  }, 10000);

  it("并行节点（V1 顺序执行 branches，语义保留）→ join", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const a = echoCapability("t.a", seen);
    const b = echoCapability("t.b", seen);
    const j = echoCapability("t.join", seen);
    const { kernel } = setup({ bindings: [a, b, j] });
    const def: WorkflowDefinition = {
      id: "wf-par",
      version: "1.0.0",
      initialNode: "par",
      nodes: {
        par: { kind: "parallel", branches: [["x"], ["y"]], join: "j" },
        j: { kind: "capability", capabilityRef: { id: "t.join", versionRange: "*" }, input: { type: "literal", value: {} } },
        x: { kind: "capability", capabilityRef: { id: "t.a", versionRange: "*" }, input: { type: "literal", value: {} } },
        y: { kind: "capability", capabilityRef: { id: "t.b", versionRange: "*" }, input: { type: "literal", value: {} } },
      },
      errorPolicy: errorPolicy(),
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    // 顺序执行 x → y → join（branch 节点后走线性顺序被跳过）
    expect(seen.map((s) => s.id)).toEqual(["t.a", "t.b", "t.join"]);
    expect(outcome.outputs.j).toBeDefined();
  });

  it("kernel.cancel：协作式取消 → run.cancelled，outcome 状态 cancelled", async () => {
    const cap = makeCapability("t.hang", async (_input, ctx) => {
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { status: "unknown", reason: "cancelled", facts: [] };
    });
    const { kernel, events } = setup({ bindings: [cap] });
    const def: WorkflowDefinition = {
      id: "wf-cancel",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.hang", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: errorPolicy(),
    };
    const running = kernel.run(def, {});
    await until(() => events.some((e) => e.type === "capability.invoked"));
    const runId = events.find((e) => e.type === "run.started")?.runId ?? "";
    kernel.cancel(runId);
    const outcome = await running;
    expect(outcome.status).toBe("cancelled");
    expect(events.some((e) => e.type === "run.cancelled")).toBe(true);
  });

  it("非法 workflow 定义（initialNode 不存在）→ Kernel.run 拒绝", async () => {
    const { kernel } = setup({ bindings: [echoCapability("t.echo", [])] });
    const def: WorkflowDefinition = {
      id: "wf-bad",
      version: "1.0.0",
      initialNode: "ghost",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: errorPolicy(),
    };
    await expect(kernel.run(def, {})).rejects.toThrow(/initialNode/);
  });
});

// ---------------------------------------------------------------- 修复回归

describe("Workflow e2e：修复回归（计划白名单 / G1-G2 一致 / 恢复 / 取消 / 预算）", () => {
  function localAgentSetup(port: ModelPort, policy?: PolicySet) {
    return setup({
      bindings: [makeCapability("t.detect", async () => ({
        status: "succeeded",
        output: { n: 1 },
        facts: [{ subject: "m", key: "k", value: 1, evidence: {} }],
      }))],
      modelPorts: { main: port },
      policy,
    });
  }

  function localInterpDef(degradation: "skip_with_marker" | "default_branch" | "fallback_workflow" | "reject_run"): WorkflowDefinition {
    return {
      id: "wf-reg-agent",
      version: "1.0.0",
      initialNode: "detect",
      nodes: {
        detect: { kind: "capability", capabilityRef: { id: "t.detect", versionRange: "*" }, input: { type: "literal", value: {} } },
        interp: {
          kind: "agent",
          agentKind: "interpret",
          modelRef: "main",
          instructions: "解读检测事实",
          structuredOutputSchema: INTERPRET_SCHEMA,
          annotationKey: "interp",
          degradation,
        },
      },
      errorPolicy: errorPolicy(),
    };
  }

  const EXTRA_SCHEMA = {
    type: "object",
    properties: { label: { type: "string" } },
    required: ["label"],
    additionalProperties: false,
  };

  function planGateDef(maxSupplementRounds = 2): WorkflowDefinition {
    return {
      id: "wf-reg-gate",
      version: "1.0.0",
      initialNode: "detect",
      nodes: {
        detect: { kind: "capability", capabilityRef: { id: "t.detect", versionRange: "*" }, input: { type: "literal", value: { kind: "base" } } },
        gate: {
          kind: "planGate",
          propose: "propose",
          maxSupplementRounds,
          defaultBranch: "fallback",
          afterSupplement: "after",
        },
        propose: {
          kind: "agent",
          agentKind: "propose",
          modelRef: "main",
          instructions: "提议补充检测",
          degradation: "default_branch",
        },
        fallback: { kind: "capability", capabilityRef: { id: "t.fallback", versionRange: "*" }, input: { type: "literal", value: {} } },
        after: { kind: "capability", capabilityRef: { id: "t.after", versionRange: "*" }, input: { type: "literal", value: {} } },
      },
      errorPolicy: errorPolicy({ failFast: false }),
    };
  }

  function gateBindings() {
    return [
      echoCapability("t.detect", []),
      echoCapability("t.fallback", []),
      echoCapability("t.after", []),
      makeCapability("t.extra", async (input) => ({
        status: "succeeded",
        output: { extra: input },
        facts: [],
      }), { inputSchema: EXTRA_SCHEMA }),
      makeCapability("t.closed", async () => ({ status: "succeeded", output: {}, facts: [] }), {
        allowInPlan: false,
      }),
    ];
  }

  it("allowInPlan=false 的能力不出现在计划目录，且计划引用被校验链拒绝", async () => {
    const plan = { rationale: "r", steps: [{ capabilityId: "t.closed", input: {}, purpose: "p" }] };
    const port = new FakeModelPort(() => modelResponse(plan));
    const { kernel, events } = setup({ bindings: gateBindings(), modelPorts: { main: port } });
    const outcome = await kernel.run(planGateDef(), {});
    expect(outcome.status).toBe("completed");
    expect(port.calls[0]?.messages[0]?.content).not.toContain("t.closed");
    expect(port.calls[1]?.messages.at(-1)?.content).toContain("not permitted in plans");
    expect(countEvents(events, "plan.rejected")).toBe(2);
    expect(outcome.outputs.fallback).toBeDefined();
  });

  it("G2 放行但 G1 dispatch 拒绝 → 校验链阶段就拒绝（不在派发处半途失败）", async () => {
    const plan = { rationale: "r", steps: [{ capabilityId: "t.extra", input: { label: "x" }, purpose: "p" }] };
    const port = new FakeModelPort(() => modelResponse(plan));
    const policy: PolicySet = {
      default: "deny",
      rules: [
        { subject: { planAction: "*" }, effect: "allow" },
        { subject: { tool: "main" }, effect: "allow" },
        { subject: { capability: "t.detect" }, effect: "allow" },
        { subject: { capability: "t.fallback" }, effect: "allow" },
        { subject: { capability: "t.after" }, effect: "allow" },
        { subject: { capability: "t.extra" }, effect: "deny" },
      ],
    };
    const { kernel, events } = setup({ bindings: gateBindings(), modelPorts: { main: port }, policy });
    const outcome = await kernel.run(planGateDef(), {});
    expect(outcome.status).toBe("completed");
    expect(port.calls[1]?.messages.at(-1)?.content).toContain("denied by capability dispatch policy");
    expect(outcome.outputs["gate.supplement.0"]).toBeUndefined();
    expect(countEvents(events, "plan.rejected")).toBe(2);
  });

  it("resume 重放已接受计划：不重新询问模型，未完成步骤按原计划补跑", async () => {
    const plan = {
      rationale: "两步",
      steps: [
        { capabilityId: "t.extra", input: { label: "a" }, purpose: "p1" },
        { capabilityId: "t.extra", input: { label: "b" }, purpose: "p2" },
      ],
    };
    const port = new FakeModelPort(() => modelResponse(plan));
    const { kernel, storage, events } = setup({ bindings: gateBindings(), modelPorts: { main: port } });
    const def = planGateDef();
    const first = await kernel.run(def, {});
    expect(first.status).toBe("completed");
    expect(port.calls).toHaveLength(1);
    expect(first.outputs["gate.supplement.1"]).toEqual({ extra: { label: "b" } });

    // 模拟：接受计划后进程在步骤 1 执行中被 kill（步骤 0 已成功，步骤 1 未完成，gate 处于 running）
    const snap = await storage.loadRun(first.runId);
    if (snap === undefined) throw new Error("snapshot missing");
    snap.nodeStates["gate.supplement.1"] = { status: "pending", attempts: 0 };
    delete snap.outputs["gate.supplement.1"];
    snap.nodeStates.gate = { status: "running", attempts: 1, supplementRounds: 1 };
    await storage.saveRun(snap);
    // 同步抹掉该步骤“尚未发生”的事件（去重表重建依据 capability.completed 事件）
    const remaining = (storage.eventsByRun.get(first.runId) ?? []).filter((e) => {
      const node = (e.payload as { node?: string } | undefined)?.node ?? e.nodeId;
      return node !== "gate.supplement.1";
    });
    storage.eventsByRun.set(first.runId, remaining);

    const resumed = await kernel.resume(def, first.runId);
    expect(resumed.status).toBe("completed");
    expect(port.calls).toHaveLength(1); // 未重新询问模型
    expect(resumed.outputs["gate.supplement.1"]).toEqual({ extra: { label: "b" } });
    expect(events.some((e) => e.type === "plan.replayed")).toBe(true);
  });

  it("resume 恢复预算剩余量：budgetRemaining=0 时不再派发能力", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const a = makeCapability("t.a", async (input) => { seen.push({ id: "t.a", input }); return { status: "succeeded", output: { ok: 1 }, facts: [] }; });
    const { kernel, storage } = setup({ bindings: [a] });
    const def: WorkflowDefinition = {
      id: "wf-budget-resume",
      version: "1.0.0",
      initialNode: "first",
      nodes: {
        first: { kind: "capability", capabilityRef: { id: "t.a", versionRange: "*" }, input: { type: "literal", value: { i: 1 } } },
        second: { kind: "capability", capabilityRef: { id: "t.a", versionRange: "*" }, input: { type: "literal", value: { i: 2 } } },
      },
      errorPolicy: errorPolicy({ failFast: false }),
      budget: { maxCapabilityInvocations: 1 },
    };
    const t = "2026-01-01T00:00:00Z";
    await storage.saveRun({
      runId: "run-budget",
      workflowId: def.id,
      workflowVersion: def.version,
      status: "running",
      createdAt: t,
      updatedAt: t,
      nodeStates: {
        first: { status: "succeeded", attempts: 1, startedAt: t, endedAt: t },
        second: { status: "pending", attempts: 0 },
      },
      outputs: { first: { ok: 1 } },
      usedModels: [],
      budgetRemaining: { capability_invocations: 0 },
    });
    const outcome = await kernel.resume(def, "run-budget");
    expect(outcome.status).toBe("completed");
    expect(seen).toHaveLength(0);
    const snap = await storage.loadRun("run-budget");
    expect(snap?.nodeStates.second?.status).toBe("failed");
    expect(snap?.nodeStates.second?.error?.code).toBe("BUDGET_EXCEEDED");
  });

  it("resume 回读历史 decisions（outcome.decisions 不丢）", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel } = setup({ bindings: [echoCapability("t.echo", seen)] });
    const def: WorkflowDefinition = {
      id: "wf-decisions-resume",
      version: "1.0.0",
      initialNode: "d",
      nodes: {
        d: { kind: "decision", branches: [], else: "a" },
        a: { kind: "capability", capabilityRef: { id: "t.echo", versionRange: "*" }, input: { type: "literal", value: {} } },
      },
      errorPolicy: errorPolicy(),
    };
    const first = await kernel.run(def, {});
    expect(first.decisions.some((d) => d.kind === "branch.taken")).toBe(true);
    const resumed = await kernel.resume(def, first.runId);
    expect(resumed.decisions.some((d) => d.kind === "branch.taken")).toBe(true);
  });

  it("parallel 节点完成后 resume：终态守卫生效，不再抛 KERNEL_INTERNAL", async () => {
    const seen: Array<{ id: string; input: unknown }> = [];
    const { kernel } = setup({
      bindings: [echoCapability("t.a", seen), echoCapability("t.b", seen), echoCapability("t.join", seen)],
    });
    const def: WorkflowDefinition = {
      id: "wf-par-resume",
      version: "1.0.0",
      initialNode: "par",
      nodes: {
        par: { kind: "parallel", branches: [["x"], ["y"]], join: "j" },
        j: { kind: "capability", capabilityRef: { id: "t.join", versionRange: "*" }, input: { type: "literal", value: {} } },
        x: { kind: "capability", capabilityRef: { id: "t.a", versionRange: "*" }, input: { type: "literal", value: {} } },
        y: { kind: "capability", capabilityRef: { id: "t.b", versionRange: "*" }, input: { type: "literal", value: {} } },
      },
      errorPolicy: errorPolicy(),
    };
    const first = await kernel.run(def, {});
    expect(first.status).toBe("completed");
    const resumed = await kernel.resume(def, first.runId);
    expect(resumed.status).toBe("completed");
  });

  it("重试退避期间取消：不再派发第二次尝试", async () => {
    let calls = 0;
    const flaky = makeCapability(
      "t.flaky",
      async () => {
        calls += 1;
        return {
          status: "failed",
          error: { code: "TEMP", category: "transient", message: "retry me", retryable: true },
        };
      },
      {
        executionHints: {
          timeoutMs: 200,
          idempotent: true,
          sideEffects: ["none"],
          costTier: "cheap",
          concurrency: "exclusive",
        },
      },
    );
    const { kernel, events } = setup({ bindings: [flaky] });
    const def: WorkflowDefinition = {
      id: "wf-cancel-backoff",
      version: "1.0.0",
      initialNode: "n",
      nodes: { n: { kind: "capability", capabilityRef: { id: "t.flaky", versionRange: "*" }, input: { type: "literal", value: {} } } },
      errorPolicy: { maxRetries: 2, backoffMs: 120, failFast: true },
    };
    const running = kernel.run(def, {});
    await until(() => events.some((e) => e.type === "capability.invoked"));
    const runId = events.find((e) => e.type === "run.started")?.runId ?? "";
    kernel.cancel(runId);
    const outcome = await running;
    expect(outcome.status).toBe("cancelled");
    expect(calls).toBe(1);
  });

  it("失败但携带 usage 的调用同样计费；model_calls 上限阻断修复轮", async () => {
    const port = new FakeModelPort(() => {
      throw new ModelPortError("invalid_output", "bad output", {
        raw: "x",
        validationErrors: [{ path: "summary", message: "expected string" }],
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    });
    const { kernel } = localAgentSetup(port);
    const def = localInterpDef("skip_with_marker");
    def.budget = { maxModelCalls: 1 };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    expect(port.calls).toHaveLength(1); // 修复轮被预算阻断
    const ann = outcome.annotations.find((a: { key: string }) => a.key === "interp");
    expect(ann?.content).toMatchObject({ degraded: true, marker: "budget_exhausted" });
  });

  it("剩余 token 额度作为 costBudget 下传给模型端口（事前约束）", async () => {
    const port = new FakeModelPort(() => modelResponse({ summary: "ok" }));
    const { kernel } = localAgentSetup(port);
    const def = localInterpDef("skip_with_marker");
    def.budget = { maxModelTokens: 50 };
    await kernel.run(def, {});
    expect(port.calls[0]?.costBudget).toEqual({ maxTokens: 50 });
  });

  it("非类型化适配器异常 → internal，降级标记为 adapter_error", async () => {
    const port: ModelPort = {
      generate: async () => {
        throw new TypeError("adapter bug");
      },
    };
    const { kernel } = localAgentSetup(port);
    const outcome = await kernel.run(localInterpDef("skip_with_marker"), {});
    expect(outcome.status).toBe("completed");
    expect(outcome.annotations[0]?.content).toMatchObject({ degraded: true, marker: "adapter_error" });
  });

  it("G4 policy deny → 降级标记为 policy_denied", async () => {
    const port = new FakeModelPort(() => modelResponse({ summary: "s" }));
    const { kernel } = localAgentSetup(port, {
      default: "allow",
      rules: [{ subject: { tool: "main" }, effect: "deny" }],
    });
    const outcome = await kernel.run(localInterpDef("skip_with_marker"), {});
    expect(outcome.annotations[0]?.content).toMatchObject({ degraded: true, marker: "policy_denied" });
  });
});
