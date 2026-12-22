/**
 * Agent Platform CLI —— 组合根（规范 §2/§5.1：唯一允许 import 全部包并做装配的层）。
 *
 * 用法：
 *   node --import tsx packages/cli/src/main.ts assess --dir <modelsDir> [选项]
 *   node --import tsx packages/cli/src/main.ts probe-model [选项]     —— 真实 LLM 连通性探测
 * 选项：
 *   --dir <path>          待评估的模型目录（默认 ./models）
 *   --db <path>           运行存储 SQLite 文件（默认 .agent-platform/runs.db）
 *   --resume <runId>      从快照恢复续跑（§12.3 A5）
 *   --out <path>          报告输出路径（默认 .agent-platform/last-report.json）
 *   --unavailable-model   注入 LLM 不可用（降级验收，§8.3）
 *   --model <fake|anthropic|none>  模型选择；缺省自动：有 ANTHROPIC_AUTH_TOKEN/API_KEY 用 anthropic，否则 fake
 *   --model-name <id>     Anthropic 模型 id；缺省 ANTHROPIC_MODEL，再缺省 claude-sonnet-5-5
 *   --meshfix-src <path>  meshFIxer 源码路径（Python 薄壁检测能力依赖；缺省能力按 unknown 降级）
 *
 * 模型接入（D8 可替换）：anthropic 走 Anthropic Messages API，鉴权/网关口径与 Claude Code
 * 环境变量一致（ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY）。
 */
import { mkdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import * as nodePath from "node:path";
import { createInterface } from "node:readline/promises";
import {
  AnthropicModelPort,
  FakeModelPort,
  JsonlObservabilitySink,
  LocalFilesystemPort,
  SqliteStoragePort,
  createNodeBindingTransports,
  resolveAnthropicOptions,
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
import { applyModelRef, applyScanRoot, meshRefSources } from "./mesh-assembly.js";
import { meshAssessmentModelScripts, newUnavailableModelPort } from "./model-scripts.js";
import { meshAssessmentPolicy } from "./policy.js";

type ModelChoice = "fake" | "anthropic" | "none";

interface CliArgs {
  dir: string;
  db: string;
  out: string;
  resume?: string;
  unavailableModel: boolean;
  model: ModelChoice;
  modelName?: string;
  meshfixSrc?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    dir: "models",
    db: nodePath.join(".agent-platform", "runs.db"),
    out: nodePath.join(".agent-platform", "last-report.json"),
    unavailableModel: false,
    model: "auto" as ModelChoice,
    modelName: undefined,
  };
  const resolveAutoModel = (): ModelChoice => {
    const env = process.env;
    return env.ANTHROPIC_AUTH_TOKEN !== undefined || env.ANTHROPIC_API_KEY !== undefined
      ? "anthropic"
      : "fake";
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
      case "--model": {
        const v = argv[++i] as string;
        if (v !== "fake" && v !== "anthropic" && v !== "none") {
          throw new Error(`--model 仅支持 fake | anthropic | none，收到 "${v}"`);
        }
        args.model = v;
        break;
      }
      case "--model-name":
        args.modelName = argv[++i] as string;
        break;
      case "--meshfix-src":
        args.meshfixSrc = argv[++i] as string;
        break;
      default:
        throw new Error(`未知参数：${a}（用法见文件头注释）`);
    }
  }
  if ((args.model as string) === "auto") args.model = resolveAutoModel();
  return args;
}

function buildAnthropicModelPort(args: CliArgs): ModelPort {
  return new AnthropicModelPort({
    model: args.modelName ?? process.env.ANTHROPIC_MODEL,
  });
}

/** 模型装配（D8）：none→全部不可用（降级验证）；fake→脚本化；anthropic→真实网关 */
function buildModelPorts(args: CliArgs): Record<string, ModelPort> {
  const ports: Record<string, ModelPort> = {
    fake: args.unavailableModel ? newUnavailableModelPort() : new FakeModelPort(meshAssessmentModelScripts()),
  };
  if (args.model === "anthropic") {
    ports["anthropic"] = buildAnthropicModelPort(args);
  }
  if (args.model === "none") {
    ports["fake"] = newUnavailableModelPort();
  }
  return ports;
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

/** probe-model：一次最小真实调用，验证网关/鉴权/模型 id 连通（耗时与成本极小） */
export async function runProbeModel(args: CliArgs): Promise<number> {
  if (args.model !== "anthropic") {
    process.stderr.write("probe-model 需 --model anthropic（或配置 ANTHROPIC_AUTH_TOKEN/API_KEY）\n");
    return 3;
  }
  const opts = resolveAnthropicOptions({ model: args.modelName ?? process.env.ANTHROPIC_MODEL });
  process.stdout.write(
    `probe: baseUrl=${opts.baseUrl} model=${opts.model} auth=${opts.authToken !== undefined ? "Bearer" : opts.apiKey !== undefined ? "x-api-key" : "无"}\n`,
  );
  const port = buildAnthropicModelPort(args);
  const started = Date.now();
  const res = await port.generate({
    messages: [{ role: "user", content: "请只回复两个字符：OK" }],
    // 思考型模型（如网关背后的 GLM）会消耗推理 token：预算留足，否则 max_tokens 截断无正文
    maxTokens: 2048,
    timeoutMs: 60_000,
  });
  process.stdout.write(
    [
      `probe: ${Date.now() - started}ms`,
      `modelId: ${res.modelId}`,
      `content: ${res.content.trim().slice(0, 80)}`,
      `usage: in=${res.usage.inputTokens} out=${res.usage.outputTokens}`,
    ].join("\n") + "\n",
  );
  return res.content.trim().toUpperCase().includes("OK") ? 0 : 1;
}

export async function runAssess(args: CliArgs): Promise<number> {
  const modelsDir = nodePath.resolve(args.dir);
  mkdirSync(nodePath.dirname(nodePath.resolve(args.db)), { recursive: true });

  const registry = new CapabilityRegistryImpl();
  registerMeshCapabilities(registry, { meshfixSrc: args.meshfixSrc });

  const storage = new SqliteStoragePort(nodePath.resolve(args.db));
  const sink = new JsonlObservabilitySink(
    nodePath.join(nodePath.dirname(nodePath.resolve(args.db)), "obs"),
  );

  const kernel = createKernel({
    registry,
    // G4：放行实际装配的模型 ref（fake 恒在；anthropic 仅在选用时）
    policy: meshAssessmentPolicy(modelsDir, [
      "fake",
      ...(args.model === "anthropic" ? ["anthropic"] : []),
    ]),
    storage,
    filesystem: new LocalFilesystemPort(),
    capabilityFsRoots: [modelsDir],
    modelPorts: buildModelPorts(args),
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

  // workflow 是数据：按用户参数覆写 scan 根目录与模型选择（D8 切换点）
  const def = meshAssessmentWorkflow();
  applyScanRoot(def, modelsDir);
  const activeModelRef = args.model === "anthropic" ? "anthropic" : "fake";
  applyModelRef(def, activeModelRef);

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
    model: activeModelRef,
    deterministic: outcome.outputs["report"] ?? null,
    analysis: analysisAnnotations.map((a) => ({ key: a.key, content: a.content, modelId: a.modelId })),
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
      `model: ${activeModelRef}`,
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
  const command = argv[0];
  if (command !== "assess" && command !== "probe-model") {
    process.stderr.write(
      '用法：main.ts assess --dir <modelsDir> [--db path] [--out path] [--resume runId] [--model fake|anthropic|none] [--model-name id]\n' +
      '      main.ts probe-model [--model-name id]\n',
    );
    return 3;
  }
  try {
    const args = parseArgs(command === "assess" ? argv.slice(1) : ["--model", "anthropic", ...argv.slice(1)]);
    return command === "probe-model" ? await runProbeModel(args) : await runAssess(args);
  } catch (error) {
    const detail =
      error instanceof Error && error.name === "ModelPortError"
        ? `${error.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    process.stderr.write(`error: ${detail}\n`);
    return 1;
  }
}

// 直接执行时才启动（被测试 import 时不跑）
const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;
if (isMain) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
