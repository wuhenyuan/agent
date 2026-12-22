import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { JsonlObservabilitySink } from "./sink-jsonl.js";

function readLines(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

describe("JsonlObservabilitySink", () => {
  const dir = mkdtempSync(join(tmpdir(), "adapters-node-sink-"));
  const sink = new JsonlObservabilitySink(dir);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writeLog 追加一行 JSON 到 logs.jsonl", () => {
    sink.writeLog({
      level: "info",
      runId: "run-1",
      nodeId: "inspect",
      message: "能力调用完成",
      data: { durationMs: 123 },
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    const lines = readLines(join(dir, "logs.jsonl"));
    expect(lines).toEqual([
      {
        level: "info",
        runId: "run-1",
        nodeId: "inspect",
        message: "能力调用完成",
        data: { durationMs: 123 },
        timestamp: "2026-01-01T00:00:00.000Z",
      },
    ]);
  });

  it("writeMetric / writeSpan 分别落 metrics.jsonl / spans.jsonl，多次写入按序追加", () => {
    sink.writeMetric({ name: "capability.duration", value: 42, tags: { id: "mesh.parse" }, timestamp: "2026-01-01T00:00:01.000Z" });
    sink.writeMetric({ name: "model.tokens", value: 321, timestamp: "2026-01-01T00:00:02.000Z" });
    sink.writeSpan({
      spanId: "s-1",
      parentSpanId: "s-0",
      runId: "run-1",
      nodeId: "inspect",
      name: "capability.call",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:03.000Z",
      outcome: "succeeded",
      attributes: { costTier: "medium" },
    });
    const metrics = readLines(join(dir, "metrics.jsonl")) as Array<{ name: string; value: number }>;
    expect(metrics.map((m) => m.name)).toEqual(["capability.duration", "model.tokens"]);
    const spans = readLines(join(dir, "spans.jsonl")) as Array<{ spanId: string; outcome?: string }>;
    expect(spans).toEqual([
      expect.objectContaining({ spanId: "s-1", outcome: "succeeded" }),
    ]);
  });

  it("mirrorConsole 开启时镜像到 console", () => {
    const mirrored = new JsonlObservabilitySink(dir, { mirrorConsole: true });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mirrored.writeLog({ level: "warn", runId: "r", message: "预算吃紧", timestamp: "t" });
    mirrored.writeLog({ level: "info", message: "ok", timestamp: "t" });
    mirrored.writeMetric({ name: "m", value: 1, timestamp: "t" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("预算吃紧"));
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("[info]"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("m=1"));
  });

  it("默认不开 console 镜像", () => {
    const quiet = new JsonlObservabilitySink(dir);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    quiet.writeMetric({ name: "quiet", value: 0, timestamp: "t" });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("目录已存在时构造成功", () => {
    expect(() => new JsonlObservabilitySink(dir)).not.toThrow();
  });

  it("目录不可建（路径被同名文件占用）抛清晰错误", () => {
    const occupied = mkdtempSync(join(tmpdir(), "adapters-node-sink-bad-"));
    const filePath = join(occupied, "occupied");
    writeFileSync(filePath, "not a dir", "utf8");
    try {
      expect(() => new JsonlObservabilitySink(filePath)).toThrow(/cannot create observability directory/);
      expect(existsSync(filePath)).toBe(true);
    } finally {
      rmSync(occupied, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
});
