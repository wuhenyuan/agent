/**
 * 测试替身：内存版 StoragePort。
 * 仅供本包测试使用（任务要求），故意不从 barrel 导出。
 * 真实存储（SQLite）由 adapters 包实现同一 StoragePort 契约。
 */
import type {
  PersistedAnnotation,
  PersistedDecision,
  PersistedFact,
  PlatformEvent,
  RunSnapshot,
  RunSummary,
  StoragePort,
} from "@agent-platform/contracts";

export class InMemoryStoragePort implements StoragePort {
  readonly runs = new Map<string, RunSnapshot>();
  readonly eventsByRun = new Map<string, PlatformEvent[]>();
  readonly factRows: PersistedFact[] = [];
  readonly annotationRows: PersistedAnnotation[] = [];
  readonly decisionRows: PersistedDecision[] = [];

  async appendEvent(event: PlatformEvent): Promise<void> {
    const list = this.eventsByRun.get(event.runId) ?? [];
    list.push(event);
    this.eventsByRun.set(event.runId, list);
  }

  async listEvents(runId: string): Promise<PlatformEvent[]> {
    return [...(this.eventsByRun.get(runId) ?? [])];
  }

  async saveRun(snapshot: RunSnapshot): Promise<void> {
    // 存副本，模拟持久化隔离
    this.runs.set(snapshot.runId, structuredClone(snapshot));
  }

  async loadRun(runId: string): Promise<RunSnapshot | undefined> {
    const snap = this.runs.get(runId);
    return snap ? structuredClone(snap) : undefined;
  }

  async listRuns(): Promise<RunSummary[]> {
    const summaries = [...this.runs.values()].map((s) => ({
      runId: s.runId,
      workflowId: s.workflowId,
      workflowVersion: s.workflowVersion,
      status: s.status,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
    summaries.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    return summaries;
  }

  async appendFacts(rows: PersistedFact[]): Promise<void> {
    this.factRows.push(...rows);
  }

  async appendAnnotations(rows: PersistedAnnotation[]): Promise<void> {
    this.annotationRows.push(...rows);
  }

  async appendDecisions(rows: PersistedDecision[]): Promise<void> {
    this.decisionRows.push(...rows);
  }

  async listFacts(runId: string): Promise<PersistedFact[]> {
    return this.factRows.filter((r) => r.runId === runId);
  }

  async listAnnotations(runId: string): Promise<PersistedAnnotation[]> {
    return this.annotationRows.filter((r) => r.runId === runId);
  }

  async listDecisions(runId: string): Promise<PersistedDecision[]> {
    return this.decisionRows.filter((r) => r.runId === runId);
  }
}
