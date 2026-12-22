/**
 * @agent-platform/adapters-node —— Node 侧适配器 barrel。
 * 依赖规则：本包只 import 契约（§5.1 Adapter 允许依赖 = Contract），不 import 内核 / 领域。
 */
export { SqliteStoragePort } from "./storage-sqlite.js";
export { LocalFilesystemPort } from "./fs-local.js";
export {
  NodeBindingTransports,
  createNodeBindingTransports,
  REPO_ROOT,
  WORKER_ENTRY_PATH,
  type NodeBindingTransportsMap,
  type NodeTransportOptions,
} from "./transport.js";
export {
  FakeModelPort,
  fakeStructuredOutput,
  failUnavailable,
  failTimeout,
  invalidThenValid,
  type FakeModelPortOptions,
  type FakeModelResponse,
  type FakeModelScript,
} from "./model-fake.js";
export {
  AnthropicModelPort,
  resolveAnthropicOptions,
  type AnthropicModelPortOptions,
} from "./model-anthropic.js";
export { JsonlObservabilitySink, type JsonlSinkOptions } from "./sink-jsonl.js";
