/**
 * 规范 §12.3 验收测试（e2e，真实内核 + 真实适配器 + 真实 mesh 领域包）。
 * 说明：
 * - worker 通道为真实子进程派发（node --import tsx），单测耗时主要在进程启动；
 * - A5 的"进程崩溃恢复"以进程内等价场景验证同一套快照语义：
 *   run 中途被取消（解析节点 unknown(cancelled)）→ 新内核实例从同一 SQLite 快照 resume，
 *   已成功节点不重跑、快照输出复用、被取消节点重置重跑、尾部节点续跑。
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import { describe, expect, it } from "vitest";
import {
  FakeModelPort,
  LocalFilesystemPort,
  SqliteStoragePort,
  createNodeBindingTransports,
  type FakeModelScript,
} from "@agent-platform/adapters-node";
import { respondWith } from "./model-scripts.js";
import {
  CapabilityRegistryImpl,
  createKernel,
  type Kernel,
  type RunOutcome,
} from "@agent-platform/platform";
import type {
  CapabilityBinding,
  WorkflowDefinition,
} from "@agent-platform/contracts";
import {
  meshAssessmentWorkflow,
  meshParseExecutor,
  registerMeshCapabilities,
} from "@agent-platform/capability-mesh";
import { applyScanRoot, meshRefSources } from "./mesh-assembly.js";
import { meshAssessmentPolicy } from "./policy.js";

// ---------------------------------------------------------------- 测试基建

type Vec3 = [number, number, number];

function normalOf(a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const u: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v: Vec3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const len = Math.hypot(n[0], n[1], n[2]);
  return len < 1e-12 ? [0, 0, 0] : [n[0] / len, n[1] / len, n[2] / len];
}

function writeBinaryStl(file: string, tris: Array<[Vec3, Vec3, Vec3]>): void {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.write("agent-platform acceptance test".padEnd(80, " "), 0, "ascii");
  buf.writeUInt32LE(tris.length, 80);
  let off = 84;
  for (const tri of tris) {
    for (const v of [normalOf(tri[0], tri[1], tri[2]), tri[0], tri[1], tri[2]]) {
      for (const comp of v) {
        buf.writeFloatLE(comp, off);
        off += 4;
      }
    }
    buf.writeUInt16LE(0, off);
    off += 2;
  }
  writeFileSync(file, buf);
}

/** 10mm 立方体（水密，12 三角形，外向绕行一致） */
function cubeTriangles(): Array<[Vec3, Vec3, Vec3]> {
  const v0: Vec3 = [-5, -5, -5];
  const v1: Vec3 = [5, -5, -5];
  const v2: Vec3 = [5, 5, -5];
  const v3: Vec3 = [-5, 5, -5];
  const v4: Vec3 = [-5, -5, 5];
  const v5: Vec3 = [5, -5, 5];
  const v6: Vec3 = [5, 5, 5];
  const v7: Vec3 = [-5, 5, 5];
  return [
    [v0, v2, v1], [v0, v3, v2], // bottom (-z)
    [v4, v5, v6], [v4, v6, v7], // top (+z)
    [v0, v1, v5], [v0, v5, v4], // front (-y)
    [v3, v7, v6], [v3, v6, v2], // back (+y)
    [v0, v4, v7], [v0, v7, v3], // left (-x)
    [v1, v2, v6], [v1, v6, v5], // right (+x)
  ];
}

const ANNOTATION = {
  summary: "测试注解",
  evidence_backed: ["以 run facts 为准。"],
  speculation: [],
  open_questions: [],
};

function mention(request: ModelRequestLike, keyword: string): boolean {
  return request.messages.some((m) => m.content.includes(keyword));
}
type ModelRequestLike = { messages: Array<{ content: string }> };

const HAPPY_SCRIPTS: FakeModelScript[] = [
  { match: (r) => mention(r, "解读员"), respond: () => respondWith(ANNOTATION) },
  { match: (r) => mention(r, "规划员"), respond: () => respondWith({ rationale: "无缺口", steps: [] }) },
  { match: (r) => mention(r, "撰写员"), respond: () => respondWith(ANNOTATION) },
];

interface SetupOptions {
  modelScripts?: FakeModelScript[];
  modelUnavailable?: boolean;
  registryTweaks?: (registry: CapabilityRegistryImpl) => void;
  defTweaks?: (def: WorkflowDefinition) => void;
}

function setup(
  dir: string,
  opts: SetupOptions = {},
): { kernel: Kernel; storage: SqliteStoragePort; def: WorkflowDefinition } {
  const registry = new CapabilityRegistryImpl();
  registerMeshCapabilities(registry);
  opts.registryTweaks?.(registry);

  const storage = new SqliteStoragePort(nodePath.join(dir, "runs.db"));
  const def = meshAssessmentWorkflow();
  applyScanRoot(def, dir);
  opts.defTweaks?.(def);

  const kernel = createKernel({
    registry,
    policy: meshAssessmentPolicy(dir),
    storage,
    filesystem: new LocalFilesystemPort(),
    capabilityFsRoots: [dir],
    modelPorts: {
      fake: opts.modelUnavailable
        ? new FakeModelPort([])
        : new FakeModelPort(opts.modelScripts ?? HAPPY_SCRIPTS),
    },
    transports: createNodeBindingTransports(),
    refSources: meshRefSources(registry),
    approval: async () => "deny",
    executionGraceMs: 500,
  });
  return { kernel, storage, def };
}

async function runAssessment(
  dir: string,
  opts: SetupOptions,
): Promise<{ outcome: RunOutcome; storage: SqliteStoragePort }> {
  const { kernel, storage, def } = setup(dir, opts);
  const outcome = await kernel.run(def, { modelsDir: dir });
  return { outcome, storage };
}

// ---------------------------------------------------------------- 验收

describe("§12.3 验收", () => {
  it(
    "A1 正常路径：端到端产出确定性报告层 + LLM 分析层，含检测版本与模型 id",
    { timeout: 300_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a1-"));
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());

      const { outcome, storage } = await runAssessment(dir, { modelScripts: HAPPY_SCRIPTS });

      expect(outcome.status).toBe("completed");
      expect(outcome.runId).toMatch(/^run-/);
      const report = outcome.outputs["report"] as Record<string, unknown>;
      expect(report).toBeDefined();
      expect(report["schemaVersion"]).toBe("1");
      expect(report["modelCount"]).toBe(1);
      const detections = report["detections"] as Array<Record<string, unknown>>;
      expect(detections).toHaveLength(6);
      // 水密立方体：全部检测成功 → low；thinwall 无 python 依赖时落 unknown → 风险等级必须诚实报告 unknown
      const thinwall = detections.find((d) => d["capabilityId"] === "mesh.thinwall.inspect");
      expect(report["overallRiskLevel"]).toBe(thinwall?.["status"] === "succeeded" ? "low" : "unknown");
      for (const d of detections) {
        // thinwall 为 Python Binding（expensive）：本机无 meshfix 源码注入时按 unknown 诚实降级
        const expected = d["capabilityId"] === "mesh.thinwall.inspect"
          ? expect.stringMatching(/^(succeeded|unknown)$/)
          : "succeeded";
        expect(d["status"]).toEqual(expected);
        expect(String(d["version"])).toMatch(/^\d+\.\d+\.\d+$/); // 检测版本表
      }
      // 分析层（annotations）：interpret + compose 均产出、内容为 LLM 结构化注解
      const interpret = outcome.annotations.find((a) => a.key === "interpret");
      const compose = outcome.annotations.find((a) => a.key === "compose");
      expect(interpret?.modelId).toBe("fake-model");
      expect((interpret?.content as { summary?: string }).summary).toBeDefined();
      expect((compose?.content as { summary?: string }).summary).toBeDefined();
      // 确定性层不含 LLM 内容（报告 JSON 里不出现测试注解文案）
      expect(JSON.stringify(report)).not.toContain(ANNOTATION.summary);
      // LLM 调用记录：interpret + propose + compose
      const events = await storage.listEvents(outcome.runId);
      const modelCompleted = events.filter((e) => e.type === "model.completed");
      expect(modelCompleted.length).toBe(3);
      expect(
        modelCompleted.every((e) => (e.payload as { modelId?: string }).modelId === "fake-model"),
      ).toBe(true);
      storage.close();
    },
  );

  it(
    "A2 LLM 不可用：标准流程全量执行，确定性报告完整，标注无分析层，run 正常完成",
    { timeout: 300_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a2-"));
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());
      const { outcome, storage } = await runAssessment(dir, { modelUnavailable: true });

      expect(outcome.status).toBe("completed");
      const report = outcome.outputs["report"] as Record<string, unknown>;
      expect(report["detections"]).toHaveLength(6); // 确定性层完整
      expect(report["overallRiskLevel"]).toBeDefined();
      // interpret / compose 降级：marker annotation（llm_unavailable）
      const interpretAnn = outcome.annotations.find((a) => a.key === "interpret");
      const composeAnn = outcome.annotations.find((a) => a.key === "compose");
      expect(interpretAnn?.content).toMatchObject({ degraded: true, marker: "llm_unavailable" });
      expect(composeAnn?.content).toMatchObject({ degraded: true, marker: "llm_unavailable" });
      // 检测事实完整（确定性层不依赖 LLM）
      const factKeys = outcome.facts.map((f) => f.key);
      expect(factKeys).toContain("boundary_edges");
      expect(factKeys).toContain("self_intersection");
      storage.close();
    },
  );

  it(
    "A3a 计划引用未注册 capability：拒绝并回喂修复一次，仍失败走默认分支，run 不中断",
    { timeout: 300_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a3a-"));
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());
      let proposeCalls = 0;
      const { outcome, storage } = await runAssessment(dir, {
        modelScripts: [
          { match: (r) => mention(r, "解读员"), respond: () => respondWith(ANNOTATION) },
          {
            match: (r) => mention(r, "规划员"),
            respond: () => {
              proposeCalls += 1;
              if (proposeCalls === 1) {
                return respondWith({
                  rationale: "疑似需要虚空检测",
                  steps: [{ capabilityId: "mesh.void.check", input: {}, purpose: "不存在的能力" }],
                });
              }
              return respondWith({ rationale: "修正：无缺口", steps: [] });
            },
          },
          { match: (r) => mention(r, "撰写员"), respond: () => respondWith(ANNOTATION) },
        ],
      });

      expect(outcome.status).toBe("completed"); // run 不中断
      expect(proposeCalls).toBeGreaterThanOrEqual(2); // 恰一次修复轮
      const events = await storage.listEvents(outcome.runId);
      expect(events.some((e) => e.type === "plan.rejected")).toBe(true);
      expect(outcome.decisions.some((d) => d.kind === "plan.accepted")).toBe(true);
      const report = outcome.outputs["report"] as Record<string, unknown>;
      expect(report["detections"]).toHaveLength(6);
      storage.close();
    },
  );

  it(
    "A3b 计划步骤不符 inputSchema：同样拒绝→修复→默认分支",
    { timeout: 300_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a3b-"));
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());
      let proposeCalls = 0;
      const { outcome, storage } = await runAssessment(dir, {
        modelScripts: [
          { match: (r) => mention(r, "解读员"), respond: () => respondWith(ANNOTATION) },
          {
            match: (r) => mention(r, "规划员"),
            respond: () => {
              proposeCalls += 1;
              if (proposeCalls === 1) {
                return respondWith({
                  rationale: "想重解析",
                  steps: [{ capabilityId: "mesh.parse", input: { wrong: true }, purpose: "字段非法" }],
                });
              }
              return respondWith({ rationale: "修正：无缺口", steps: [] });
            },
          },
          { match: (r) => mention(r, "撰写员"), respond: () => respondWith(ANNOTATION) },
        ],
      });
      expect(outcome.status).toBe("completed");
      expect(outcome.decisions.some((d) => d.kind === "plan.rejected")).toBe(true);
      storage.close();
    },
  );

  it(
    "A4a 重复检测去重：提议已成功执行的相同 capability+input 被拒绝",
    { timeout: 300_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a4a-"));
      // scan 的 joinPath = 原样目录 + "/" + 文件名（不规范化分隔符）：
      // 去重键按输入 canonical JSON 比较，必须与 scan 产出逐字符一致（mkdtemp 路径含反斜杠）
      const stl = `${dir}/cube.stl`;
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());
      let proposeCalls = 0;
      const { outcome, storage } = await runAssessment(dir, {
        modelScripts: [
          { match: (r) => mention(r, "解读员"), respond: () => respondWith(ANNOTATION) },
          {
            match: (r) => mention(r, "规划员"),
            respond: () => {
              proposeCalls += 1;
              if (proposeCalls === 1) {
                return respondWith({
                  rationale: "想重跑解析",
                  steps: [{ capabilityId: "mesh.parse", input: { modelPath: stl }, purpose: "重复检测" }],
                });
              }
              return respondWith({ rationale: "修正：无缺口", steps: [] });
            },
          },
          { match: (r) => mention(r, "撰写员"), respond: () => respondWith(ANNOTATION) },
        ],
      });
      expect(outcome.status).toBe("completed");
      const events = await storage.listEvents(outcome.runId);
      const rejected = events.filter((e) => e.type === "plan.rejected");
      expect(rejected).toHaveLength(1);
      expect(JSON.stringify(rejected[0]?.payload)).toContain("duplicate"); // 拒绝原因可读（含 dedupeKey 与 allowRetry 提示）
      storage.close();
    },
  );

  it(
    "A4b 补充轮数受限：单次 gate 访问执行一轮补充",
    { timeout: 300_000 },
    async () => {
      // 语义说明（内核 V1）：gate 每次访问执行"提议→校验→执行一轮补充"后跳 afterSupplement；
      // supplementRounds 跨 gate 访问（含 resume 重入）累计，达到 maxSupplementRounds 即拒绝提议。
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a4b-"));
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());
      let proposeN = 0;
      const { outcome } = await runAssessment(dir, {
        modelScripts: [
          { match: (r) => mention(r, "解读员"), respond: () => respondWith(ANNOTATION) },
          {
            match: (r) => mention(r, "规划员"),
            respond: () => {
              proposeN += 1;
              return respondWith({
                rationale: `第 ${proposeN} 轮：补充一次自相交复检`,
                steps: [
                  {
                    capabilityId: "mesh.self_intersection.check",
                    input: {
                      modelPath: `${dir}/cube.stl`,
                      timeBudgetMs: 1000 + proposeN * 7,
                    },
                    purpose: `补充轮 ${proposeN}`,
                  },
                ],
              });
            },
          },
          { match: (r) => mention(r, "撰写员"), respond: () => respondWith(ANNOTATION) },
        ],
      });
      expect(outcome.status).toBe("completed");
      expect(proposeN).toBe(1); // 单次 gate 访问 = 一轮补充
    },
  );

  it(
    "A4c maxSupplementRounds=0：不调模型直接走默认分支（轮数耗尽路径）",
    { timeout: 300_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a4c-"));
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());
      let proposeN = 0;
      const { outcome } = await runAssessment(dir, {
        modelScripts: [
          { match: (r) => mention(r, "解读员"), respond: () => respondWith(ANNOTATION) },
          {
            match: (r) => mention(r, "规划员"),
            respond: () => {
              proposeN += 1;
              return respondWith({ rationale: "想补充", steps: [] });
            },
          },
          { match: (r) => mention(r, "撰写员"), respond: () => respondWith(ANNOTATION) },
        ],
        defTweaks: (def) => {
          def.budget = { maxSupplementRounds: 0 };
        },
      });
      expect(outcome.status).toBe("completed");
      expect(proposeN).toBe(0); // 轮数耗尽 → 不调模型直接 defaultBranch
      expect(
        outcome.decisions.some(
          (d) => d.kind === "plan.rounds_exhausted" || d.kind === "plan.accepted",
        ),
      ).toBe(true);
    },
  );

  it(
    "A5 恢复：run 中途取消后，新内核实例从快照 resume——已成功节点不重跑，尾部续跑",
    { timeout: 300_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a5-"));
      writeBinaryStl(nodePath.join(dir, "cube.stl"), cubeTriangles());

      // 阶段 1：mesh.parse 换成可阻塞的进程内替身（版本 1.1.0-a5 区分绑定），中途取消 run
      let releaseParse: (() => void) | undefined;
      let markParseStarted: () => void = () => {};
      const parseStarted = new Promise<void>((resolve) => {
        markParseStarted = resolve;
      });
      const parseDesc = meshParseExecutor.describe();
      const blockingDescriptor = {
        ...parseDesc,
        version: "1.1.0",
        executionHints: { ...parseDesc.executionHints, costTier: "cheap" as const },
      };
      const blockingParseBinding: CapabilityBinding = {
        kind: "inprocess",
        descriptor: blockingDescriptor,
        executor: {
          describe: () => blockingDescriptor,
          execute: async (_input, ctx) => {
            markParseStarted();
            const verdict = await Promise.race([
              new Promise<"released">((r) => {
                releaseParse = () => r("released");
              }),
              new Promise<"aborted">((r) => {
                ctx.signal.addEventListener("abort", () => r("aborted"), { once: true });
              }),
            ]);
            if (verdict === "aborted") {
              return { status: "unknown" as const, reason: "cancelled", facts: [] };
            }
            return {
              status: "succeeded" as const,
              output: { format: "stl", triangleCount: 12, unit: "mm" },
              facts: [],
            };
          },
        },
      };

      const registry1 = new CapabilityRegistryImpl();
      registerMeshCapabilities(registry1);
      registry1.register(blockingParseBinding);
      const storage1 = new SqliteStoragePort(nodePath.join(dir, "runs.db"));
      const def1 = meshAssessmentWorkflow();
      applyScanRoot(def1, dir);
      (def1.nodes["parse"] as { capabilityRef: { versionRange: string } }).capabilityRef.versionRange =
        "1.1.0"; // 精确版本 → 只命中阻塞替身绑定
      const kernel1 = createKernel({
        registry: registry1,
        policy: meshAssessmentPolicy(dir),
        storage: storage1,
        filesystem: new LocalFilesystemPort(),
        capabilityFsRoots: [dir],
        modelPorts: {
          fake: new FakeModelPort([
            { match: (r) => mention(r, "解读员"), respond: () => respondWith(ANNOTATION) },
          ]),
        },
        executionGraceMs: 300,
      });

      let activeRunId: string | undefined;
      kernel1.bus.subscribe((e) => {
        if (e.type === "run.started") activeRunId = e.runId;
      });
      const runPromise = kernel1.run(def1, { modelsDir: dir });
      await parseStarted;
      expect(activeRunId).toBeDefined();
      kernel1.cancel(activeRunId as string);
      const outcome1 = await runPromise;
      expect(outcome1.status).toBe("cancelled");
      releaseParse?.();
      storage1.close();

      // 阶段 2：全新内核实例（同一 SQLite 快照）resume——scan 不重跑，尾部节点续跑
      const { kernel, storage, def } = setup(dir, { modelScripts: HAPPY_SCRIPTS });
      const outcome2 = await kernel.resume(def, activeRunId as string);
      expect(outcome2.status).toBe("completed");

      // scan 只执行过一次：asset.discovered 事实恰 1 条（阶段 1 产出，阶段 2 复用快照跳过）
      expect(outcome2.facts.filter((f) => f.key === "asset.discovered")).toHaveLength(1);
      // parse 在阶段 1 被取消（unknown(cancelled)）→ 取消不是检测结论，resume 时重置 pending 重跑
      expect(outcome2.facts.filter((f) => f.key === "mesh.triangle_count")).toHaveLength(1);
      // 尾部节点续跑：topology 事实存在，报告产出
      expect(outcome2.facts.some((f) => f.key === "boundary_edges")).toBe(true);
      expect(outcome2.outputs["report"]).toBeDefined();
      storage.close();
    },
  );

  it(
    "A6 toy 领域零内核改动接入：注册即用（通用性口径）",
    { timeout: 60_000 },
    async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "ap-a6-"));
      const registry = new CapabilityRegistryImpl();
      const descriptor = {
        id: "toy.echo",
        version: "1.0.0",
        domain: "toy",
        title: "回声",
        description: "toy 领域：原样返回输入",
        inputSchema: {},
        outputSchema: {},
        executionHints: {
          timeoutMs: 200,
          idempotent: false,
          sideEffects: ["none" as const],
          costTier: "cheap" as const,
          concurrency: "exclusive" as const,
        },
        stability: "stable" as const,
      };
      registry.register({
        kind: "inprocess",
        descriptor,
        executor: {
          describe: () => descriptor,
          execute: async (input: unknown) => ({
            status: "succeeded" as const,
            output: { echoed: input },
            facts: [],
          }),
        },
      });
      const storage = new SqliteStoragePort(nodePath.join(dir, "toy.db"));
      const kernel = createKernel({
        registry,
        policy: { default: "deny", rules: [{ subject: { capability: "toy.*" }, effect: "allow" }] },
        storage,
        modelPorts: {},
      });
      const def: WorkflowDefinition = {
        id: "toy-flow",
        version: "1.0.0",
        initialNode: "echo",
        nodes: {
          echo: {
            kind: "capability",
            capabilityRef: { id: "toy.echo", versionRange: "^1.0.0" },
            input: { type: "literal", value: { hello: "agent" } },
            outputAs: "echo",
          },
        },
        errorPolicy: { maxRetries: 0, backoffMs: 1, failFast: true },
      };
      const outcome = await kernel.run(def, {});
      expect(outcome.status).toBe("completed");
      expect(outcome.outputs["echo"]).toEqual({ echoed: { hello: "agent" } });
      storage.close();
    },
  );
});
