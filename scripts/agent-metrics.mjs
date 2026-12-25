#!/usr/bin/env node
/**
 * 观测聚合：读取 obs/metrics.jsonl，按指标+标签聚合 n/p50/p95/p99/max，
 * 并给出预算/超时建议（p99 × 1.5，业界口径：按分布尾部设限，不按平均值）。
 *
 * 用法：npm run metrics [-- <metrics.jsonl 路径>]
 * 缺省路径：.agent-platform/obs/metrics.jsonl
 */
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? ".agent-platform/obs/metrics.jsonl";
let rows;
try {
  const raw = readFileSync(file, "utf8").trim();
  rows = raw === "" ? [] : raw.split("\n").map((line) => JSON.parse(line));
} catch (err) {
  console.error(`无法读取 ${file}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const TRACKED = new Set(["model.tokens", "model.duration_ms", "capability.duration_ms"]);
const groups = new Map();
for (const r of rows) {
  if (!TRACKED.has(r.name)) continue;
  const tags = r.tags ?? {};
  const key =
    r.name === "model.tokens"
      ? `model.tokens [node=${tags.node ?? "?"}]`
      : `${r.name} [${tags.node ?? tags.capabilityId ?? tags.modelId ?? "?"}]`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(Number(r.value));
}

function pctl(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

const fmt = (n) => Math.round(n).toLocaleString("en-US");
console.log(`指标聚合（来源 ${file}，共 ${rows.length} 条 metric）\n`);
console.log(
  [
    "指标".padEnd(46),
    "n".padStart(5),
    "p50".padStart(10),
    "p95".padStart(10),
    "p99".padStart(10),
    "max".padStart(10),
    "建议上限(p99×1.5)".padStart(16),
  ].join(""),
);
console.log("-".repeat(107));

for (const [key, values] of [...groups.entries()].sort()) {
  const sorted = [...values].sort((a, b) => a - b);
  const p99 = pctl(sorted, 99);
  const suggest = Math.round(p99 * 1.5);
  console.log(
    [
      key.padEnd(46),
      String(sorted.length).padStart(5),
      fmt(pctl(sorted, 50)).padStart(10),
      fmt(pctl(sorted, 95)).padStart(10),
      fmt(p99).padStart(10),
      fmt(sorted[sorted.length - 1]).padStart(10),
      fmt(suggest).padStart(16),
    ].join(""),
  );
}

const tokenRows = [...groups.entries()].filter(([k]) => k.startsWith("model.tokens"));
if (tokenRows.length > 0) {
  console.log("\n提示：model.tokens 的「建议上限」可直接作为对应节点 max_tokens 的参考下限；");
  console.log("      capability.duration_ms 的「建议上限」可作为该节点 timeoutMs 的参考下限。");
}
if (rows.length === 0) console.log("（暂无数据——先跑一轮 assess 或 probe-model 生成观测记录）");
