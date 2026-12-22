/**
 * Agent Platform CLI —— 组合根（规范 §2/§5.1：唯一允许 import 全部包并做装配的层）。
 *
 * 用法：
 *   node --import tsx packages/cli/src/main.ts assess --dir <modelsDir> [选项]
 * 选项：
 *   --dir <path>       待评估的模型目录（默认 ./models）
 *   --db <path>        运行存储 SQLite 文件（默认 .agent-platform/runs.db）
 *   --resume <runId>   从快照恢复续跑（§12.3 A5）
 *   --out <path>       报告输出路径（默认 .agent-platform/last-report.json）
 *   --unavailable-model 注入 LLM 不可用（降级验收，§8.3）
 */
import { mkdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import * as nodePath from "node:path";
import { createInterface } from "node:readline/promises";
import {
  FakeModelPort,
  JsonlObservabilitySink,
  LocalFilesystemPort,
  SqliteStoragePort,
  createNodeBindingTransports,
} from "@agent-platform/adapters-node";
import {
  meshAssessmentWorkflow,
  registerMeshCapabilities,
} from "@agent-platform/capability-mesh";
import {
  CapabilityRegistryImpl,
  createKernel,
} from "@agent-platform/platform";
import type { ModelPort, RunStatus } from "@agent-platform/contracts";
import { applyScanRoot, meshRefSources } from "./mesh-assembly.js";
import { newHappyPathModelPort, newUnavailableModelPort } from "./model-scripts.js";
import { meshAssessmentPolicy } from "./policy.js";

interface CliArgs {
  dir: string;
  db: string;
  out: string;
  resume?: string;
  unavailableModel: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    dir: "models",
    db: nodePath.join(".agent-platform", "runs.db"),
    out: nodePath.join(".agent-platform", "last-report.json"),
    unavailableModel: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    switch (a) {
      case "--dir":
        args.dir = argv[++i] as string;
        break;
      case "--db":
        args.db = argv[++i] as string;
        break;
      case "--out":
        args.out = argv[++i] as string;
        break;
      case "--resume":
        args.resume = argv[++i] as string;
        break;
      case "--unavailable-model":
        args.unavailableModel = true;
        break;
      default:
        throw new Error(`未知参数：${a}（用法见文件头注释）`);
    }
  }
  return args;
}

function buildModelPort(unavailable: boolean): ModelPort {
  return unavailable ? newUnavailableModelPort() : newHappyPathModelPort();
}

function exitCodeFor(status: RunStatus): number {
  switch (status) {
    case "completed":
      return 0;
    case "failed":
      return 1;
    case "cancelled":
      return 2;
    default:
      return 3;
  }
}

export async function runAssess(args: CliArgs): Promise<number> {
  const modelsDir = nodePath.resolve(args.dir);
  mkdirSync(nodePath.dirname(nodePath.resolve(args.db)), { recursive: true });

  const registry = new CapabilityRegistryImpl();
  registerMeshCapabilities(registry);

  const storage = new SqliteStoragePort(nodePath.resolve(args.db));
  const sink = new JsonlObservabilitySink(
    nodePath.join(nodePath.dirname(nodePath.resolve(args.db)), "obs"),
  );

  const kernel = createKernel({
    registry,
    policy: meshAssessmentPolicy(modelsDir),
    storage,
    filesystem: new LocalFilesystemPort(),
    capabilityFsRoots: [modelsDir],
    modelPorts: { fake: buildModelPort(args.unavailableModel) },
    transports: createNodeBindingTransports(),
    sink,
    // 领域投影在组合根装配（内核不感知 mesh）：facts / report_input 伪输出键
    refSources: meshRefSources(registry),
    approval: async (req) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      const answer = await rl.question(
        `[审批] ${req.point} ${JSON.stringify(req.subject)}：${req.reason} —— 放行? (y/N) `,
      );
      rl.close();
      return answer.trim().toLowerCase() === "y" ? "approve" : "deny";
    },
  });

  // workflow 是数据：按用户参数覆写 scan 根目录
  const def = meshAssessmentWorkflow();
  applyScanRoot(def, modelsDir);

  const outcome = args.resume !== undefined
    ? await kernel.resume(def, args.resume)
    : await kernel.run(def, { modelsDir });

  const analysisAnnotations = outcome.annotations.filter(
    (a) => a.key === "interpret" || a.key === "compose",
  );
  const report = {
    runId: outcome.runId,
    workflowId: def.id,
    workflowVersion: def.version,
    status: outcome.status,
    generatedAt: new Date().toISOString(),
    deterministic: outcome.outputs["report"] ?? null,
    analysis: analysisAnnotations.map((a) => ({ key: a.key, content: a.content })),
    planDecisions: outcome.decisions.filter((d) => d.kind.startsWith("plan.")),
  };

  await mkdir(nodePath.dirname(nodePath.resolve(args.out)), { recursive: true });
  await writeFile(nodePath.resolve(args.out), JSON.stringify(report, null, 2), "utf8");

  const deterministic = report.deterministic as
    | { modelCount?: number; overallRiskLevel?: string }
    | null;
  process.stdout.write(
    [
      `run: ${outcome.runId}`,
      `status: ${outcome.status}`,
      `models: ${deterministic?.modelCount ?? 0}`,
      `overallRisk: ${deterministic?.overallRiskLevel ?? "n/a"}`,
      `report: ${nodePath.resolve(args.out)}`,
    ].join("\n") + "\n",
  );
  storage.close();
  return exitCodeFor(outcome.status);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] !== "assess") {
    process.stderr.write('用法：main.ts assess --dir <modelsDir> [--db path] [--out path] [--resume runId] [--unavailable-model]\n');
    return 3;
  }
  try {
    const args = parseArgs(argv.slice(1));
    return await runAssess(args);
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

// 直接执行时才启动（被测试 import 时不跑）
if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
