/**
 * RunOutcome：Kernel.run / Kernel.resume 的返回（任务定义的公共 API 形态）。
 * 独立成模块以避免 kernel ↔ workflow-runtime 循环 import。
 */
import type {
  PersistedAnnotation,
  PersistedDecision,
  PersistedFact,
  RunStatus,
} from "@agent-platform/contracts";

export interface RunOutcome {
  runId: string;
  status: RunStatus;
  outputs: Record<string, unknown>;
  facts: PersistedFact[];
  annotations: PersistedAnnotation[];
  decisions: PersistedDecision[];
}
