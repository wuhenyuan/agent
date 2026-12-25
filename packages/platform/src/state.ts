/**
 * StateManager（规范 §6.6 / D12）：包装 StoragePort。
 * - run/node 状态机迁移校验（非法迁移抛 StateTransitionError）；
 * - 每次迁移后 saveRun 快照（迁移本身同步生效，落盘 promise 可经 save() 等待）；
 * - facts / annotations / decisions 追加持久化（数据分层纪律：LLM 只写 annotations）；
 * - loadRun 供恢复（resume 装载快照 + facts/annotations）。
 */
import type {
  NodeRunState,
  NodeStatus,
  PersistedAnnotation,
  PersistedDecision,
  PersistedFact,
  RunSnapshot,
  RunStatus,
  StoragePort,
  WorkflowDefinition,
} from "@agent-platform/contracts";
import { nowIso } from "./util.js";

const TERMINAL_NODE: ReadonlySet<NodeStatus> = new Set([
  "succeeded",
  "failed",
  "skipped",
  "unknown",
]);

const TERMINAL_RUN: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export function isTerminalNodeStatus(status: NodeStatus): boolean {
  return TERMINAL_NODE.has(status);
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN.has(status);
}

/**
 * run 状态机（§6.6）：created → planned → running ⇄ waiting_approval → completed | failed | cancelled。
 * created→running 允许（无规划阶段的简单流程）；终态无出边。
 */
export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  created: ["planned", "running", "cancelled"],
  planned: ["running", "failed", "cancelled"],
  running: ["waiting_approval", "completed", "failed", "cancelled"],
  waiting_approval: ["running", "failed", "cancelled"],
  completed: [],
  failed: [],
  /** cancelled→running 为 resume 专有恢复迁移（A5：中断 run 续跑完成后落 completed） */
  cancelled: ["running"],
};

/**
 * node 状态机（§6.6）：pending → running → succeeded | failed | skipped | unknown。
 * pending→failed 允许：节点可在进入 running 前失败（输入 schema 违例 / capability 未注册 /
 * G1 拒绝 / 预算不足等前置校验失败）——§6.1 这类结果是 failed 终态而非 skipped。
 * failed→pending/running 供自动重试重新武装；running→pending 供 resume 重置（§12.3 A5）。
 * unknown 是合法终态：检测未得出结论必须如实呈现。
 */
export const NODE_TRANSITIONS: Readonly<Record<NodeStatus, readonly NodeStatus[]>> = {
  pending: ["running", "skipped", "failed"],
  running: ["succeeded", "failed", "unknown", "skipped", "pending"],
  failed: ["pending", "running"],
  succeeded: [],
  /** unknown(cancelled) 可在 resume 时重置为 pending 重跑（其余 unknown 终态由 resume 逻辑保持不动） */
  unknown: ["pending"],
  skipped: [],
};

export class StateTransitionError extends Error {
  constructor(
    readonly entity: "run" | "node",
    readonly node: string | undefined,
    readonly from: string,
    readonly to: string,
  ) {
    super(
      `illegal ${entity} state transition${node !== undefined ? ` on node "${node}"` : ""}: ${from} -> ${to}`,
    );
    this.name = "StateTransitionError";
  }
}

export interface CreateStateArgs {
  runId: string;
  def: WorkflowDefinition;
  storage: StoragePort;
  clock: () => string;
}

export interface ResumeStateArgs {
  runId: string;
  storage: StoragePort;
  clock: () => string;
}

export class StateManager {
  readonly snapshot: RunSnapshot;
  readonly facts: PersistedFact[] = [];
  readonly annotations: PersistedAnnotation[] = [];
  readonly decisions: PersistedDecision[] = [];

  private lastSave: Promise<void> = Promise.resolve();

  private constructor(
    snapshot: RunSnapshot,
    private readonly storage: StoragePort,
    private readonly clock: () => string,
  ) {
    this.snapshot = snapshot;
  }

  /** 新建 run：全部节点 pending，status=created，立即落一次快照 */
  static async create(args: CreateStateArgs): Promise<StateManager> {
    const now = nowIso(args.clock);
    const nodeStates: Record<string, NodeRunState> = {};
    for (const name of Object.keys(args.def.nodes)) {
      nodeStates[name] = { status: "pending", attempts: 0 };
    }
    const snapshot: RunSnapshot = {
      runId: args.runId,
      workflowId: args.def.id,
      workflowVersion: args.def.version,
      status: "created",
      createdAt: now,
      updatedAt: now,
      nodeStates,
      outputs: {},
      usedModels: [],
    };
    const manager = new StateManager(snapshot, args.storage, args.clock);
    await manager.save();
    return manager;
  }

  /** 恢复：装载快照 + facts/annotations/decisions（完整还原历史决策与数据） */
  static async resume(args: ResumeStateArgs): Promise<StateManager> {
    const snap = await args.storage.loadRun(args.runId);
    if (snap === undefined) {
      throw new Error(`state.resume: run not found: ${args.runId}`);
    }
    const manager = new StateManager(snap, args.storage, args.clock);
    manager.facts.push(...(await args.storage.listFacts(args.runId)));
    manager.annotations.push(...(await args.storage.listAnnotations(args.runId)));
    manager.decisions.push(...(await args.storage.listDecisions(args.runId)));
    return manager;
  }

  private async persist(): Promise<void> {
    this.snapshot.updatedAt = nowIso(this.clock);
    await this.storage.saveRun(structuredClone(this.snapshot));
  }

  /** 迁移同步生效；落盘异步进行，需要确定性时 await save() */
  transitionRun(to: RunStatus): void {
    const from = this.snapshot.status;
    const allowed = RUN_TRANSITIONS[from];
    if (!allowed.includes(to)) {
      throw new StateTransitionError("run", undefined, from, to);
    }
    this.snapshot.status = to;
    this.lastSave = this.persist();
  }

  /** 确保节点条目存在（缺省 pending）；只创建，不做迁移 */
  ensureNode(name: string): NodeRunState {
    const existing = this.snapshot.nodeStates[name];
    if (existing !== undefined) return existing;
    const created: NodeRunState = { status: "pending", attempts: 0 };
    this.snapshot.nodeStates[name] = created;
    this.lastSave = this.persist();
    return created;
  }

  nodeStatus(name: string): NodeStatus {
    return this.ensureNode(name).status;
  }

  /**
   * 节点迁移：非法迁移抛错；进入 running 时 attempts+1 并清空终态残留字段；
   * patch 允许携带 unknownReason / error / supplementRounds。
   */
  transitionNode(name: string, to: NodeStatus, patch?: Partial<NodeRunState>): void {
    const prev = this.ensureNode(name);
    const from = prev.status;
    const allowed = NODE_TRANSITIONS[from];
    if (!allowed.includes(to)) {
      throw new StateTransitionError("node", name, from, to);
    }
    const next: NodeRunState = { ...prev, status: to };
    if (to === "running") {
      next.attempts = prev.attempts + 1;
      next.startedAt = prev.startedAt ?? nowIso(this.clock);
      next.endedAt = undefined;
      next.error = undefined;
      next.unknownReason = undefined;
    }
    if (isTerminalNodeStatus(to)) {
      next.endedAt = nowIso(this.clock);
    }
    if (patch !== undefined) {
      Object.assign(next, patch);
    }
    this.snapshot.nodeStates[name] = next;
    this.lastSave = this.persist();
  }

  /** 不改状态只补字段（如 PlanGate 的 supplementRounds 计数） */
  setNodePatch(name: string, patch: Partial<NodeRunState>): void {
    const prev = this.ensureNode(name);
    this.snapshot.nodeStates[name] = { ...prev, ...patch };
    this.lastSave = this.persist();
  }

  /** 输出必须 JSON 可序列化（快照约束）；调用方负责 round-trip */
  setOutput(key: string, value: unknown): void {
    this.snapshot.outputs[key] = value;
    this.lastSave = this.persist();
  }

  addUsedModel(modelId: string): void {
    const used = this.snapshot.usedModels ?? [];
    if (!used.includes(modelId)) {
      this.snapshot.usedModels = [...used, modelId];
      this.lastSave = this.persist();
    }
  }

  /** 记录各预算维度剩余量（每次扣减后调用，resume 据此续算而非重置满额） */
  setBudgetRemaining(remaining: import("@agent-platform/contracts").BudgetSnapshot): void {
    this.snapshot.budgetRemaining = { ...remaining };
    this.lastSave = this.persist();
  }

  async recordFacts(rows: PersistedFact[]): Promise<void> {
    this.facts.push(...rows);
    await this.storage.appendFacts(rows);
  }

  async recordAnnotation(row: PersistedAnnotation): Promise<void> {
    this.annotations.push(row);
    await this.storage.appendAnnotations([row]);
  }

  async recordDecision(row: PersistedDecision): Promise<void> {
    this.decisions.push(row);
    await this.storage.appendDecisions([row]);
  }

  /** 等待最近一次快照落盘完成 */
  async save(): Promise<void> {
    await this.lastSave;
  }
}
