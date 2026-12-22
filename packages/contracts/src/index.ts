/**
 * @agent-platform/contracts —— 契约层 barrel。
 * 依赖规则：本包零运行时依赖（规范 §5.1）；TS 定义为权威，跨进程以 JSON Schema + IpcEnvelope 为准（D13）。
 */
export * from "./artifact.js";
export * from "./budget.js";
export * from "./observability.js";
export * from "./jsonschema.js";
export * from "./capability.js";
export * from "./state.js";
export * from "./events.js";
export * from "./tool.js";
export * from "./registry.js";
export * from "./model.js";
export * from "./workflow.js";
export * from "./policy.js";
export * from "./ipc.js";
export * from "./execution.js";
export * from "./ports.js";
