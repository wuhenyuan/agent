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
 *   --model-name <id>     Anthropic 模型 id（deep 推理档）；缺省 ANTHROPIC_MODEL，再缺省 claude-sonnet-5-5
 *   --model-quick <id>    生成档模型 id（非思考型，供 compose）；缺省 glm-5.2（网关实测 think=0）。仅 --model anthropic 时使用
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
import { applyModelRef, applyModelTiers, applyScanRoot, meshRefSources } from "./mesh-assembly.js";
import { meshAssessmentModelScripts, newUnavailableModelPort } from "./model-scripts.js";
import { meshAssessmentPolicy } from "./policy.js";

// ---- 调试埋点：AGENT_TRACE=1/true 开启，组合根侧全链路追踪，不改内核/适配器 ----
const AGENT_TRACE = process.env["AGENT_TRACE"] === "1" || process.env["AGENT_TRACE"] === "true";

function traceCli(msg: string): void {
  if (AGENT_TRACE) process.stderr.write(`[trace][cli] ${msg}\n`);
}

function truncateForTrace(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…(+${s.length - max} chars)`;
}

/** ModelPort 装饰器：把内核→适配器的每次 generate/stream 的请求/响应原文打到 stderr（[trace][http]） */
function tracingModelPort(inner: ModelPort): ModelPort {
  if (!AGENT_TRACE) return inner;
  let callCount = 0;
  const traced: ModelPort = {
    generate: async (request) => {
      const n = ++callCount;
      const started = Date.now();
      process.stderr.write(`\n[trace][http] ━━ LLM call #${n} ━━\n`);
      process.stderr.write(
        `[trace][http] request: messages=${request.messages.length}` +
        ` structuredOutputSchema=${request.structuredOutputSchema !== undefined ? "yes" : "no"}` +
        ` maxTokens=${request.maxTokens ?? "n/a"} timeoutMs=${request.timeoutMs}\n`,
      );
      for (const [i, m] of request.messages.entries()) {
        process.stderr.write(
          `[trace][http] message[${i}] role=${m.role} chars=${m.content.length}\n` +
          `[trace][http] message[${i}] content>>> ${truncateForTrace(m.content, 6000)}\n`,
        );
      }
      if (request.structuredOutputSchema !== undefined) {
        // 适配器会把本 schema 映射为强制 structured_output tool 的 input_schema（工具调用即结构化输出）
        process.stderr.write(
          `[trace][http] structuredOutputSchema (adapter turns this into the forced "structured_output" tool input_schema) >>> ` +
          `${truncateForTrace(JSON.stringify(request.structuredOutputSchema, null, 2), 2500)}\n`,
        );
      }
      try {
        const res = await inner.generate(request);
        process.stderr.write(
          [
            `[trace][http] success: ${Date.now() - started}ms modelId=${res.modelId} stopReason=${res.stopReason} usage(in/out)=${res.usage.inputTokens}/${res.usage.outputTokens}`,
            `[trace][http] content >>> ${truncateForTrace(res.content, 1200)}`,
            `[trace][http] structuredOutput >>> ${truncateForTrace(JSON.stringify(res.structuredOutput, null, 2) ?? "undefined", 2500)}`,
          ].join("\n") + "\n",
        );
        return res;
      } catch (error) {
        process.stderr.write(
          `[trace][http] threw after ${Date.now() - started}ms: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`,
        );
        throw error;
      }
    },
  };
  // stream 透传：装饰器不得吞掉流式能力，否则内核条件流式失效（v5 教训：包装时丢可选方法）
  const innerStream = inner.stream?.bind(inner);
  if (innerStream !== undefined) {
    traced.stream = async function* (request) {
      const n = ++callCount;
      const started = Date.now();
      process.stderr.write(`\n[trace][http] ━━ LLM call #${n} (stream) ━━\n`);
      process.stderr.write(
        `[trace][http] request: messages=${request.messages.length}` +
        ` structuredOutputSchema=${request.structuredOutputSchema !== undefined ? "yes" : "no"}` +
        ` maxTokens=${request.maxTokens ?? "n/a"} timeoutMs=${request.timeoutMs}\n`,
      );
      let deltas = 0;
      try {
        for await (const evt of innerStream(request)) {
          if (evt.type === "done") {
            const res = evt.response;
            process.stderr.write(
              [
                `[trace][http] success: ${Date.now() - started}ms deltas=${deltas} modelId=${res.modelId} stopReason=${res.stopReason} usage(in/out)=${res.usage.inputTokens}/${res.usage.outputTokens}`,
                `[trace][http] structuredOutput >>> ${truncateForTrace(JSON.stringify(res.structuredOutput, null, 2) ?? "undefined", 2500)}`,
              ].join("\n") + "\n",
            );
          } else {
            deltas += 1;
          }
          yield evt;
        }
      } catch (error) {
        process.stderr.write(
          `[trace][http] threw after ${Date.now() - started}ms: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`,
        );
        throw error;
      }
    };
  }
  return traced;
}

type ModelChoice = "fake" | "anthropic" | "none";

interface CliArgs {
  dir: string;
  db: string;
  out: string;
  resume?: string;
  unavailableModel: boolean;
  model: ModelChoice;
  modelName?: string;
  /** quick 档模型 id（--model-quick）；anthropic 模式下供生成型节点（compose）使用 */
  modelQuick?: string;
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
    modelQuick: undefined,
  };
  const resolveAutoModel = (): ModelChoice => {
    const env = process.env;
    return env.ANTHROPIC_AUTH_TOKEN !== undefined || env.ANTHROPIC_API_KEY !== undefined
      ? "anthropic"
      : "fake";
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const valueOf = (flag: string): string => {
      const v = argv[++i];
      if (v === undefined || v === "" || v.startsWith("--")) {
        throw new Error(`${flag} 缺少参数值（用法见文件头注释）`);
      }
      return v;
    };
    switch (a) {
      case "--dir":
        args.dir = valueOf(a);
        break;
      case "--db":
        args.db = valueOf(a);
        break;
      case "--out":
        args.out = valueOf(a);
        break;
      case "--resume":
        args.resume = valueOf(a);
        break;
      case "--unavailable-model":
        args.unavailableModel = true;
        break;
      case "--model": {
        const v = valueOf(a);
        if (v !== "fake" && v !== "anthropic" && v !== "none") {
          throw new Error(`--model 仅支持 fake | anthropic | none，收到 "${v}"`);
        }
        args.model = v;
        break;
      }
      case "--model-name":
        args.modelName = valueOf(a);
        break;
      case "--model-quick":
        args.modelQuick = valueOf(a);
        break;
      case "--meshfix-src":
        args.meshfixSrc = valueOf(a);
        break;
      default:
        throw new Error(`未知参数：${a}（用法见文件头注释）`);
    }
  }
  if ((args.model as string) === "auto") args.model = resolveAutoModel();
  return args;
}

/** quick 档缺省模型：网关实测非思考（think=0，~1.8s），生成型节点专用 */
const DEFAULT_QUICK_MODEL = "glm-5.2";

function buildAnthropicModelPort(args: CliArgs, model: string | undefined): ModelPort {
  return new AnthropicModelPort({
    model,
    trace: AGENT_TRACE
      ? (msg) => process.stderr.write(`[trace][anthropic] ${msg}\n`)
      : undefined,
  });
}

/** 模型装配（D8）：none→全部不可用（降级验证）；fake→脚本化；anthropic→分级（deep 思考档 + quick 非思考档） */
function buildModelPorts(args: CliArgs): Record<string, ModelPort> {
  const ports: Record<string, ModelPort> = {
    fake: args.unavailableModel ? newUnavailableModelPort() : new FakeModelPort(meshAssessmentModelScripts()),
  };
  if (args.model === "anthropic") {
    // 分级装配：deep=推理档（--model-name / ANTHROPIC_MODEL，思考型）；quick=生成档（非思考型）
    ports["anthropic-deep"] = buildAnthropicModelPort(args, args.modelName ?? process.env.ANTHROPIC_MODEL);
    ports["anthropic-quick"] = buildAnthropicModelPort(args, args.modelQuick ?? DEFAULT_QUICK_MODEL);
  }
  if (args.model === "none") {
    ports["fake"] = newUnavailableModelPort();
  }
  for (const ref of Object.keys(ports)) ports[ref] = tracingModelPort(ports[ref] as ModelPort);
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
  const port = tracingModelPort(buildAnthropicModelPort(args, args.modelName ?? process.env.ANTHROPIC_MODEL));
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
  try {
  const sink = new JsonlObservabilitySink(
    nodePath.join(nodePath.dirname(nodePath.resolve(args.db)), "obs"),
    { mirrorConsole: AGENT_TRACE },
  );

  const modelPorts = buildModelPorts(args);
  const kernel = createKernel({
    registry,
    // G4：放行实际装配的模型 ref（fake 恒在；anthropic 分级仅在选用时）
    policy: meshAssessmentPolicy(modelsDir, [
      "fake",
      ...(args.model === "anthropic" ? ["anthropic-deep", "anthropic-quick"] : []),
    ]),
    storage,
    filesystem: new LocalFilesystemPort(),
    capabilityFsRoots: [modelsDir],
    modelPorts,
    transports: createNodeBindingTransports(),
    sink,
    // 领域投影在组合根装配（内核不感知 mesh）：facts / report_input 伪输出键
    refSources: meshRefSources(registry),
    // 流式增量实时回显：始终启用流式路径（trace 开关注只影响回显，不切换适配器调用路径）
    onModelStreamDelta: (delta) => {
      if (AGENT_TRACE) {
        process.stderr.write(`[trace][stream:${delta.node}] ${delta.kind}: ${delta.text}`);
      }
    },
    trace: AGENT_TRACE ? (msg) => process.stderr.write(`[trace][kernel] ${msg}\n`) : undefined,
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
  const activeModelRef = args.model === "anthropic" ? "anthropic-deep" : "fake";
  if (args.model === "anthropic") {
    // 分级路由：推理档（思考模型）→ interpret/propose；生成档（非思考模型）→ compose
    applyModelTiers(def, { deep: "anthropic-deep", quick: "anthropic-quick" });
    traceCli("model tiers: interpret/propose=anthropic-deep(思考档), compose=anthropic-quick(非思考档)");
  } else {
    applyModelRef(def, activeModelRef);
  }
  traceCli(`workflow "${def.id}" v${def.version} node order: ${Object.keys(def.nodes).join(" -> ")}`);
  traceCli(`modelsDir=${modelsDir} modelPorts=[${Object.keys(modelPorts).join(", ")}] active=${activeModelRef}`);

  const outcome = args.resume !== undefined
    ? await kernel.resume(def, args.resume)
    : await kernel.run(def, { modelsDir });
  traceCli(`kernel outcome: runId=${outcome.runId} status=${outcome.status}`);

  // 审计口径：网关可能静默替换请求模型——并列展示 requested vs served，不一致即告警
  const requestedModels = {
    deep: args.modelName ?? process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
    quick: args.modelQuick ?? DEFAULT_QUICK_MODEL,
  };
  const servedModels = [...new Set(outcome.usedModels)];
  if (args.model === "anthropic") {
    const mismatch = servedModels.filter(
      (id) => id !== requestedModels.deep && id !== requestedModels.quick,
    );
    if (mismatch.length > 0) {
      process.stderr.write(
        `warn: 网关实际服务模型与请求不一致 — requested=[${requestedModels.deep}, ${requestedModels.quick}] served=[${mismatch.join(", ")}]\n`,
      );
    }
  }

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
    modelTiers: args.model === "anthropic"
      ? {
          deep: { ref: "anthropic-deep", requested: requestedModels.deep },
          quick: { ref: "anthropic-quick", requested: requestedModels.quick },
        }
      : undefined,
    servedModels,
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
  return exitCodeFor(outcome.status);
  } finally {
    storage.close();
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command !== "assess" && command !== "probe-model") {
    process.stderr.write(
      '用法：main.ts assess --dir <modelsDir> [--db path] [--out path] [--resume runId] [--model fake|anthropic|none] [--model-name id] [--model-quick id]\n' +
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
