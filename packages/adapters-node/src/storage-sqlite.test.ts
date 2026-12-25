import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type {
  PersistedAnnotation,
  PersistedDecision,
  PersistedFact,
  PlatformEvent,
  RunSnapshot,
} from "@agent-platform/contracts";
import { SqliteStoragePort } from "./storage-sqlite.js";

function makeSnapshot(runId: string, overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId,
    workflowId: "wf.mesh-assessment",
    workflowVersion: "1.2.0",
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
    nodeStates: {
      parse: { status: "succeeded", attempts: 1, startedAt: "2026-01-01T00:00:10.000Z" },
      inspect: { status: "unknown", attempts: 2, unknownReason: "timeout" },
    },
    outputs: { report: { artifactRef: { storageKey: "k", meta: { byteSize: 12, mediaType: "text/plain" } } } },
    usedModels: ["fake-model"],
    ...overrides,
  };
}

function makeEvent(runId: string, eventId: string, overrides: Partial<PlatformEvent> = {}): PlatformEvent {
  return {
    eventId,
    runId,
    type: "capability.completed",
    timestamp: "2026-01-01T00:00:05.000Z",
    payload: { nodeId: "inspect", boundaryEdges: 42 },
    ...overrides,
  };
}

const FACTS: PersistedFact[] = [
  {
    runId: "run-a",
    nodeId: "inspect",
    capabilityId: "mesh.topology.inspect",
    capabilityVersion: "2.0.1",
    subject: "models/part.obj",
    key: "boundary_edges",
    value: 42,
    evidence: { method: "edge-walk", threshold: 0, version: "cgal-5.6" },
    recordedAt: "2026-01-01T00:00:30.000Z",
  },
  {
    runId: "run-a",
    nodeId: "inspect",
    capabilityId: "mesh.topology.inspect",
    capabilityVersion: "2.0.1",
    subject: "models/part.obj",
    key: "components",
    value: { count: 3, largest: 1200, nested: [1, { deep: true, extra: null }] },
    evidence: { method: "union-find" },
    recordedAt: "2026-01-01T00:00:31.000Z",
  },
];

const ANNOTATIONS: PersistedAnnotation[] = [
  {
    runId: "run-a",
    nodeId: "interpret",
    key: "interpret",
    content: { summary: "边界边偏多，建议补充检测", confidence: 0.7, extra: { unknownField: [1, 2] } },
    modelId: "fake-model",
    createdAt: "2026-01-01T00:02:00.000Z",
  },
  {
    runId: "run-a",
    nodeId: "interpret",
    key: "interpret",
    content: "纯文本注释也合法",
    createdAt: "2026-01-01T00:02:10.000Z",
  },
];

const DECISIONS: PersistedDecision[] = [
  {
    runId: "run-a",
    nodeId: "plan-gate",
    kind: "plan.accepted",
    detail: { steps: 3, supplementRounds: 1 },
    createdAt: "2026-01-01T00:03:00.000Z",
  },
  { runId: "run-a", kind: "retry.scheduled", detail: { attempt: 2 }, createdAt: "2026-01-01T00:03:05.000Z" },
];

describe("SqliteStoragePort (:memory:)", () => {
  it("saveRun / loadRun 往返保留 snapshot 全部字段（含 unknown 输出与 unknown 节点）", async () => {
    const storage = new SqliteStoragePort(":memory:");
    const snapshot = makeSnapshot("run-1");
    await storage.saveRun(snapshot);
    const loaded = await storage.loadRun("run-1");
    expect(loaded).toEqual(snapshot);
    storage.close();
  });

  it("saveRun 是 upsert：同一 run 反复保存只保留一行", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.saveRun(makeSnapshot("run-1", { status: "created" }));
    await storage.saveRun(makeSnapshot("run-1", { status: "running" }));
    await storage.saveRun(makeSnapshot("run-1", { status: "completed", updatedAt: "2026-01-01T09:00:00.000Z" }));
    const loaded = await storage.loadRun("run-1");
    expect(loaded?.status).toBe("completed");
    expect(await storage.listRuns()).toHaveLength(1);
    storage.close();
  });

  it("listRuns 返回全部 run 的摘要（多 run）", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.saveRun(makeSnapshot("run-1", { createdAt: "2026-01-01T00:00:00.000Z" }));
    await storage.saveRun(makeSnapshot("run-2", { workflowId: "wf.other", createdAt: "2026-01-02T00:00:00.000Z" }));
    const runs = await storage.listRuns();
    expect(runs).toHaveLength(2);
    expect(runs[0]?.runId).toBe("run-1");
    expect(runs[1]?.workflowId).toBe("wf.other");
    expect(runs[0]).not.toHaveProperty("nodeStates");
    storage.close();
  });

  it("loadRun 未命中返回 undefined", async () => {
    const storage = new SqliteStoragePort(":memory:");
    expect(await storage.loadRun("nope")).toBeUndefined();
    storage.close();
  });

  it("appendEvent / listEvents 往返：插入序、causedBy、nodeId 缺省、unknown payload 字段", async () => {
    const storage = new SqliteStoragePort(":memory:");
    const first = makeEvent("run-a", "e-1", { nodeId: "inspect" });
    const second = makeEvent("run-a", "e-2", {
      type: "plan.rejected",
      nodeId: undefined,
      payload: { reasons: ["未注册能力"], extraUnknown: { a: 1 } },
      causedBy: { eventId: "e-1", nodeId: "plan-gate" },
    });
    await storage.appendEvent(first);
    await storage.appendEvent(second);
    const events = await storage.listEvents("run-a");
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual(first);
    expect(events[1]).toEqual(second);
    expect(events[1]?.nodeId).toBeUndefined();
    expect(events[1]?.causedBy).toEqual({ eventId: "e-1", nodeId: "plan-gate" });
    storage.close();
  });

  it("多 run 隔离：listEvents / listFacts / listAnnotations 只返回本 run 的行", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.appendEvent(makeEvent("run-a", "a-1"));
    await storage.appendEvent(makeEvent("run-b", "b-1", { type: "run.started", payload: {} }));
    await storage.appendFacts([
      FACTS[0]!,
      { ...FACTS[0]!, runId: "run-b", key: "other_run_fact" },
    ]);
    await storage.appendAnnotations([ANNOTATIONS[0]!]);

    expect((await storage.listEvents("run-a")).map((e) => e.eventId)).toEqual(["a-1"]);
    expect((await storage.listEvents("run-b")).map((e) => e.eventId)).toEqual(["b-1"]);
    expect(await storage.listFacts("run-b")).toHaveLength(1);
    expect((await storage.listFacts("run-b"))[0]?.key).toBe("other_run_fact");
    expect((await storage.listFacts("run-a"))[0]?.key).toBe("boundary_edges");
    expect(await storage.listAnnotations("run-b")).toHaveLength(0);
    storage.close();
  });

  it("appendFacts / listFacts 往返：unknown value 结构原样保留", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.appendFacts(FACTS);
    const facts = await storage.listFacts("run-a");
    expect(facts).toEqual(FACTS);
    expect(facts[1]?.value).toEqual({ count: 3, largest: 1200, nested: [1, { deep: true, extra: null }] });
    storage.close();
  });

  it("appendAnnotations / listAnnotations 往返（modelId 可选）", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.appendAnnotations(ANNOTATIONS);
    expect(await storage.listAnnotations("run-a")).toEqual(ANNOTATIONS);
    storage.close();
  });

  it("appendFacts 幂等 upsert：同 (run,node,subject,key) 重跑不产生重复事实", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.appendFacts([FACTS[0]!]);
    await storage.appendFacts([{ ...FACTS[0]!, value: 99, recordedAt: "2026-01-02T00:00:00.000Z" }]);
    const rows = await storage.listFacts("run-a");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBe(99);
    storage.close();
  });

  it("批量追加是原子的：中途失败整批回滚", async () => {
    const storage = new SqliteStoragePort(":memory:");
    const bad = [{ ...FACTS[0]!, key: "k1" }, { ...FACTS[0]!, key: "k2", value: undefined as unknown as number }];
    // 让第二行序列化/绑定失败：key 为 undefined 触发 NOT NULL 约束
    const broken = [bad[0]!, { ...bad[1]!, key: undefined as unknown as string }];
    await expect(storage.appendFacts(broken)).rejects.toThrow();
    expect(await storage.listFacts("run-a")).toHaveLength(0);
    storage.close();
  });

  it("listDecisions 按插入序回读", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.appendDecisions(DECISIONS);
    expect(await storage.listDecisions("run-a")).toEqual(DECISIONS);
    storage.close();
  });

  it("appendDecisions 可写入（含 nodeId 缺省行），空数组为 no-op", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.appendDecisions(DECISIONS);
    await storage.appendDecisions([]);
    expect(await storage.listEvents("run-a")).toHaveLength(0); // 不影响其他表
    storage.close();
  });

  it("JSON 边界：payload 中 undefined 字段被 JSON 规则剔除而非损坏", async () => {
    const storage = new SqliteStoragePort(":memory:");
    await storage.appendEvent(
      makeEvent("run-a", "e-1", { payload: { keep: 1, dropped: undefined } }),
    );
    const [event] = await storage.listEvents("run-a");
    expect(event?.payload).toEqual({ keep: 1 });
    storage.close();
  });
});

describe("SqliteStoragePort (file-backed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "adapters-node-storage-"));
  const dbPath = join(dir, "runs.sqlite");

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("跨实例持久化：写 → close → 重开读回", async () => {
    const first = new SqliteStoragePort(dbPath);
    await first.saveRun(makeSnapshot("run-persist"));
    await first.appendEvent(makeEvent("run-persist", "pe-1", { causedBy: { nodeId: "n1" } }));
    await first.appendFacts([{ ...FACTS[0]!, runId: "run-persist", key: "persist_fact" }]);
    first.close();

    const second = new SqliteStoragePort(dbPath);
    expect(await second.loadRun("run-persist")).toEqual(makeSnapshot("run-persist"));
    const events = await second.listEvents("run-persist");
    expect(events).toHaveLength(1);
    expect(events[0]?.eventId).toBe("pe-1");
    const facts = await second.listFacts("run-persist");
    expect(facts).toHaveLength(1);
    expect(facts[0]?.key).toBe("persist_fact");
    second.close();
  });

  it("重开同一文件的库不重建已有数据（IF NOT EXISTS 幂等）", async () => {
    const storage = new SqliteStoragePort(dbPath);
    await storage.appendEvent(makeEvent("run-persist", "pe-2"));
    const events = await storage.listEvents("run-persist");
    expect(events.map((e) => e.eventId)).toEqual(["pe-1", "pe-2"]);
    storage.close();
  });
});
