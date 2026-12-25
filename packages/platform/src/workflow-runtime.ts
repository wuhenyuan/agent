/**
 * Workflow Runtime（规范 §6.5 / §6.6 / D4 / D5 / D9 / D10）：解释执行 WorkflowDefinition。
 *
 * V1 控制流语义（内核定义，契约未显式给出 next 边）：
 *   - 基准顺序 = nodes 记录的键顺序（线性 fall-through）；
 *   - 路由节点跳转：decision → 命中 branch / else；planGate → afterSupplement / defaultBranch；parallel → join；
 *   - 被跳过的区间内仍为 pending 的节点标记 skipped（reason="branch_not_taken"）；
 *   - 互斥多节点分支用"空 branches 的 decision 作为无条件 join"表达（见测试与报告）；
 *   - ParallelNode V1 顺序执行 branches（语义保留：branches 之间未来可并行，Q5）；
 *   - 已是终态（succeeded/failed/unknown/skipped）的非路由节点直接跳过——resume 与分支回走共用该语义。
 *
 * run 状态机 §6.6：created → planned → running ⇄ waiting_approval → completed | failed | cancelled。
 * require_approval 使 run 进入 waiting_approval，经 KernelConfig.approval 裁决：deny 按该次调用 policy 拒绝处理，approve 继续。
 */
import type {
  ApprovalHandler,
  BudgetHandle,
  CapabilityBinding,
  CapabilityError,
  CapabilityNode,
  CapabilityRegistry,
  DetectionPlan,
  FilesystemPort,
  NodeInputSpec,
  NodeRunState,
  PersistedDecision,
  PersistedFact,
  PlanGateNode,
  PlanStep,
  PolicyEngine,
  PolicyEvaluationPoint,
  PolicySubject,
  RunStatus,
  ScopedFileSystem,
  ScopedLogger,
  StoragePort,
  WorkflowDefinition,
  WorkflowNode,
} from "@agent-platform/contracts";
import { dedupeKey, stableStringify } from "@agent-platform/contracts";
import type { AgentNode } from "@agent-platform/contracts";
import type { InProcessEventBus, RunEventEmitter } from "./events.js";
import { EventFactory } from "./events.js";
import type { ExecutionExtras, KernelExecutionManager } from "./execution.js";
import type { KernelObservability } from "./observability.js";
import { DETECTION_PLAN_JSON_SCHEMA } from "./plan-schema.js";
import type { RunOutcome } from "./run-outcome.js";
import { validateJsonSchema } from "./schema.js";
import { StateManager, isTerminalNodeStatus, isTerminalRunStatus } from "./state.js";
import { InMemoryScopedStorage } from "./scoped-storage.js";
import { deepEqual, generateRunId, getPath, jsonRoundTrip, nowIso, sleep } from "./util.js";
import type { AgentNodeOutcome, AgentRuntime } from "./agent-runtime.js";

export interface WorkflowRuntimeDeps {
  registry: CapabilityRegistry;
  policy: PolicyEngine;
  storage: StoragePort;
  bus: InProcessEventBus;
  clock: () => string;
  execution: KernelExecutionManager;
  agent: AgentRuntime;
  observability: KernelObservability;
  budgetFactory(
    budget?: import("@agent-platform/contracts").WorkflowBudget,
    restored?: import("@agent-platform/contracts").BudgetSnapshot,
  ): BudgetHandle;
  approval?: ApprovalHandler;
  filesystem?: FilesystemPort;
  capabilityFsRoots?: readonly string[];
  getLogger?(runId: string, nodeId: string): ScopedLogger;
  /**
   * 内核扩展：组合根注入的额外 ref 输出源（机制领域无关，领域投影在组合根装配——内核不感知领域）。
   * 解析兜底：path === key 或 path 以 "<key>." 开头时调用 provider(view)；
   * path === key 返回整个结果，否则对结果按余下点路径取字段。
   * 注册键不得与既有语法前缀（input / nodes. / facts:）重合——既有分支优先，冲突时注入源永不生效。
   */
  refSources?: Record<string, RefSourceProvider>;
}

/** refSources provider 可见的 run 只读视图（全部来自内核已持久化状态，规范 §6.6 数据分层） */
export interface RefSourceView {
  readonly runId: string;
  readonly workflowId: string;
  readonly workflowVersion: string;
  /** run 顶层输入（同 "input" ref） */
  readonly input: Readonly<Record<string, unknown>>;
  /** 节点输出（键 = outputAs ?? 节点名） */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** 已累积的全部 facts（追加序，只读） */
  readonly facts: readonly PersistedFact[];
  /** 节点状态机当前值 */
  readonly nodeStates: Readonly<Record<string, NodeRunState>>;
}

export type RefSourceProvider = (view: RefSourceView) => unknown;

/** run 顶层输入的保留输出键：快照持久化后 resume 也能解析 "input.*" 引用（内核约定） */
export const RUN_INPUT_OUTPUT_KEY = "__input__";

const MAX_WALK_STEPS = 10_000;

type StepResult =
  | { kind: "next" }
  | { kind: "goto"; target: string }
  | { kind: "run_failed"; code: string; message: string }
  | { kind: "cancelled" };

interface RunCtx {
  def: WorkflowDefinition;
  runId: string;
  input: Record<string, unknown>;
  state: StateManager;
  budget: BudgetHandle;
  factory: EventFactory;
  emit: RunEventEmitter;
  controller: AbortController;
  /** 已成功执行的 capability+input 去重表（dedupeKey → 首次产出节点） */
  dedupe: Map<string, { node: string; outputKey: string }>;
}

export class WorkflowRuntime {
  private readonly active = new Map<string, AbortController>();

  constructor(private readonly deps: WorkflowRuntimeDeps) {}

  cancelActive(runId: string): void {
    this.active.get(runId)?.abort();
  }

  async run(def: WorkflowDefinition, input: Record<string, unknown>): Promise<RunOutcome> {
    this.assertDefinition(def);
    const runId = generateRunId(def.id);
    const state = await StateManager.create({
      runId,
      def,
      storage: this.deps.storage,
      clock: this.deps.clock,
    });
    return await this.executeRun(def, input, state, runId, "run");
  }

  /**
   * resume（§12.3 A5）：loadRun → 校验 workflowId/version 一致（不一致抛错）→
   * 终态节点直接跳过（outputs 从快照恢复）→ pending/running 重置为 pending →
   * 从 initialNode 重走控制流，只执行未完成节点。
   * 语义说明：对任何 run 状态都可 resume（幂等重驱动）——终态 run 重走时全部节点被跳过、
   * 直接再落一次 completed；错误只在 workflowId/version 不一致与未知 runId 时抛出（任务口径）。
   */
  async resume(def: WorkflowDefinition, runId: string): Promise<RunOutcome> {
    this.assertDefinition(def);
    const snap = await this.deps.storage.loadRun(runId);
    if (snap === undefined) {
      throw new Error(`resume: run not found: ${runId}`);
    }
    if (snap.workflowId !== def.id || snap.workflowVersion !== def.version) {
      throw new Error(
        `resume: workflow mismatch for run ${runId}: snapshot ${snap.workflowId}@${snap.workflowVersion} vs definition ${def.id}@${def.version}`,
      );
    }
    const state = await StateManager.resume({
      runId,
      storage: this.deps.storage,
      clock: this.deps.clock,
    });
    // pending/running 重置为 pending（running→pending 为 resume 专有迁移）
    for (const [name, ns] of Object.entries(state.snapshot.nodeStates)) {
      if (ns.status === "running") {
        state.transitionNode(name, "pending");
        await state.save();
      } else if (ns.status === "unknown" && ns.unknownReason === "cancelled") {
        // 取消不是检测结论：resume 时重置为 pending 重跑（与被 kill 的 running 节点语义一致）
        state.transitionNode(name, "pending", { unknownReason: undefined });
        await state.save();
      }
    }
    // cancelled→running 为 resume 专有恢复迁移：中断 run 续跑完成后应落 completed
    if (state.snapshot.status === "cancelled") {
      state.transitionRun("running");
      await state.save();
    }
    // §7.2 清理：恢复时回收已知临时执行目录（孤儿目录/进程）
    await this.deps.execution.reconcile();
    return await this.executeRun(def, {}, state, runId, "resume");
  }

  // ------------------------------------------------------------------

  private async executeRun(
    def: WorkflowDefinition,
    input: Record<string, unknown>,
    state: StateManager,
    runId: string,
    mode: "run" | "resume",
  ): Promise<RunOutcome> {
    // resume 时以已有事件数为种子，eventId 单调计数不撞号
    const priorEventCount =
      mode === "resume" ? (await this.deps.storage.listEvents(runId)).length : 0;
    const factory = new EventFactory(runId, this.deps.clock, priorEventCount);
    const restoredBudget = mode === "resume" ? state.snapshot.budgetRemaining : undefined;
    const innerBudget = this.deps.budgetFactory(def.budget, restoredBudget);
    // 预算包装：每次扣减后把剩余量写回快照，resume 续算而非重置满额
    const budget: BudgetHandle = {
      snapshot: () => innerBudget.snapshot(),
      charge: (kind, amount) => {
        innerBudget.charge(kind, amount);
        state.setBudgetRemaining(innerBudget.snapshot());
      },
      canAfford: (tier) => innerBudget.canAfford(tier),
    };
    const ctx: RunCtx = {
      def,
      runId,
      input,
      state,
      budget,
      factory,
      emit: async (): Promise<void> => undefined,
      controller: new AbortController(),
      dedupe: new Map(),
    };
    ctx.emit = async (type, payload, opts) => {
      const event = factory.next(type, payload, opts);
      this.deps.bus.publish(event);
      this.deps.observability.logEvent(event);
      await this.deps.storage.appendEvent(event);
    };
    this.active.set(runId, ctx.controller);
    this.deps.observability.beginRun(runId, def.id);
    let status: RunStatus = state.snapshot.status;
    try {
      if (mode === "run") {
        await ctx.emit("run.started", {
          workflowId: def.id,
          workflowVersion: def.version,
        });
        // 顶层输入落在保留输出键上：快照持久化，resume 后 "input.*" 引用仍可用
        state.setOutput(RUN_INPUT_OUTPUT_KEY, jsonRoundTrip(input));
        state.transitionRun("planned");
        await state.save();
        await ctx.emit("run.planned", {
          workflowId: def.id,
          workflowVersion: def.version,
        });
        state.transitionRun("running");
        await state.save();
      } else {
        // resume：created/planned/waiting_approval → running；已在 running 或终态则不再迁移
        const current = state.snapshot.status;
        if (current !== "running" && !isTerminalRunStatus(current)) {
          state.transitionRun("running");
          await state.save();
        }
        await this.rebuildDedupeFromEvents(ctx);
      }

      let result: "completed" | "failed" | "cancelled";
      try {
        result = await this.walk(ctx);
      } catch (err) {
        result = await this.failRun(
          ctx,
          "KERNEL_INTERNAL",
          err instanceof Error ? err.message : String(err),
        );
      }
      status = await this.finalize(ctx, result);
    } finally {
      await state.save().catch(() => undefined);
      this.active.delete(runId);
      this.deps.observability.endRun(runId, status ?? "failed");
    }
    return this.buildOutcome(runId, status, state);
  }

  /** 从持久化事件重建去重表（capability.completed payload 携带 dedupeKey + outputKey）；必须 await */
  private async rebuildDedupeFromEvents(ctx: RunCtx): Promise<void> {
    const events = await this.deps.storage.listEvents(ctx.runId);
    for (const event of events) {
      if (event.type !== "capability.completed") continue;
      const payload = event.payload as {
        status?: string;
        dedupeKey?: string;
        outputKey?: string;
        node?: string;
      };
      if (payload.status === "succeeded" && typeof payload.dedupeKey === "string") {
        ctx.dedupe.set(payload.dedupeKey, {
          node: payload.node ?? event.nodeId ?? "",
          outputKey: payload.outputKey ?? payload.node ?? event.nodeId ?? "",
        });
      }
    }
  }

  private async finalize(
    ctx: RunCtx,
    result: "completed" | "failed" | "cancelled",
  ): Promise<RunStatus> {
    const state = ctx.state;
    if (result === "completed") {
      // 仅当本次真正发生终态迁移时才发 run.completed（resume 已 failed/completed 的 run 不重复发）
      if (!isTerminalRunStatus(state.snapshot.status)) {
        state.transitionRun("completed");
        await state.save();
        await ctx.emit("run.completed", {
          outputs: Object.keys(state.snapshot.outputs),
        });
      }
    } else if (result === "cancelled") {
      if (!isTerminalRunStatus(state.snapshot.status)) {
        state.transitionRun("cancelled");
        await state.save();
        await ctx.emit("run.cancelled", { reason: "cancelled by caller" });
      }
    }
    // failed 已在 failRun 内完成迁移与 run.failed 事件
    return state.snapshot.status;
  }

  private async failRun(
    ctx: RunCtx,
    code: string,
    message: string,
  ): Promise<"failed"> {
    if (!isTerminalRunStatus(ctx.state.snapshot.status)) {
      ctx.state.transitionRun("failed");
      await ctx.state.save();
    }
    await ctx.emit("run.failed", {
      error: { code, category: "permanent", message, retryable: false },
    });
    return "failed";
  }

  private async cancelRun(ctx: RunCtx): Promise<"cancelled"> {
    if (!isTerminalRunStatus(ctx.state.snapshot.status)) {
      ctx.state.transitionRun("cancelled");
      await ctx.state.save();
    }
    await ctx.emit("run.cancelled", { reason: "cancelled by caller" });
    return "cancelled";
  }

  private buildOutcome(
    runId: string,
    status: RunStatus,
    state: StateManager,
  ): RunOutcome {
    return {
      runId,
      status,
      outputs: state.snapshot.outputs,
      facts: [...state.facts],
      annotations: [...state.annotations],
      decisions: [...state.decisions],
      usedModels: [...(state.snapshot.usedModels ?? [])],
    };
  }

  // ------------------------------------------------------------------
  // 控制流

  private async walk(ctx: RunCtx): Promise<"completed" | "failed" | "cancelled"> {
    const order = Object.keys(ctx.def.nodes);
    const indexOf = (name: string): number => order.indexOf(name);
    const cursorStart = indexOf(ctx.def.initialNode);
    if (cursorStart < 0) {
      return await this.failRun(
        ctx,
        "INVALID_WORKFLOW",
        `initialNode "${ctx.def.initialNode}" not present in nodes`,
      );
    }
    let cursor = cursorStart;
    let steps = 0;
    while (cursor >= 0 && cursor < order.length) {
      if (ctx.controller.signal.aborted) return await this.cancelRun(ctx);
      steps += 1;
      if (steps > MAX_WALK_STEPS) {
        return await this.failRun(
          ctx,
          "WALK_LIMIT_EXCEEDED",
          `control flow exceeded ${MAX_WALK_STEPS} steps (loop guard)`,
        );
      }
      const name = order[cursor] as string;
      const node = ctx.def.nodes[name] as WorkflowNode;
      let step: StepResult;
      try {
        step = await this.stepNode(ctx, name, node);
      } catch (err) {
        step = {
          kind: "run_failed",
          code: "KERNEL_INTERNAL",
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (step.kind === "next") {
        cursor += 1;
        continue;
      }
      if (step.kind === "run_failed") {
        return await this.failRun(ctx, step.code, step.message);
      }
      if (step.kind === "cancelled") {
        return await this.cancelRun(ctx);
      }
      // goto：被跳过区间内的 pending 节点标记 skipped（branch_not_taken）
      const targetIndex = indexOf(step.target);
      if (targetIndex < 0) {
        return await this.failRun(
          ctx,
          "UNKNOWN_BRANCH_TARGET",
          `branch target "${step.target}" not present in nodes`,
        );
      }
      for (let k = cursor + 1; k < targetIndex; k++) {
        const skippedName = order[k] as string;
        const st = ctx.state.ensureNode(skippedName);
        if (st.status === "pending") {
          ctx.state.transitionNode(skippedName, "skipped");
          await ctx.state.save();
          await ctx.emit(
            "node.skipped",
            { node: skippedName, reason: "branch_not_taken" },
            { nodeId: skippedName },
          );
        }
      }
      cursor = targetIndex;
    }
    // 控制流走完但 run 已被取消（如最后节点执行期间收到 cancel）→ 落 cancelled 而非 completed
    if (ctx.controller.signal.aborted) return await this.cancelRun(ctx);
    return "completed";
  }

  private async stepNode(
    ctx: RunCtx,
    name: string,
    node: WorkflowNode,
  ): Promise<StepResult> {
    switch (node.kind) {
      case "decision":
        return await this.runDecisionNode(ctx, name, node);
      case "planGate": {
        const st = ctx.state.ensureNode(name);
        // 已有决定的 gate 重入（resume / 回走）直接按既定方向跳转
        if (st.status === "succeeded") return { kind: "goto", target: node.afterSupplement };
        if (st.status === "failed") return { kind: "goto", target: node.defaultBranch };
        return await this.runPlanGateNode(ctx, name, node);
      }
      case "parallel": {
        const st = ctx.state.ensureNode(name);
        if (isTerminalNodeStatus(st.status)) return { kind: "goto", target: node.join };
        return await this.runParallelNode(ctx, name, node);
      }
      case "capability": {
        const st = ctx.state.ensureNode(name);
        if (isTerminalNodeStatus(st.status)) return { kind: "next" };
        return await this.runCapabilityNode(ctx, name, node);
      }
      case "agent": {
        const st = ctx.state.ensureNode(name);
        if (isTerminalNodeStatus(st.status)) return { kind: "next" };
        return await this.runAgentNodeStep(ctx, name, node);
      }
    }
  }

  // ------------------------------------------------------------------
  // DecisionNode：确定性分支（不经过 LLM）

  private async runDecisionNode(
    ctx: RunCtx,
    name: string,
    node: Extract<WorkflowNode, { kind: "decision" }>,
  ): Promise<StepResult> {
    const st = ctx.state.ensureNode(name);
    const fresh = st.status === "pending";
    if (fresh) {
      this.deps.observability.beginNode(ctx.runId, name);
      await ctx.emit("node.started", { node: name, kind: "decision" }, { nodeId: name });
      ctx.state.transitionNode(name, "running");
      await ctx.state.save();
    }
    // decision 是纯函数：重入（resume）时重新求值即可，结果确定一致
    for (let i = 0; i < node.branches.length; i++) {
      const branch = node.branches[i] as { when: Record<string, unknown>; to: string };
      if (this.matchCondition(ctx, branch.when)) {
        if (fresh) {
          ctx.state.transitionNode(name, "succeeded");
          await ctx.state.save();
          await ctx.emit(
            "node.completed",
            { node: name, status: "succeeded", branch: i, to: branch.to },
            { nodeId: name },
          );
          this.deps.observability.endNode(ctx.runId, name, "succeeded");
        }
        await this.recordDecision(ctx, "branch.taken", {
          node: name,
          branch: i,
          to: branch.to,
        }, name);
        return { kind: "goto", target: branch.to };
      }
    }
    if (fresh) {
      ctx.state.transitionNode(name, "succeeded");
      await ctx.state.save();
      await ctx.emit(
        "node.completed",
        { node: name, status: "succeeded", branch: "else", to: node.else },
        { nodeId: name },
      );
      this.deps.observability.endNode(ctx.runId, name, "succeeded");
    }
    await this.recordDecision(ctx, "branch.taken", {
      node: name,
      branch: "else",
      to: node.else,
    }, name);
    return { kind: "goto", target: node.else };
  }

  private matchCondition(
    ctx: RunCtx,
    when: {
      factEquals?: { subject?: string; key: string; value: unknown };
      nodeStatusEquals?: { node: string; status: import("@agent-platform/contracts").NodeStatus };
      outputEquals?: { node: string; path?: string; value: unknown };
    },
  ): boolean {
    if (when.factEquals !== undefined) {
      const cond = when.factEquals;
      return ctx.state.facts.some(
        (f) =>
          (cond.subject === undefined || f.subject === cond.subject) &&
          f.key === cond.key &&
          deepEqual(f.value, cond.value),
      );
    }
    if (when.nodeStatusEquals !== undefined) {
      const cond = when.nodeStatusEquals;
      const st = ctx.state.snapshot.nodeStates[cond.node];
      return (st?.status ?? "pending") === cond.status;
    }
    if (when.outputEquals !== undefined) {
      const cond = when.outputEquals;
      const out = ctx.state.snapshot.outputs[cond.node];
      if (out === undefined) return false;
      const r = getPath(out, cond.path ?? "");
      return r.found && deepEqual(r.value, cond.value);
    }
    return false;
  }

  // ------------------------------------------------------------------
  // CapabilityNode：G1 → 去重 → 预算 → ExecutionManager → 重试/超时/输出落盘

  private async runCapabilityNode(
    ctx: RunCtx,
    name: string,
    node: CapabilityNode,
  ): Promise<StepResult> {
    const { state, budget } = ctx;
    this.deps.observability.beginNode(ctx.runId, name);
    await ctx.emit("node.started", { node: name, kind: "capability" }, { nodeId: name });
    // 进入 running 的迁移在执行循环内做（G1/去重/预算检查期间保持 pending/failed→pending 状态）

    const failNode = async (error: CapabilityError): Promise<StepResult> => {
      state.transitionNode(name, "failed", { error });
      await state.save();
      await ctx.emit(
        "capability.failed",
        { node: name, capabilityId: node.capabilityRef.id, error },
        { nodeId: name },
      );
      await ctx.emit(
        "node.completed",
        { node: name, status: "failed", error },
        { nodeId: name },
      );
      this.deps.observability.endNode(ctx.runId, name, "failed");
      // failFast 决定 run 是否终止；否则失败节点照常走控制流（decision 可按 nodeStatusEquals 路由）
      return ctx.def.errorPolicy.failFast
        ? { kind: "run_failed", code: error.code, message: error.message }
        : { kind: "next" };
    };

    // 1. Registry 解析版本区间
    const binding = this.deps.registry.get(node.capabilityRef.id, node.capabilityRef.versionRange);
    if (binding === undefined) {
      return await failNode({
        code: "CAPABILITY_NOT_FOUND",
        category: "permanent",
        message: `capability "${node.capabilityRef.id}" not registered for range "${node.capabilityRef.versionRange}"`,
        retryable: false,
      });
    }
    const descriptor = binding.descriptor;
    const tier = descriptor.executionHints.costTier;
    const outputKey = node.outputAs ?? name;

    // 2. 输入解析 + 输入 schema 校验（capability I/O 边界）
    let input: unknown;
    try {
      input = this.resolveInput(node.input, ctx, name);
    } catch (err) {
      return await failNode({
        code: "INPUT_REF_UNRESOLVED",
        category: "permanent",
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
      });
    }
    const inputIssues = validateJsonSchema(descriptor.inputSchema, input);
    if (inputIssues.length > 0) {
      return await failNode({
        code: "INPUT_SCHEMA_VIOLATION",
        category: "permanent",
        message: `input failed inputSchema of "${descriptor.id}"`,
        detail: inputIssues,
        retryable: false,
      });
    }

    // 3. G1 policy（capability.dispatch）
    const g1 = this.deps.policy.evaluate("capability.dispatch", {
      subject: { capability: descriptor.id },
      budgetWithin: budget.canAfford(tier),
    });
    await ctx.emit(
      "policy.evaluated",
      {
        point: "capability.dispatch",
        effect: g1.effect,
        matchedRule: g1.matchedRule,
        subject: descriptor.id,
      },
      { nodeId: name },
    );
    if (g1.effect === "deny") {
      await ctx.emit(
        "policy.denied",
        { point: "capability.dispatch", subject: descriptor.id, reason: g1.reason },
        { nodeId: name },
      );
      return await failNode({
        code: "POLICY_DENIED",
        category: "policy",
        message: g1.reason,
        retryable: false,
      });
    }
    if (g1.effect === "require_approval") {
      const verdict = await this.requestApproval(
        ctx,
        { capability: descriptor.id },
        "capability.dispatch",
        g1.reason,
      );
      if (verdict === "deny") {
        await ctx.emit(
          "policy.denied",
          { point: "capability.dispatch", subject: descriptor.id, reason: `approval denied: ${g1.reason}` },
          { nodeId: name },
        );
        return await failNode({
          code: "POLICY_DENIED",
          category: "policy",
          message: `approval denied: ${g1.reason}`,
          retryable: false,
        });
      }
    }

    // 4. 去重：相同 capability+input 已成功 → skipped（复用既有输出）。
    //    契约缺口说明：CapabilityNode 上没有 allowRetry 字段（契约冻结不可改），
    //    "allowRetry" 只存在于 PlanGateNode（作用于补充步骤）；节点级去重因此不可逐节点关闭。
    const key = dedupeKey(descriptor.id, stableStringify(input));
    const prior = ctx.dedupe.get(key);
    if (prior !== undefined) {
      state.transitionNode(name, "skipped");
      await state.save();
      await ctx.emit(
        "node.skipped",
        { node: name, reason: "dedupe", priorNode: prior.node, dedupeKey: key },
        { nodeId: name },
      );
      await this.recordDecision(ctx, "capability.dedupe_skipped", {
        node: name,
        capabilityId: descriptor.id,
        dedupeKey: key,
        priorNode: prior.node,
      }, name);
      const priorOutput = ctx.state.snapshot.outputs[prior.outputKey];
      if (priorOutput !== undefined) {
        state.setOutput(outputKey, priorOutput);
      }
      this.deps.observability.endNode(ctx.runId, name, "skipped");
      return { kind: "next" };
    }

    // 5. 预算
    if (!budget.canAfford(tier)) {
      await ctx.emit(
        "budget.exceeded",
        { node: name, capabilityId: descriptor.id, costTier: tier },
        { nodeId: name },
      );
      return await failNode({
        code: "BUDGET_EXCEEDED",
        category: "resource",
        message: `budget cannot afford ${tier} capability "${descriptor.id}"`,
        retryable: false,
      });
    }

    // 6. 执行（含 transient+idempotent 自动重试）
    const maxAttempts = 1 + ctx.def.errorPolicy.maxRetries;
    const startedAtMs = Date.now();
    for (;;) {
      // 取消可发生在重试退避期间：每次尝试前先检查，避免取消后又派发下一次调用
      if (ctx.controller.signal.aborted) return { kind: "cancelled" };
      state.transitionNode(name, "running");
      await state.save();
      budget.charge("capability_invocations", 1);
      const attempt = state.ensureNode(name).attempts;
      const controller = new AbortController();
      const onOuterAbort = (): void => {
        controller.abort();
      };
      ctx.controller.signal.addEventListener("abort", onOuterAbort, { once: true });

      await ctx.emit(
        "capability.invoked",
        {
          node: name,
          capabilityId: descriptor.id,
          version: descriptor.version,
          attempt,
          costTier: tier,
        },
        { nodeId: name },
      );
      const spanId = this.deps.observability.beginLeaf(ctx.runId, name, "capability", descriptor.id);
      const extras: ExecutionExtras = {
        budget,
        getScopedStorage: () => this.scopedStorage(ctx.runId),
        getLogger: (runId, nodeId) => this.loggerFor(runId, nodeId),
        buildCapabilityFs: (capDescriptor) =>
          this.buildCapabilityFs(capDescriptor.id),
        emitDomainEvent: (runId, nodeId, type, payload) => {
          void ctx.emit(
            "capability.progress",
            { node: nodeId, domainEvent: type, payload },
            { nodeId },
          );
        },
      };
      const { handle, done } = this.deps.execution.startAwait(
        binding,
        {
          runId: ctx.runId,
          nodeId: name,
          descriptor,
          input,
          timeoutMs: node.timeoutMs ?? descriptor.executionHints.timeoutMs,
          signal: controller.signal,
        },
        extras,
      );
      // 取消时显式调 execution.cancel：不响应 signal 的执行器也会被标记 cancelled 并终止等待
      const cancelThisAttempt = (): void => {
        void handle.cancel("graceful");
      };
      if (ctx.controller.signal.aborted) cancelThisAttempt();
      else ctx.controller.signal.addEventListener("abort", cancelThisAttempt, { once: true });
      // 进度事件实时转发为 capability.progress（终态事件经 done 等待）
      handle.onEvent((e) => {
        if (e.kind !== "progress") return;
        void ctx.emit(
          "capability.progress",
          { node: name, capabilityId: descriptor.id, ...e.progress },
          { nodeId: name },
        );
      });
      const ev = await done;
      ctx.controller.signal.removeEventListener("abort", onOuterAbort);
      ctx.controller.signal.removeEventListener("abort", cancelThisAttempt);

      if (ev.kind === "timedout") {
        // 超时是 unknown 一等结果，不重试
        state.transitionNode(name, "unknown", { unknownReason: "timeout" });
        await state.save();
        await ctx.emit(
          "capability.completed",
          { node: name, status: "unknown", reason: "timeout", capabilityId: descriptor.id, version: descriptor.version },
          { nodeId: name },
        );
        await ctx.emit(
          "node.completed",
          { node: name, status: "unknown", unknownReason: "timeout" },
          { nodeId: name },
        );
        this.deps.observability.endLeaf(spanId, "unknown");
        this.deps.observability.endNode(ctx.runId, name, "unknown");
        this.metricCapability(startedAtMs, tier, "unknown", descriptor.id, descriptor.version);
        return ctx.controller.signal.aborted ? { kind: "cancelled" } : { kind: "next" };
      }
      if (ev.kind === "cancelled") {
        state.transitionNode(name, "unknown", { unknownReason: "cancelled" });
        await state.save();
        await ctx.emit(
          "capability.completed",
          { node: name, status: "unknown", reason: "cancelled", capabilityId: descriptor.id },
          { nodeId: name },
        );
        await ctx.emit(
          "node.completed",
          { node: name, status: "unknown", unknownReason: "cancelled" },
          { nodeId: name },
        );
        this.deps.observability.endLeaf(spanId, "cancelled");
        this.deps.observability.endNode(ctx.runId, name, "cancelled");
        this.metricCapability(startedAtMs, tier, "cancelled", descriptor.id, descriptor.version);
        return { kind: "cancelled" };
      }
      if (ev.kind === "failed") {
        const outcome = await this.handleCapabilityFailure(
          ctx, name, descriptor, spanId, maxAttempts,
          ev.error ?? {
            code: "EXECUTION_FAILED",
            category: "permanent",
            message: "execution failed without error detail",
            retryable: false,
          },
        );
        if (outcome.action === "retry") continue;
        this.metricCapability(startedAtMs, tier, "failed", descriptor.id, descriptor.version);
        return await failNode(outcome.error);
      }
      if (ev.kind === "completed") {
        const result = ev.result;
        if (result !== undefined && result.status === "failed") {
          const outcome = await this.handleCapabilityFailure(
            ctx, name, descriptor, spanId, maxAttempts,
            result.error,
          );
          if (outcome.action === "retry") continue;
          this.metricCapability(startedAtMs, tier, "failed", descriptor.id, descriptor.version);
          return await failNode(outcome.error);
        }
        if (result === undefined) {
          return await failNode({
            code: "EXECUTION_FAILED",
            category: "permanent",
            message: "execution completed without a result payload",
            retryable: false,
          });
        }
        if (result.status === "unknown") {
          if (result.facts !== undefined && result.facts.length > 0) {
            await state.recordFacts(
              result.facts.map((f) => this.toPersistedFact(ctx, name, descriptor, f)),
            );
          }
          if (result.partial !== undefined && result.partial !== null) {
            state.setOutput(outputKey, jsonRoundTrip(result.partial));
          }
          state.transitionNode(name, "unknown", { unknownReason: result.reason });
          await state.save();
          await ctx.emit(
            "capability.completed",
            { node: name, status: "unknown", reason: result.reason, capabilityId: descriptor.id, version: descriptor.version },
            { nodeId: name },
          );
          await ctx.emit(
            "node.completed",
            { node: name, status: "unknown", unknownReason: result.reason },
            { nodeId: name },
          );
          this.deps.observability.endLeaf(spanId, "unknown");
          this.deps.observability.endNode(ctx.runId, name, "unknown");
          this.metricCapability(startedAtMs, tier, "unknown", descriptor.id, descriptor.version);
          return { kind: "next" };
        }

        // succeeded：输出 schema 校验 → JSON 可序列化 → 落 outputs + facts → 去重表
        const outputIssues = validateJsonSchema(descriptor.outputSchema, result.output);
        if (outputIssues.length > 0) {
          this.deps.observability.endLeaf(spanId, "failed");
          this.metricCapability(startedAtMs, tier, "failed", descriptor.id, descriptor.version);
          return await failNode({
            code: "OUTPUT_SCHEMA_VIOLATION",
            category: "permanent",
            message: `output failed outputSchema of "${descriptor.id}"`,
            detail: outputIssues,
            retryable: false,
          });
        }
        let serializableOutput: unknown;
        try {
          serializableOutput = jsonRoundTrip(result.output);
        } catch (err) {
          this.deps.observability.endLeaf(spanId, "failed");
          return await failNode({
            code: "OUTPUT_NOT_SERIALIZABLE",
            category: "permanent",
            message: err instanceof Error ? err.message : String(err),
            retryable: false,
          });
        }
        if (result.facts !== undefined && result.facts.length > 0) {
          await state.recordFacts(
            result.facts.map((f) => this.toPersistedFact(ctx, name, descriptor, f)),
          );
        }
        state.setOutput(outputKey, serializableOutput);
        state.transitionNode(name, "succeeded");
        await state.save();
        ctx.dedupe.set(key, { node: name, outputKey });
        const durationMs = Date.now() - startedAtMs;
        await ctx.emit(
          "capability.completed",
          {
            node: name,
            status: "succeeded",
            capabilityId: descriptor.id,
            version: descriptor.version,
            durationMs,
            costTier: tier,
            dedupeKey: key,
            outputKey,
          },
          { nodeId: name },
        );
        await ctx.emit(
          "node.completed",
          { node: name, status: "succeeded", durationMs },
          { nodeId: name },
        );
        this.deps.observability.endLeaf(spanId, "succeeded", {
          capabilityId: descriptor.id,
          version: descriptor.version,
        });
        this.deps.observability.endNode(ctx.runId, name, "succeeded");
        this.metricCapability(durationMs, tier, "succeeded", descriptor.id, descriptor.version);
        return { kind: "next" };
      }
      // 其余终态 kinds 已在上面处理
      return { kind: "next" };
    }
  }

  /**
   * 失败处理：transient+idempotent 按错误策略自动重试（maxRetries/backoffMs）→ 返回 "retry"，
   * 否则返回 { action: "fail", error } 由调用方落 failed。
   * 说明：resource 类允许"一次降参重试"（§6.1）需要领域参数知识，V1 内核不实现（见报告偏差）。
   */
  private async handleCapabilityFailure(
    ctx: RunCtx,
    name: string,
    descriptor: { id: string; executionHints: { idempotent: boolean } },
    spanId: string,
    maxAttempts: number,
    error: CapabilityError,
  ): Promise<{ action: "retry" } | { action: "fail"; error: CapabilityError }> {
    const state = ctx.state;
    const nodeState = state.ensureNode(name);
    const canRetry =
      error.category === "transient" &&
      descriptor.executionHints.idempotent === true &&
      nodeState.attempts < maxAttempts;
    if (canRetry) {
      await this.recordDecision(ctx, "retry.scheduled", {
        node: name,
        capabilityId: descriptor.id,
        attempt: nodeState.attempts,
        maxAttempts,
        error,
      }, name);
      await ctx.emit(
        "capability.failed",
        { node: name, capabilityId: descriptor.id, error, willRetry: true, attempt: nodeState.attempts },
        { nodeId: name },
      );
      this.deps.observability.endLeaf(spanId, "retry_scheduled");
      await sleep(ctx.def.errorPolicy.backoffMs);
      state.transitionNode(name, "pending"); // failed→pending（重试重新武装）
      await state.save();
      return { action: "retry" };
    }
    this.deps.observability.endLeaf(spanId, "failed");
    return { action: "fail", error };
  }

  // ------------------------------------------------------------------
  // AgentNode：经 AgentRuntime（LLM 只产出决策）

  /** 完整 AgentNode 生命周期（node.started/running → AgentRuntime → 终态落盘） */
  private async invokeAgentNode(
    ctx: RunCtx,
    name: string,
    node: AgentNode,
    extraContext?: string,
  ): Promise<AgentNodeOutcome> {
    this.deps.observability.beginNode(ctx.runId, name);
    await ctx.emit(
      "node.started",
      { node: name, kind: "agent", agentKind: node.agentKind },
      { nodeId: name },
    );
    ctx.state.transitionNode(name, "running");
    await ctx.state.save();
    const outcome = await this.deps.agent.runNode({
      runId: ctx.runId,
      nodeId: name,
      nodeName: name,
      node,
      state: ctx.state,
      budget: ctx.budget,
      emit: ctx.emit,
      extraContext,
    });
    await this.finishAgentOutcome(ctx, name, node, outcome);
    return outcome;
  }

  private async runAgentNodeStep(
    ctx: RunCtx,
    name: string,
    node: AgentNode,
    extraContext?: string,
  ): Promise<StepResult> {
    const outcome = await this.invokeAgentNode(ctx, name, node, extraContext);
    if (outcome.status === "reject_run") {
      return { kind: "run_failed", code: "LLM_DEGRADED_REJECT", message: outcome.reason };
    }
    return { kind: "next" };
  }

  private async finishAgentOutcome(
    ctx: RunCtx,
    name: string,
    node: AgentNode,
    outcome: AgentNodeOutcome,
  ): Promise<StepResult> {
    if (outcome.status === "reject_run") {
      const error: CapabilityError = {
        code: "LLM_DEGRADED_REJECT",
        category: "permanent",
        message: outcome.reason,
        retryable: false,
      };
      ctx.state.transitionNode(name, "failed", { error });
      await ctx.state.save();
      await ctx.emit(
        "node.completed",
        { node: name, status: "failed", error },
        { nodeId: name },
      );
      this.deps.observability.endNode(ctx.runId, name, "failed");
      await this.recordDecision(ctx, "agent.degraded", {
        node: name,
        agentKind: node.agentKind,
        degradation: node.degradation,
        reason: outcome.reason,
      }, name);
      return {
        kind: "run_failed",
        code: error.code,
        message: error.message,
      };
    }
    if (outcome.status === "degraded") {
      ctx.state.transitionNode(name, "skipped");
      await ctx.state.save();
      await ctx.emit(
        "node.skipped",
        { node: name, reason: outcome.reason, agentKind: node.agentKind },
        { nodeId: name },
      );
      this.deps.observability.endNode(ctx.runId, name, "skipped");
      await this.recordDecision(ctx, "agent.degraded", {
        node: name,
        agentKind: node.agentKind,
        degradation: node.degradation,
        reason: outcome.reason,
      }, name);
      return { kind: "next" };
    }
    ctx.state.transitionNode(name, "succeeded");
    await ctx.state.save();
    await ctx.emit(
      "node.completed",
      {
        node: name,
        status: "succeeded",
        modelId: outcome.modelId,
        annotationKey: outcome.annotation?.key,
      },
      { nodeId: name },
    );
    this.deps.observability.endNode(ctx.runId, name, "succeeded");
    return { kind: "next" };
  }

  // ------------------------------------------------------------------
  // PlanGateNode：计划校验链（顺序固定）→ 补充步骤执行（§6.5）

  private async runPlanGateNode(
    ctx: RunCtx,
    name: string,
    node: PlanGateNode,
  ): Promise<StepResult> {
    this.deps.observability.beginNode(ctx.runId, name);
    await ctx.emit("node.started", { node: name, kind: "planGate" }, { nodeId: name });
    ctx.state.transitionNode(name, "running");
    await ctx.state.save();

    const defaultBranch = async (
      decisionKind: string,
      detail: Record<string, unknown>,
    ): Promise<{ kind: "goto"; target: string }> => {
      ctx.state.transitionNode(name, "succeeded");
      await ctx.state.save();
      await ctx.emit(
        "node.completed",
        { node: name, status: "succeeded", outcome: decisionKind },
        { nodeId: name },
      );
      this.deps.observability.endNode(ctx.runId, name, "succeeded");
      await this.recordDecision(ctx, decisionKind, { node: name, ...detail }, name);
      return { kind: "goto", target: node.defaultBranch };
    };

    // 轮数上限：gate 声明、WorkflowBudget 与 V1 单轮限制三重约束。
    // V1 未实现 gate 重入/回边（D10 多轮补充）：有效上限钳制为 1——
    // 允许 maxSupplementRounds > 1 只会让运行时在回边场景空转到步数上限，不如如实限制。
    const maxRounds = Math.min(
      node.maxSupplementRounds,
      ctx.def.budget?.maxSupplementRounds ?? node.maxSupplementRounds,
      1,
    );
    const roundsUsed = ctx.state.ensureNode(name).supplementRounds ?? 0;

    // 恢复重放：已接受的计划持久化在 decision 明细里（含完整 steps 与轮次）；
    // 若当前轮次已接受计划（进程在步骤执行中被 kill），直接重放该计划——
    // 按合成节点终态跳过已完成步骤、只执行未完成步骤，不再重新询问模型
    //（旧实现恢复后重新提议并按位置跳过已终态合成节点，会把新计划步骤静默跳过）。
    // 注意：重放的是已记账的同一轮，必须在“轮数是否耗尽”判定之前检查。
    const acceptedDetail = [...ctx.state.decisions]
      .reverse()
      .map((d) => d.detail as { node?: unknown; round?: unknown; plan?: unknown })
      .find((d) => d.node === name && d.round === roundsUsed && d.plan !== undefined);
    let plan: DetectionPlan;
    if (acceptedDetail !== undefined) {
      plan = acceptedDetail.plan as DetectionPlan;
      await ctx.emit(
        "plan.replayed",
        { node: name, rationale: plan.rationale, stepCount: planStepCount(plan), round: roundsUsed },
        { nodeId: name },
      );
    } else {
      if (roundsUsed >= maxRounds) {
        return await defaultBranch("plan.rounds_exhausted", {
          roundsUsed,
          maxRounds,
        });
      }
      const resolved = await this.proposeAndValidatePlan(ctx, name, node, maxRounds, roundsUsed);
      if (resolved.kind !== "planAccepted") return resolved;
      plan = resolved.plan;
      // 计划通过：plan.validated → 记账轮数 → 逐步骤执行（普通 CapabilityNode 机制）
      await ctx.emit(
        "plan.validated",
        { node: name, rationale: plan.rationale, stepCount: planStepCount(plan) },
        { nodeId: name },
      );
      await this.recordDecision(ctx, "plan.accepted", {
        node: name,
        round: roundsUsed + 1,
        steps: planSteps(plan).map((s) => s.capabilityId),
        plan: { rationale: plan.rationale, steps: planSteps(plan) },
      }, name);
      ctx.state.setNodePatch(name, { supplementRounds: roundsUsed + 1 });
      ctx.budget.charge("supplement_rounds", 1);
    }

    const steps = planSteps(plan);
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] as PlanStep;
      // 合成节点名 "<gate>.supplement.<i>"：与 CapabilityNode 同状态/事件/重试/观测
      const synth = `${name}.supplement.${i}`;
      const st = ctx.state.ensureNode(synth);
      if (isTerminalNodeStatus(st.status)) continue;
      const pseudoNode: CapabilityNode = {
        kind: "capability",
        capabilityRef: { id: step.capabilityId, versionRange: "*" },
        input: { type: "literal", value: step.input },
      };
      const res = await this.runCapabilityNode(ctx, synth, pseudoNode);
      if (res.kind === "run_failed" || res.kind === "cancelled") return res;
    }

    ctx.state.transitionNode(name, "succeeded");
    await ctx.state.save();
    await ctx.emit(
      "node.completed",
      { node: name, status: "succeeded", supplementRounds: roundsUsed + 1 },
      { nodeId: name },
    );
    this.deps.observability.endNode(ctx.runId, name, "succeeded");
    return { kind: "goto", target: node.afterSupplement };
  }

  /**
   * 提议 + 校验链 + 一次修复轮。成功返回 {kind:"planAccepted", plan}；
   * 需跳转/失败时返回 StepResult（defaultBranch / run_failed）。
   */
  private async proposeAndValidatePlan(
    ctx: RunCtx,
    name: string,
    node: PlanGateNode,
    maxRounds: number,
    roundsUsed: number,
  ): Promise<
    | { kind: "planAccepted"; plan: DetectionPlan }
    | { kind: "goto"; target: string }
    | { kind: "run_failed"; code: string; message: string }
  > {
    const defaultBranch = async (
      decisionKind: string,
      detail: Record<string, unknown>,
    ): Promise<{ kind: "goto"; target: string }> => {
      ctx.state.transitionNode(name, "succeeded");
      await ctx.state.save();
      await ctx.emit(
        "node.completed",
        { node: name, status: "succeeded", outcome: decisionKind },
        { nodeId: name },
      );
      this.deps.observability.endNode(ctx.runId, name, "succeeded");
      await this.recordDecision(ctx, decisionKind, { node: name, ...detail }, name);
      return { kind: "goto", target: node.defaultBranch };
    };

    const proposeDef = ctx.def.nodes[node.propose];
    if (proposeDef === undefined || proposeDef.kind !== "agent") {
      throw new Error(
        `planGate "${name}": propose node "${node.propose}" is missing or not an agent node`,
      );
    }
    const proposeNode = proposeDef as AgentNode;

    const proposeOnce = async (
      extraContext?: string,
    ): Promise<
      | { kind: "plan"; plan: DetectionPlan }
      | { kind: "degraded"; reason: string }
      | { kind: "reject"; reason: string }
    > => {
      // propose 节点走完整 AgentNode 生命周期（挂终态），线性控制流随后到达它时按终态跳过；
      // 重入（resume 中 gate 重跑而 propose 已有终态）时不再改状态，仅再次询问模型。
      const proposeStatus = ctx.state.nodeStatus(node.propose);
      const outcome: AgentNodeOutcome = isTerminalNodeStatus(proposeStatus)
        ? await this.deps.agent.runNode({
            runId: ctx.runId,
            nodeId: node.propose,
            nodeName: node.propose,
            node: proposeNode,
            state: ctx.state,
            budget: ctx.budget,
            emit: ctx.emit,
            extraContext,
          })
        : await this.invokeAgentNode(ctx, node.propose, proposeNode, extraContext);
      if (outcome.status === "reject_run") return { kind: "reject", reason: outcome.reason };
      if (outcome.status === "degraded") return { kind: "degraded", reason: outcome.reason };
      return { kind: "plan", plan: outcome.output as DetectionPlan };
    };

    const first = await proposeOnce();
    if (first.kind === "reject") {
      return {
        kind: "run_failed",
        code: "LLM_DEGRADED_REJECT",
        message: first.reason,
      };
    }
    if (first.kind === "degraded") {
      // §8.3：LLM 不可用 → propose 走默认分支，run 不中断
      return await defaultBranch("plan.degraded", { reason: first.reason });
    }
    let plan = first.plan;
    await ctx.emit(
      "plan.proposed",
      { node: name, rationale: plan.rationale, stepCount: planStepCount(plan), attempt: 1 },
      { nodeId: name },
    );

    let reasons = await this.validatePlan(ctx, name, node, plan, maxRounds, roundsUsed);
    if (reasons.length > 0) {
      // 校验链失败：plan.rejected + decisions 记录 → 拒绝原因回喂 AgentRuntime 一次修复轮
      await ctx.emit(
        "plan.rejected",
        { node: name, reasons, attempt: 1 },
        { nodeId: name },
      );
      await this.recordDecision(ctx, "plan.rejected", {
        node: name,
        reasons,
        attempt: 1,
      }, name);
      const second = await proposeOnce(this.planRejectionFeedback(reasons));
      if (second.kind === "reject") {
        return { kind: "run_failed", code: "LLM_DEGRADED_REJECT", message: second.reason };
      }
      if (second.kind === "degraded") {
        return await defaultBranch("plan.degraded", { reason: second.reason });
      }
      plan = second.plan;
      await ctx.emit(
        "plan.proposed",
        { node: name, rationale: plan.rationale, stepCount: planStepCount(plan), attempt: 2 },
        { nodeId: name },
      );
      reasons = await this.validatePlan(ctx, name, node, plan, maxRounds, roundsUsed);
      if (reasons.length > 0) {
        await ctx.emit(
          "plan.rejected",
          { node: name, reasons, attempt: 2, final: true },
          { nodeId: name },
        );
        return await defaultBranch("plan.rejected_after_repair", { reasons });
      }
    }
    return { kind: "planAccepted", plan };
  }

  /**
   * 计划校验链（顺序固定，全部通过才可执行）：
   * ① Schema 校验（计划本身 + 已注册能力的 step.input）
   * ② 存在性 + stability（deprecated 拒绝）
   * ③ 逐步骤 G2 policy（point="plan.step"，含 require_approval → 审批）
   * ④ 预算（canAfford + supplement_rounds ≤ maxSupplementRounds）+ 去重
   * 任一环节失败即拒绝并返回该环节全部原因（回喂修复轮）。
   */
  private async validatePlan(
    ctx: RunCtx,
    gateName: string,
    gate: PlanGateNode,
    plan: DetectionPlan,
    maxRounds: number,
    roundsUsed: number,
  ): Promise<string[]> {
    if (plan === null || typeof plan !== "object") {
      return ["plan is not an object"];
    }
    const steps = planSteps(plan);

    // ① Schema 校验
    const schemaReasons: string[] = [];
    for (const issue of validateJsonSchema(DETECTION_PLAN_JSON_SCHEMA, plan)) {
      schemaReasons.push(`plan schema: ${issue.path}: ${issue.message}`);
    }
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] as PlanStep;
      const binding = this.deps.registry.get(step.capabilityId);
      if (binding !== undefined) {
        for (const issue of validateJsonSchema(binding.descriptor.inputSchema, step.input)) {
          schemaReasons.push(`step[${i}] input schema: ${issue.path}: ${issue.message}`);
        }
      }
    }
    if (schemaReasons.length > 0) return schemaReasons;

    // ② 存在性 + stability + 可被计划调用（allowInPlan fail-closed，防止 LLM 写结论层事实）
    const existenceReasons: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] as PlanStep;
      const binding = this.deps.registry.get(step.capabilityId);
      if (binding === undefined) {
        existenceReasons.push(
          `step[${i}]: capability "${step.capabilityId}" is not registered`,
        );
      } else if (binding.descriptor.stability === "deprecated") {
        existenceReasons.push(
          `step[${i}]: capability "${step.capabilityId}" is deprecated`,
        );
      } else if (binding.descriptor.allowInPlan !== true) {
        existenceReasons.push(
          `step[${i}]: capability "${step.capabilityId}" is not permitted in plans (allowInPlan=false)`,
        );
      }
    }
    if (existenceReasons.length > 0) return existenceReasons;

    // ③ 逐步骤 G2 policy（require_approval 经审批裁决：deny 计入拒绝原因）
    const policyReasons: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] as PlanStep;
      const binding = this.deps.registry.get(step.capabilityId) as CapabilityBinding;
      const tier = binding.descriptor.executionHints.costTier;
      const decision = this.deps.policy.evaluate("plan.step", {
        subject: { planAction: step.capabilityId },
        planStep: step,
        budgetWithin: ctx.budget.canAfford(tier),
      });
      await ctx.emit(
        "policy.evaluated",
        {
          point: "plan.step",
          effect: decision.effect,
          matchedRule: decision.matchedRule,
          subject: step.capabilityId,
          step: i,
        },
        { nodeId: gateName },
      );
      if (decision.effect === "deny") {
        await ctx.emit(
          "policy.denied",
          { point: "plan.step", subject: step.capabilityId, reason: decision.reason },
          { nodeId: gateName },
        );
        policyReasons.push(`step[${i}]: denied by policy: ${decision.reason}`);
        continue;
      }
      if (decision.effect === "require_approval") {
        const verdict = await this.requestApproval(
          ctx,
          { planAction: step.capabilityId },
          "plan.step",
          decision.reason,
        );
        if (verdict === "deny") {
          policyReasons.push(
            `step[${i}]: require_approval was not approved: ${decision.reason}`,
          );
        }
      }
      // ③b 干跑 G1（capability.dispatch 主体）：避免计划门放行、派发处才拒绝导致 run 半途失败。
      // 两种主体命中的规则可以不同（如 capability 规则 deny / planAction 规则 allow）。
      const dispatchDecision = this.deps.policy.evaluate("capability.dispatch", {
        subject: { capability: step.capabilityId },
        budgetWithin: ctx.budget.canAfford(tier),
      });
      await ctx.emit(
        "policy.evaluated",
        {
          point: "capability.dispatch",
          effect: dispatchDecision.effect,
          matchedRule: dispatchDecision.matchedRule,
          subject: step.capabilityId,
          step: i,
          dryRun: true,
        },
        { nodeId: gateName },
      );
      if (dispatchDecision.effect === "deny") {
        await ctx.emit(
          "policy.denied",
          {
            point: "capability.dispatch",
            subject: step.capabilityId,
            reason: dispatchDecision.reason,
            step: i,
            dryRun: true,
          },
          { nodeId: gateName },
        );
        policyReasons.push(
          `step[${i}]: denied by capability dispatch policy: ${dispatchDecision.reason}`,
        );
      }
    }
    if (policyReasons.length > 0) return policyReasons;

    // ④ 预算 + 去重 + 轮数
    const budgetReasons: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] as PlanStep;
      const binding = this.deps.registry.get(step.capabilityId) as CapabilityBinding;
      const tier = binding.descriptor.executionHints.costTier;
      if (!ctx.budget.canAfford(tier)) {
        budgetReasons.push(
          `step[${i}]: budget cannot afford ${tier} capability "${step.capabilityId}"`,
        );
      }
      const key = dedupeKey(step.capabilityId, stableStringify(step.input));
      if (ctx.dedupe.has(key) && gate.allowRetry !== true) {
        budgetReasons.push(
          `step[${i}]: duplicate of already-succeeded capability+input (dedupeKey ${key}); declare allowRetry to override`,
        );
      }
    }
    if (roundsUsed + 1 > maxRounds) {
      budgetReasons.push(
        `supplement round ${roundsUsed + 1} exceeds maxSupplementRounds ${maxRounds}`,
      );
    }
    return budgetReasons;
  }

  private planRejectionFeedback(reasons: string[]): string {
    return [
      "你上一次提出的计划未通过平台校验链，原因如下：",
      ...reasons.map((r) => `- ${r}`),
      "请修正计划后重新输出（rationale + steps，只引用已注册 capability，input 必须过其 inputSchema）。",
    ].join("\n");
  }

  // ------------------------------------------------------------------
  // ParallelNode：V1 顺序执行 branches（语义保留：branches 之间未来可并行，Q5）

  private async runParallelNode(
    ctx: RunCtx,
    name: string,
    node: Extract<WorkflowNode, { kind: "parallel" }>,
  ): Promise<StepResult> {
    this.deps.observability.beginNode(ctx.runId, name);
    await ctx.emit("node.started", { node: name, kind: "parallel" }, { nodeId: name });
    ctx.state.transitionNode(name, "running");
    await ctx.state.save();
    for (const branch of node.branches) {
      for (const nodeName of branch) {
        const branchNode = ctx.def.nodes[nodeName];
        if (branchNode === undefined) {
          return {
            kind: "run_failed",
            code: "INVALID_WORKFLOW",
            message: `parallel node "${name}" references unknown node "${nodeName}"`,
          };
        }
        if (
          branchNode.kind === "decision" ||
          branchNode.kind === "planGate" ||
          branchNode.kind === "parallel"
        ) {
          return {
            kind: "run_failed",
            code: "INVALID_WORKFLOW",
            message: `parallel branch contains router node "${nodeName}" — not supported in V1 sequential branches`,
          };
        }
        const st = ctx.state.ensureNode(nodeName);
        if (isTerminalNodeStatus(st.status)) continue;
        const res =
          branchNode.kind === "capability"
            ? await this.runCapabilityNode(ctx, nodeName, branchNode)
            : await this.runAgentNodeStep(ctx, nodeName, branchNode);
        if (res.kind === "run_failed" || res.kind === "cancelled") return res;
      }
    }
    ctx.state.transitionNode(name, "succeeded");
    await ctx.state.save();
    await ctx.emit(
      "node.completed",
      { node: name, status: "succeeded", branches: node.branches.length },
      { nodeId: name },
    );
    this.deps.observability.endNode(ctx.runId, name, "succeeded");
    return { kind: "goto", target: node.join };
  }

  // ------------------------------------------------------------------
  // 输入引用解析 / 审批 / 事件与记账工具

  /**
   * ref 路径语法（内核定义，报告已注明）：
   *   "input" / "input.<dot.path>"                          —— run 顶层输入（内核兼容扩展；
   *        契约 NodeInputSpec 未定义输入引用，输入经保留输出键 __input__ 随快照持久化，resume 后可用）
   *   "nodes.<node>.output" / "nodes.<node>.output.<dot.path>" —— 前序节点输出（键 = outputAs ?? 节点名）
   *   "facts:<subject|*>#<key|*>"                            —— 返回匹配 FactRecord 的 value 列表
   *        （unknown[]，按 facts 追加顺序；无匹配 → 空数组。选 value 列表而非对象：可确定性映射进数组入参）
   *   "<sourceKey>" / "<sourceKey>.<dot.path>"               —— 组合根经 deps.refSources 注入的输出源
   *        （provider 收到 RefSourceView；机制领域无关，见 WorkflowRuntimeDeps.refSources 注释）
   *  另：NodeInputSpec "object" 组合形态（契约 §6.5）——各字段递归 literal/ref。
   */
  private resolveInput(spec: NodeInputSpec, ctx: RunCtx, nodeName: string): unknown {
    if (spec.type === "literal") return spec.value;
    if (spec.type === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, fieldSpec] of Object.entries(spec.properties)) {
        out[key] = this.resolveInput(fieldSpec, ctx, nodeName);
      }
      return out;
    }
    return this.resolveRef(spec.path, ctx, nodeName);
  }

  private resolveRef(path: string, ctx: RunCtx, nodeName: string): unknown {
    if (path === "input") return ctx.state.snapshot.outputs[RUN_INPUT_OUTPUT_KEY];
    if (path.startsWith("input.")) {
      const r = getPath(ctx.state.snapshot.outputs[RUN_INPUT_OUTPUT_KEY], path.slice("input.".length));
      if (!r.found) {
        throw new Error(`ref "${path}" (node "${nodeName}"): path not found in run input`);
      }
      return r.value;
    }
    const nodesMatch = /^nodes\.(.+)\.output(?:\.(.+))?$/.exec(path);
    if (nodesMatch !== null) {
      const srcName = nodesMatch[1] as string;
      const dotPath = nodesMatch[2];
      const srcNode = ctx.def.nodes[srcName] as CapabilityNode | undefined;
      const key =
        srcNode !== undefined && srcNode.kind === "capability" && srcNode.outputAs !== undefined
          ? srcNode.outputAs
          : srcName;
      const out = ctx.state.snapshot.outputs[key];
      if (out === undefined) {
        throw new Error(`ref "${path}" (node "${nodeName}"): node "${srcName}" has no output yet`);
      }
      if (dotPath === undefined) return out;
      const r = getPath(out, dotPath);
      if (!r.found) {
        throw new Error(`ref "${path}" (node "${nodeName}"): path not found in output of "${srcName}"`);
      }
      return r.value;
    }
    const factsMatch = /^facts:([^#]*)#(.*)$/.exec(path);
    if (factsMatch !== null) {
      const subject = factsMatch[1] as string;
      const key = factsMatch[2] as string;
      return ctx.state.facts
        .filter(
          (f) =>
            (subject === "*" || f.subject === subject) &&
            (key === "*" || f.key === key),
        )
        .map((f) => f.value);
    }
    const sources = this.deps.refSources ?? {};
    for (const key of Object.keys(sources)) {
      if (path === key || path.startsWith(`${key}.`)) {
        const provider = sources[key] as RefSourceProvider;
        const value = provider(this.buildRefSourceView(ctx));
        if (path === key) return value;
        const r = getPath(value, path.slice(key.length + 1));
        if (!r.found) {
          throw new Error(
            `ref "${path}" (node "${nodeName}"): path not found in ref source "${key}"`,
          );
        }
        return r.value;
      }
    }
    throw new Error(`unresolvable input ref "${path}" (node "${nodeName}")`);
  }

  private buildRefSourceView(ctx: RunCtx): RefSourceView {
    const input = ctx.state.snapshot.outputs[RUN_INPUT_OUTPUT_KEY];
    return {
      runId: ctx.runId,
      workflowId: ctx.def.id,
      workflowVersion: ctx.def.version,
      input: (input ?? {}) as Readonly<Record<string, unknown>>,
      outputs: ctx.state.snapshot.outputs,
      facts: ctx.state.facts,
      nodeStates: ctx.state.snapshot.nodeStates,
    };
  }

  private async requestApproval(
    ctx: RunCtx,
    subject: PolicySubject,
    point: PolicyEvaluationPoint,
    reason: string,
  ): Promise<"approve" | "deny"> {
    ctx.state.transitionRun("waiting_approval");
    await ctx.state.save();
    let verdict: "approve" | "deny" = "deny";
    if (this.deps.approval !== undefined) {
      try {
        verdict = await this.deps.approval({ runId: ctx.runId, subject, reason, point });
      } catch {
        verdict = "deny";
      }
    }
    await this.recordDecision(
      ctx,
      verdict === "approve" ? "approval.granted" : "approval.denied",
      { subject, point, reason },
    );
    ctx.state.transitionRun("running");
    await ctx.state.save();
    return verdict;
  }

  /** 每个 run 一个内存 ScopedStorage（真实产物存储由适配器实现 StoragePort/组合根提供） */
  private scopedStorage(runId: string): InMemoryScopedStorage {
    let storage = this.scopedStorages.get(runId);
    if (storage === undefined) {
      storage = new InMemoryScopedStorage();
      this.scopedStorages.set(runId, storage);
    }
    return storage;
  }

  private readonly scopedStorages = new Map<string, InMemoryScopedStorage>();

  private loggerFor(runId: string, nodeId: string): ScopedLogger {
    const obs = this.deps.observability;
    const base = this.deps.getLogger;
    return {
      debug: (message, data) => {
        base?.(runId, nodeId).debug(message, data);
        obs.log("debug", runId, nodeId, message, data);
      },
      info: (message, data) => {
        base?.(runId, nodeId).info(message, data);
        obs.log("info", runId, nodeId, message, data);
      },
      warn: (message, data) => {
        base?.(runId, nodeId).warn(message, data);
        obs.log("warn", runId, nodeId, message, data);
      },
      error: (message, data) => {
        base?.(runId, nodeId).error(message, data);
        obs.log("error", runId, nodeId, message, data);
      },
    };
  }

  private toPersistedFact(
    ctx: RunCtx,
    nodeName: string,
    descriptor: { id: string; version: string },
    fact: { subject: string; key: string; value: unknown; evidence: Record<string, unknown> },
  ): import("@agent-platform/contracts").PersistedFact {
    let value: unknown;
    try {
      value = jsonRoundTrip(fact.value);
    } catch {
      value = stableStringify(fact.value);
    }
    let evidence: Record<string, unknown>;
    try {
      evidence = jsonRoundTrip(fact.evidence) as Record<string, unknown>;
    } catch {
      evidence = {};
    }
    return {
      runId: ctx.runId,
      nodeId: nodeName,
      capabilityId: descriptor.id,
      capabilityVersion: descriptor.version,
      subject: fact.subject,
      key: fact.key,
      value,
      evidence,
      recordedAt: nowIso(this.deps.clock),
    };
  }

  /**
   * G3（fs.open）：构造内核包装的 ScopedFileSystem——每次访问先过 policy（G3），
   * 再委托底层 FilesystemPort 的 scope。V1 只授只读模式（roots 由 KernelConfig.capabilityFsRoots 声明）。
   */
  private buildCapabilityFs(capabilityId: string): ScopedFileSystem | undefined {
    const port = this.deps.filesystem;
    const roots = this.deps.capabilityFsRoots;
    if (port === undefined || roots === undefined || roots.length === 0) return undefined;
    const inner = port.createScope(roots, "read");
    const policy = this.deps.policy;
    const gate = (path: string): void => {
      const decision = policy.evaluate("fs.open", {
        subject: { capability: capabilityId },
        fsPath: path,
        mode: "read",
      });
      if (decision.effect !== "allow") {
        throw new Error(
          `fs.open denied by policy for "${capabilityId}" at "${path}": ${decision.reason}`,
        );
      }
    };
    return {
      roots: inner.roots,
      mode: inner.mode,
      async readFile(path) {
        gate(path);
        return await inner.readFile(path);
      },
      async readDir(path) {
        gate(path);
        return await inner.readDir(path);
      },
      async stat(path) {
        gate(path);
        return await inner.stat(path);
      },
    };
  }

  private metricCapability(
    durationMs: number,
    costTier: string,
    outcome: string,
    capabilityId: string,
    version: string,
  ): void {
    this.deps.observability.metric("capability.duration_ms", durationMs, {
      capabilityId,
      version,
      costTier,
      outcome,
    });
  }

  private async recordDecision(
    ctx: RunCtx,
    kind: string,
    detail: Record<string, unknown>,
    nodeId?: string,
  ): Promise<PersistedDecision> {
    const row: PersistedDecision = {
      runId: ctx.runId,
      nodeId,
      kind,
      detail,
      createdAt: nowIso(this.deps.clock),
    };
    await ctx.state.recordDecision(row);
    return row;
  }

  private assertDefinition(def: WorkflowDefinition): void {
    if (def.nodes === undefined || Object.keys(def.nodes).length === 0) {
      throw new Error(`workflow "${def.id}": nodes must not be empty`);
    }
    if (def.nodes[def.initialNode] === undefined) {
      throw new Error(`workflow "${def.id}": initialNode "${def.initialNode}" not in nodes`);
    }
    for (const [name, node] of Object.entries(def.nodes)) {
      const mustExist = (target: string, what: string): void => {
        if (def.nodes[target] === undefined) {
          throw new Error(`workflow "${def.id}": node "${name}" ${what} target "${target}" not in nodes`);
        }
      };
      if (node.kind === "decision") {
        node.branches.forEach((b, i) => mustExist(b.to, `branch[${i}]`));
        mustExist(node.else, "else");
      } else if (node.kind === "planGate") {
        mustExist(node.propose, "propose");
        mustExist(node.defaultBranch, "defaultBranch");
        mustExist(node.afterSupplement, "afterSupplement");
      } else if (node.kind === "parallel") {
        node.branches.flat().forEach((n) => mustExist(n, "branch"));
        mustExist(node.join, "join");
      }
    }
  }
}

// 局部工具（避免循环 import）

type CapabilityResultShape =
  | { status: "succeeded"; output: unknown; facts?: Array<{ subject: string; key: string; value: unknown; evidence: Record<string, unknown> }> }
  | { status: "unknown"; reason: string; partial?: unknown; facts?: Array<{ subject: string; key: string; value: unknown; evidence: Record<string, unknown> }> }
  | { status: "failed"; error: CapabilityError };

function planSteps(plan: DetectionPlan): PlanStep[] {
  const steps = (plan as { steps?: unknown }).steps;
  return Array.isArray(steps) ? (steps as PlanStep[]) : [];
}

function planStepCount(plan: DetectionPlan): number {
  return planSteps(plan).length;
}
