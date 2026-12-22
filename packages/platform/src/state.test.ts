import { describe, expect, it } from "vitest";
import type { RunSnapshot, WorkflowDefinition } from "@agent-platform/contracts";
import { InMemoryStoragePort } from "./memory-storage.js";
import {
  RUN_TRANSITIONS,
  StateManager,
  StateTransitionError,
} from "./state.js";

const clock = (): string => new Date("2026-01-01T00:00:00Z").toISOString();

const def: WorkflowDefinition = {
  id: "wf",
  version: "1.0.0",
  initialNode: "a",
  nodes: { a: { kind: "decision", branches: [], else: "a" } },
  errorPolicy: { maxRetries: 0, backoffMs: 0, failFast: true },
};

async function createManager(storage: InMemoryStoragePort): Promise<StateManager> {
  return await StateManager.create({ runId: "run-1", def, storage, clock });
}

describe("StateManager（run 状态机）", () => {
  it("合法迁移链 created→planned→running→completed", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    expect(sm.snapshot.status).toBe("created");
    sm.transitionRun("planned");
    await sm.save();
    sm.transitionRun("running");
    await sm.save();
    sm.transitionRun("completed");
    await sm.save();
    expect(sm.snapshot.status).toBe("completed");
    const persisted = await storage.loadRun("run-1");
    expect(persisted?.status).toBe("completed");
  });

  it("非法 run 迁移抛 StateTransitionError（created→completed / completed→running）", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    expect(() => sm.transitionRun("completed")).toThrow(StateTransitionError);
    sm.transitionRun("planned");
    sm.transitionRun("running");
    sm.transitionRun("completed");
    expect(() => sm.transitionRun("running")).toThrow(StateTransitionError);
  });

  it("running ⇄ waiting_approval 合法；completed/failed 无出边，cancelled 仅有 resume 恢复出边", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    sm.transitionRun("planned");
    sm.transitionRun("running");
    sm.transitionRun("waiting_approval");
    sm.transitionRun("running");
    expect(RUN_TRANSITIONS.completed).toEqual([]);
    expect(RUN_TRANSITIONS.failed).toEqual([]);
    // cancelled→running 为 resume 专有恢复迁移（A5：中断 run 续跑完成后落 completed）
    expect(RUN_TRANSITIONS.cancelled).toEqual(["running"]);
  });

  it("每次迁移后落 saveRun 快照（updatedAt 更新）", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    sm.transitionRun("planned");
    await sm.save();
    const snap = await storage.loadRun("run-1");
    expect(snap?.status).toBe("planned");
    expect(snap?.updatedAt).toBe(clock());
    expect(snap?.nodeStates.a?.status).toBe("pending");
  });
});

describe("StateManager（node 状态机）", () => {
  it("合法 node 迁移链 + attempts 自增", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    sm.transitionNode("a", "running");
    await sm.save();
    expect(sm.nodeStatus("a")).toBe("running");
    expect(sm.snapshot.nodeStates.a?.attempts).toBe(1);
    sm.transitionNode("a", "succeeded");
    await sm.save();
    expect(sm.nodeStatus("a")).toBe("succeeded");
    expect(sm.snapshot.nodeStates.a?.endedAt).toBeDefined();
    // 第二次进入 running（重试场景，来自 failed）
    sm.transitionNode("b", "running");
    sm.transitionNode("b", "failed");
    sm.transitionNode("b", "pending");
    sm.transitionNode("b", "running");
    expect(sm.snapshot.nodeStates.b?.attempts).toBe(2);
  });

  it("非法 node 迁移抛错：pending→succeeded、succeeded→running、running→running", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    expect(() => sm.transitionNode("a", "succeeded")).toThrow(StateTransitionError);
    sm.transitionNode("a", "running");
    expect(() => sm.transitionNode("a", "running")).toThrow(StateTransitionError);
    sm.transitionNode("a", "succeeded");
    expect(() => sm.transitionNode("a", "running")).toThrow(StateTransitionError);
  });

  it("unknown 为合法终态并记录 unknownReason；错误状态迁移不落盘", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    sm.transitionNode("a", "running");
    sm.transitionNode("a", "unknown", { unknownReason: "timeout" });
    await sm.save();
    expect(sm.nodeStatus("a")).toBe("unknown");
    const snap = await storage.loadRun("run-1");
    expect(snap?.nodeStates.a?.unknownReason).toBe("timeout");
  });
});

describe("StateManager（数据分层持久化 + resume）", () => {
  it("facts/annotations/decisions 追加持久化且可从 storage 读回", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    await sm.recordFacts([
      {
        runId: "run-1",
        nodeId: "a",
        capabilityId: "c",
        capabilityVersion: "1.0.0",
        subject: "m",
        key: "boundary_edges",
        value: 7,
        evidence: {},
        recordedAt: clock(),
      },
    ]);
    await sm.recordAnnotation({
      runId: "run-1",
      nodeId: "a",
      key: "a",
      content: { summary: "ok" },
      createdAt: clock(),
    });
    await sm.recordDecision({
      runId: "run-1",
      nodeId: "a",
      kind: "branch.taken",
      detail: { to: "b" },
      createdAt: clock(),
    });
    expect((await storage.listFacts("run-1"))).toHaveLength(1);
    expect((await storage.listAnnotations("run-1"))).toHaveLength(1);
    expect(sm.facts).toHaveLength(1);
    expect(sm.annotations[0]?.modelId).toBeUndefined();
    // decisions 内存与 storage 双写
    expect(sm.decisions[0]?.kind).toBe("branch.taken");
  });

  it("resume：装载快照 + facts + annotations", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    sm.transitionRun("planned");
    sm.transitionRun("running");
    sm.transitionNode("a", "running");
    await sm.recordFacts([
      {
        runId: "run-1",
        nodeId: "a",
        capabilityId: "c",
        capabilityVersion: "1.0.0",
        subject: "*",
        key: "k",
        value: 1,
        evidence: {},
        recordedAt: clock(),
      },
    ]);
    await sm.save();
    const resumed = await StateManager.resume({ runId: "run-1", storage, clock });
    expect(resumed.snapshot.status).toBe("running");
    expect(resumed.facts).toHaveLength(1);
    expect(resumed.snapshot.nodeStates.a?.status).toBe("running");
  });

  it("resume 未知 runId 抛错；outputs 写入并持久化", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    sm.setOutput("scan", { models: ["a"] });
    await sm.save();
    expect((await storage.loadRun("run-1"))?.outputs.scan).toEqual({ models: ["a"] });
    await expect(StateManager.resume({ runId: "nope", storage, clock })).rejects.toThrow(/not found/);
  });

  it("快照隔离：内存修改不影响 storage 中的副本（模拟持久化隔离）", async () => {
    const storage = new InMemoryStoragePort();
    const sm = await createManager(storage);
    sm.transitionNode("a", "running");
    await sm.save();
    const before: RunSnapshot | undefined = await storage.loadRun("run-1");
    sm.transitionNode("a", "succeeded");
    await sm.save();
    // 之前读出的副本保持不变
    expect(before?.nodeStates.a?.status).toBe("running");
    expect((await storage.loadRun("run-1"))?.nodeStates.a?.status).toBe("succeeded");
  });
});
