/**
 * @agent-platform/platform —— 内核 barrel（规范 §9 组件清单）。
 * 依赖规则：只 import @agent-platform/contracts；不依赖任何具体 Adapter / Domain / Entrypoint（§5.1）。
 * 注意：InMemoryStoragePort（src/memory-storage.ts，测试替身）故意不从此导出。
 */
export { validateJsonSchema } from "./schema.js";
export type { SchemaIssue } from "./schema.js";
export { DETECTION_PLAN_JSON_SCHEMA } from "./plan-schema.js";

export {
  CapabilityRegistryImpl,
  VersionRangeError,
  matchesVersionRange,
  parseSemVer,
} from "./registry.js";
export type { SemVer } from "./registry.js";

export { PolicyEngineImpl, globMatches, globToRegExp } from "./policy.js";

export { EventFactory, InProcessEventBus } from "./events.js";
export type { EventOptions, RunEventEmitter } from "./events.js";

export { DefaultBudgetHandle } from "./budget.js";

export {
  NODE_TRANSITIONS,
  RUN_TRANSITIONS,
  StateManager,
  StateTransitionError,
  isTerminalNodeStatus,
  isTerminalRunStatus,
} from "./state.js";

export { KernelObservability } from "./observability.js";

export {
  KernelExecutionManager,
  mapIpcResult,
  toCapabilityError,
} from "./execution.js";
export type { ExecutionExtras, ExecutionManagerOptions } from "./execution.js";

export {
  AgentRuntime,
  DEFAULT_MODEL_TIMEOUT_MS,
} from "./agent-runtime.js";
export type {
  AgentNodeOutcome,
  AgentRunArgs,
  AgentRuntimeOptions,
} from "./agent-runtime.js";

export { RUN_INPUT_OUTPUT_KEY, WorkflowRuntime } from "./workflow-runtime.js";
export type {
  RefSourceProvider,
  RefSourceView,
  WorkflowRuntimeDeps,
} from "./workflow-runtime.js";

export { InMemoryScopedStorage } from "./scoped-storage.js";

export { createKernel } from "./kernel.js";
export type { Kernel, KernelConfig, RunOutcome } from "./kernel.js";
