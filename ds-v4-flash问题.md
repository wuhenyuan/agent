# agentDemo 全量评审问题汇总（ds-v4-flash）

| 项 | 内容 |
|---|---|
| 评审日期 | 2026-12-23（汇总写入 2026-12-24） |
| 评审范围 | `docs/architecture-spec.md`、`LLM调用链路全解析.md`、`packages/*` 全部源码（约 17k 行 TS + Python 执行器）、未提交 diff |
| 评审方法 | 逐包通读实现代码；运行 `npm run typecheck`；运行全量 `vitest run`（313 条）；针对 3 个关键判断编写脚本实测验证 |
| 基线结果 | 类型检查通过；**312/313 通过**，1 条 `execution-protocol.test.ts` 的 abort 用例在整套并行负载下 10s 超时，单独重跑 178ms 通过（慢机抖动，整套耗时 183s 其中 acceptance 占 180s） |

**总体结论**：方案方向正确，实现完成度高于一般 V1 原型（分层纪律守得住、冻结决定基本有落点、测试扎实）。但**安全策略、预算记账、补充检测回流、恢复语义**四个可信性边界存在实质缺陷，且部分缺陷在单模型 `cube.obj` 演示下不可见。

---

## 一、问题总览

| 编号 | 级别 | 位置 | 一句话结论 |
|---|---|---|---|
| P0-1 | P0 | `packages/cli/src/policy.ts`、`packages/platform/src/policy.ts`、`packages/adapters-node/src/fs-local.ts` | G3 文件策略被 G1 规则旁路；TS 侧不解析符号链接 |
| P0-2 | P0 | `packages/platform/src/agent-runtime.ts`、`packages/platform/src/budget.ts` | 预算只记成功调用（失败消耗不计 → 可绕过）；`model_calls` 无上限字段 |
| P0-3 | P0 | `packages/capability-mesh/src/capabilities/risk-rules.ts`、`packages/cli/src/mesh-assembly.ts` | PlanGate 补充检测结果不回灌风险规则与确定性报告 |
| P0-4 | P0 | `packages/platform/src/workflow-runtime.ts`、`packages/platform/src/state.ts` | 取消 vs kill 恢复语义不一致；failed run resume 状态/事件矛盾；decisions 恢复丢失；dedupe 重建竞态 |
| P1-1 | P1 | `packages/capability-mesh/src/capabilities/thinwall.ts`、`python/capabilities.py` | sampledFaces=0 时输出 null 字段，必挂自身 outputSchema |
| P1-2 | P1 | `packages/capability-mesh/src/capabilities/manifold-loader.ts` | 装载失败被永久缓存，代码与注释相反 |
| P1-3 | P1 | `packages/capability-mesh/src/index.ts`、`packages/cli/src/mesh-assembly.ts` | 多模型目录只评估第一个模型，但报告 models 列全部 |
| P1-4 | P1 | `packages/platform/src/workflow-runtime.ts` | `maxSupplementRounds=3` 实际最多只执行 1 轮（无回边） |
| P1-5 | P1 | `packages/platform/src/execution.ts`、`worker-entry.ts` | 远端领域事件 payload 丢失；ArtifactRef 未落地；`reconcile()` 从未调用；临时目录/定时器泄漏 |
| P1-6 | P1 | `packages/capability-mesh/src/geometry/intersect.ts`、`topology.ts` | O(T²) 自相交 + 字符串键 Map，真实规模模型必然 unknown/timeout |
| P2-1 | P2 | 契约与内核 | Tool 契约未接线；`ModelRequest` 多个字段未被内核设置；`stream` 未实现 |
| P2-2 | P2 | `packages/capability-mesh/src/index.ts` | 初始 `plan` AgentNode 未落地；独立 plan 节点输出无处落盘 |
| P2-3 | P2 | `packages/platform/src/agent-runtime.ts` | agent 超时无重试；G4 审批不走 waiting_approval 状态机、无 decision；deny 不发 `policy.denied` |
| P2-4 | P2 | LLM 输出 | “结论可追溯 facts”只有 prompt 纪律，无机械校验 |
| P2-5 | P2 | `agent-runtime.ts`、`model-anthropic.ts`、`cli/main.ts`（未提交 diff） | 调试埋点侵入内核/适配器：直接读 env 写 stderr、重复代码、可能泄露 prompt |
| P2-6 | P2 | `python/executor.py` | `--meshfix-src` 被环境变量压制；主线程同步执行期间 cancel 帧不可达 |
| P2-7 | P2 | `packages/adapters-node/src/model-anthropic.ts` | 所有非 2xx 一律映射 unavailable，4xx 配置错误被降级矩阵吞掉 |
| P2-8 | P2 | `README.md` | 示例命令 `--workflow mesh-assessment` 不存在，直接报未知参数 |
| P2-9 | P2 | `packages/cli/src/main.ts` | 报告缺 served model（`usedModels` 未暴露） |
| P3-* | 低 | 多处 | 见第四节瑕疵清单 |

---

## 二、P0 详述

### P0-1 G3 文件策略被 G1 规则旁路（已实测）

**现象**

`PolicyEngineImpl` 只按 `PolicySubject` 形态匹配，不区分评估点（`capability.dispatch` / `fs.open` / `plan.step` / `model.call`）。`packages/cli/src/policy.ts` 第 0 条规则：

```ts
{ subject: { capability: "mesh.*" }, effect: "allow" },   // 本意是 G1 capability 派发
```

会被 G3 `fs.open` 请求命中，因为 G3 请求的 subject 同样是 `{ capability: <调用方 capabilityId> }`。实测输出：

```
fs.open subject={capability:"mesh.parse"} path=C:\Windows\win.ini → allow, matchedRule=0
```

因此文件末尾专门写的 `fsScope: ${modelsDir}/**` 只读规则（`packages/cli/src/policy.ts` 第 27-29 行附近）**对 mesh.* 能力完全不起作用**，仅对非 mesh 能力生效。

**兜底现状**

实际文件访问还有 `LocalScopedFileSystem.resolveWithin` 的 `resolve` 前缀检查（`packages/adapters-node/src/fs-local.ts` 第 49 行），可以拦住 `..` 与根外绝对路径；但**不解析符号链接**。Python 侧 `Ctx.assert_in_scope` 用了 `os.path.realpath` 有防护，TS 侧没有，两侧不一致——根目录内的 symlink 可让 TS 能力读出根外文件。

**影响**：策略层“逐次 G3 过 Policy（§6.8/§7.1 注记）”对 mesh 能力失效；现有防护仅靠 fs-local 的字符串前缀，无法防 symlink 逃逸。

**建议**

- `PolicyRule` 增加评估点维度（如 `point` 或 `appliesTo`），或 `evaluate` 时禁止无条件的 `{capability}` 规则命中 `fs.open`；
- 为 `fs.open` 增加编译期/加载期规则冲突校验；
- `fs-local.ts` 在 `resolveWithin` 中追加 `realpath`（或 `realpath.native`）校验后与 root 比对。

---

### P0-2 预算记账口径与真实消耗脱节（可被绕过）

**现象**

1. `AgentRuntime.callModel` 只在**成功**调用后 `charge("model_tokens")`（`packages/platform/src/agent-runtime.ts` 第 269-272 行）。被 `max_tokens` 截断、schema 校验失败的调用同样消耗网关 token（trace 文档里 3 次失败调用各烧满 4096 output tokens），却不进预算。一旦配置 `maxModelTokens`，模型可以靠“每次都失败但烧满 token”绕过预算上限。文档里“失败调用不计费”只在“平台侧记账”语义下成立，与网关真实计费口径不符。
2. `model_calls` 维度在 `WorkflowBudget` 契约中没有上限字段（`packages/platform/src/budget.ts` 头部注释已自认），`budget.charge("model_calls")` 永远为空操作。
3. 调用前只判 `剩余 > 0`，没有单次调用的额度约束/预估，一次调用可以远远超出剩余量；`ModelRequest.costBudget` 契约字段 adapter 完全不实施。

**建议**

- 按网关返回的 `usage` 对所有已发出并收到响应的调用记账（无论输出是否合法），或拆成 `model_tokens_billed` / `model_tokens_valid` 两个维度；
- `WorkflowBudget` 补 `maxModelCalls`；
- 调用前做下限预估/预留（如按 `maxTokens` 估算并在调用后多退少补）。

---

### P0-3 PlanGate 补充检测结果不回灌风险规则与确定性报告

**现象**

- `mesh.risk.assess` 的 `findFact` 只取**第一条**同 key fact（`packages/capability-mesh/src/capabilities/risk-rules.ts` 第 280 行）。trace 实录里确实产生了**两轮** `thin_wall` fact（主流程 `sampleStride=7` + 补充检测 `sampleStride=1`），风险规则永远使用主流程那一轮。若主流程采样没扫到薄壁、补充检测扫到了，风险等级会漏判。
- `mesh-assembly.ts` 的 `report_input` detections 由硬编码 `CAPABILITY_BY_NODE` 映射生成（`packages/cli/src/mesh-assembly.ts` 第 15 行、第 84 行），`gate.supplement.*` 合成节点**完全不在确定性报告里**。

即：LLM 提议补充检测的价值只进了分析层 prompt 与 facts 列表，没有进入规则引擎和确定性报告层，与规范 §8.3（确定性层必须完整如实呈现）和 §12.2（标记必须来自真实检测证据）冲突。

**建议**

- 明确 fact 合并策略：按 `(subject, key)` 取最新/最严/合并，或在 facts 中保留轮次并在规则侧显式定义取值语义；
- `report_input` 的 detections 改为从 run 的节点台账动态生成（扫描 `nodeStates`，包含 `gate.supplement.*`），而不是固定表。

---

### P0-4 恢复语义不一致

1. **协作取消 vs 进程 kill 恢复语义不同**：被 `kernel.cancel` 取消的在途 capability 节点落 `unknown(reason="cancelled")` 终态（`packages/platform/src/workflow-runtime.ts` 第 779-796 行）；resume 时 `stepNode` 对终态节点直接跳过（第 433-437 行），该检测永久留缺口。而进程被 kill 时节点停在 `running`，resume 会重置为 `pending` 并重跑。A5 验收测试甚至把“parse 被取消 → 不重跑、无 triangle_count 事实”固化成了断言。建议 `cancelled` 不作为合法终态（或 resume 时把 `unknown(cancelled)` 重置为 pending）。
2. **resume 已 failed 的 run**：快照 status 是终态 `failed`，`finalize` 不会迁移状态却仍然 emit `run.completed`（`workflow-runtime.ts` 第 281-288 行），事件与快照状态矛盾；resume 已 completed 的 run 会重复 emit `run.completed`。
3. **decisions 恢复丢失**：`StoragePort` 没有 `listDecisions`，`StateManager.resume` 只装载 facts/annotations（`packages/platform/src/state.ts`，代码注释自认契约缺口）。CLI 报告直接消费 `outcome.decisions`，所以 `--resume` 出的报告 `planDecisions` 为空——尽管 `appendDecisions` 一直在往 SQLite 写。
4. **`rebuildDedupeFromEvents` 是 fire-and-forget**（`workflow-runtime.ts` 第 255 行，`void (async () => …)()`）。当前同步 SQLite 下靠微任务顺序“碰巧”先完成，换任何真正异步的存储即成为竞态：resume 首节点可能读不到去重表。

**建议**：`await rebuildDedupeFromEvents(ctx)`；`StoragePort` 补 `listDecisions` 并在 `StateManager.resume` 装载；`finalize` 仅在非终态迁移时 emit 终态事件；明确取消节点的可重试性。

---

## 三、P1 详述

### P1-1 thinwall 在 sampledFaces=0 时必挂自身 outputSchema（已实测）

`packages/capability-mesh/python/capabilities.py` 在 `sampled == 0` 时输出 `thinRatio / minThicknessMm / p50ThicknessMm: None` → JSON `null`；而 `packages/capability-mesh/src/capabilities/thinwall.ts` 的 outputSchema 把这些字段声明为 `{ type: "number" }`。实测内核校验报 3 项错误：

```
thinRatio: expected type "number", got "null"
minThicknessMm: expected type "number", got "null"
p50ThicknessMm: expected type "number", got "null"
```

内核会判 `OUTPUT_SCHEMA_VIOLATION` 把节点落 failed——平面/开放面片模型本应得到“无命中”的诚实结果，而不是字段校验失败。

**建议**：schema 改为 `{ type: ["number", "null"] }`，或 `sampled == 0` 时能力返回 `unknown`。

### P1-2 manifold-loader 装载失败被永久缓存（代码与注释相反）

`packages/capability-mesh/src/capabilities/manifold-loader.ts` 第 50-61 行：

```ts
pendingLoad ??= loadDefault();
const loaded = await pendingLoad;
if (loaded) { cachedModule = loaded; pendingLoad = undefined; }
```

注释写“只缓存成功结果：失败（缺失/初始化异常）允许后续调用再次尝试”，但**失败分支没有清空 `pendingLoad`**，后续调用一直 await 那个已解析为 `undefined` 的 promise，永不重试。

**建议**：`try { … } finally { pendingLoad = undefined; }`（仅成功时保留 cachedModule）。

### P1-3 多模型目录只评估第一个模型，但报告 `models` 列全部

workflow 的检测链统一引用 `nodes.scan.output.models.0.path`（`packages/capability-mesh/src/index.ts` 第 204-208 行 `MESH_ASSESSMENT_NODE_REFS`），而 `mesh-assembly.ts` 的 `report_input` 把扫描到的**全部** `models` 写入 `report.models` 与 `modelCount`，detections 却只覆盖 `models[0]`。多模型目录下报告会显示“models: N / 检测项全是第 1 个模型”，暗示覆盖了全部模型。

**建议**：V1 要么在 workflow 层支持循环（多 pass），要么 `report.models` 只写实际评估对象并在报告中列明“未覆盖清单”；同时在规范里标注 V1 单模型限制。

### P1-4 `maxSupplementRounds=3` 实际最多只执行 1 轮

`runPlanGateNode` 在补充步骤执行完后直接 `transitionNode(gate, "succeeded")` 并 `return { kind: "goto", target: node.afterSupplement }`（`packages/platform/src/workflow-runtime.ts` 第 1239-1247 行），mesh workflow 里没有任何回到 gate 的边。规范与注释所述“每次 gate 访问执行一轮、跨 gate 访问累计 3 轮”在唯一 gate 上不可达，D10“执行中动态调整”退化成一次性补充。

**建议**：要么在规范中如实降级为“V1 单轮补充”，要么补回边/多 gate 机制（注意与 walk 跳过语义的交互）。

### P1-5 跨通道事件与资源管理缺口

- **领域事件 payload 在远端通道丢失**：`packages/platform/src/execution.ts` 第 514-526 行 `case "event"` 把帧压成 `progress { message: type }`，payload 丢弃；而 in-process 经 `emitDomainEvent` 产出的是 `capability.progress { node, domainEvent, payload }`。两条通道形态不一致，worker/python 能力的 `mesh.detection.concluded / failed` 台账不完整。
- **ArtifactRef / D14 未真正落地**：宿主 `InMemoryScopedStorage`、`worker-entry.ts` 的 `makeMemoryStorage`、Python 的 `_storage` dict 都是进程内内存，跨进程拿不到彼此产物；`workflow-runtime.scopedStorages` Map 按 run 只增不减。
- **`reconcile()` 从未被调用**（全仓 grep 只有定义处）：每次执行创建的 `os.tmpdir()/agent-platform/...` 临时目录不会清理，resume 也不清孤儿进程/目录，规范 §7.2“结束必清理”未接线。另有 `execution.ts` 的 `cancelPath` / `startInprocess` 若干定时器在取消路径未 `clearTimeout`。
- **`sink-jsonl.ts`** 每条日志 `appendFileSync` 同步写盘，事件热路径有性能隐患（低优先级，列此备查）。

### P1-6 几何算法对真实规模模型不 scale（与规范背景矛盾）

- `packages/capability-mesh/src/geometry/intersect.ts` 的 `findTriangleIntersections` 是 O(T²) 双循环 + AABB 预筛，无空间索引。默认 `maxPairs = 2_000_000`，约 2000 个三角形即达上限（C(2000,2)≈2M），25s deadline 也拦不住；真实规模（规范背景写的是 1.4M 面）的自相交检测**必然全部落 unknown(timeout/budget_exceeded)** → `risk.self_intersection_unknown` 恒定 +1 权重。诚实，但领域价值归零。
- `packages/capability-mesh/src/geometry/topology.ts` 用 `Map<string, number>` 存边（`"a:b"` 字符串键），百万面级内存/耗时风险大，15s 超时容易撞线。

**建议**：引入 BVH 或均匀网格；边表改用数值 key 或排序数组。

---

## 四、P2 中优先级（设计缺口与规范漂移）

1. **Tool 契约未接线**（规范 §6.3 标为“冻结路径”）：`deriveToolName`、`toolDefinitions`、`toolCalls` 循环在核心里都没有消费者；adapter 会映射 `toolDefinitions`，但内核从不传。`ModelRequest` 的 `systemPrompt / temperature / maxTokens / costBudget` 也从未被 `AgentRuntime` 设置（`maxTokens` 只能吃 adapter 默认 8192），`ModelPort.stream` 未实现（同步抛错）。建议在规范里明确“V1 仅结构化计划通道，Tool 路径未启用”，或补最小实现。
2. **初始 `plan` AgentNode 未落地**：规范 §12.2 第 1 步“LLM 产出初始结构化计划”在 mesh workflow 中不存在；独立 `plan` 节点的输出在 `finishAgentOutcome` 里没有落盘位置（只有 propose 经 gate 消费）。
3. **agent 超时无重试**：规范 §6.4 说超时“按 AgentNode 策略重试或落 unknown”，实现是一次超时直接进降级矩阵，AgentNode 没有重试策略字段。
4. **G4 审批语义不完整**：`agent-runtime.ts` 第 198-212 行的 `require_approval` 不迁移 run 到 `waiting_approval`、不记 `approval.*` decision，与 workflow-runtime 的 `requestApproval` 不一致；policy deny 只发 `policy.evaluated` 不发 `policy.denied`。
5. **“LLM 结论可追溯 facts”只有 prompt 纪律**：`evidence_backed` 不校验是否引用了存在的 fact key，schema 只查类型。V1 可接受，但与文档“每一句话都能追溯到 facts”有距离，建议后续加后验校验。
6. **调试埋点侵入内核/适配器（未提交 diff）**：`agent-runtime.ts` 直接读 `process.env.AGENT_TRACE` 并 `process.stderr.write`（第 34-44 行），破坏内核纯净性/可观测性分层（应走 sink 或组合根装饰器）；`trace/truncate` 在 3 个文件重复；`main.ts` 的 `tracingModelPort` 会把完整 prompt 与响应打到 stderr。建议合入前删除或收口到独立 debug 模块。
7. **Python 执行器**：`python/executor.py` 第 168 行 `os.environ.setdefault("AP_MESHFIX_SRC", meshfix_src …)` —— 环境变量已存在时显式 `--meshfix-src` 参数被忽略（参数应优先于 env）；主线程同步执行检测期间读不到 cancel 帧，`ctx.aborted` 实际永不为 True（注释已承认，但与 ctx 契约的“协作式取消”有落差）。
8. **adapter 错误分类粗糙**：`model-anthropic.ts` 把所有非 2xx（含 401/400/404）都归为 `unavailable`，配置错误会被降级矩阵吞成“无分析层”，且 `detail.body` 不进降级 reason，用户看不到 401 原因。
9. **README 示例跑不通**：`README.md` 第 30 行 `npm run cli -- assess --dir models/ --workflow mesh-assessment` 中 `--workflow` 在 `parseArgs` 里不存在，会直接抛“未知参数”。
10. **报告缺 served model**：`usedModels` 存在快照里但 `RunOutcome` 不暴露，CLI 报告只有 `model: anthropic`（请求 ref），看不到网关实际路由的 `glm-5.3-flash`（trace 文档 #4 已自认未修）。

---

## 五、P3 低优先级 / 瑕疵清单

- `validateJsonSchema` 的 `required` 用 `in` 运算符（`packages/contracts/src/jsonschema.ts`），原型链键（`constructor` / `toString`）会误判为“存在”；建议 `Object.hasOwn`。
- `globToRegExp` 的 `dir/**` 分支对 dir 内的 `*` 不转义（`packages/platform/src/policy.ts` 第 586-589 行附近），目录名含 `*` 时生成错误正则。
- `model-fake.ts` 的 `invalidThenValid` 默认 `validationErrors` 是 `string[]`，与 `SchemaIssue[]` 契约不符，修复指令会打印 `undefined: undefined`。
- `parseAsciiStl` 遇到首个 `endsolid` 即 `break`，多 solid 拼接的 ASCII STL 会被静默截断。
- `model-anthropic.ts` 的 `stream?()` 同步抛错而非返回 rejected 异步迭代器；`mapMessage` 对空 assistant content 没有兜底（修复轮 raw 为空时 Anthropic API 会拒收空 content）。
- `parseArgs` 不校验选项缺失值（`--dir` 后无参数 → `undefined` 进 `resolve` 抛 TypeError）。
- `runAssess` 中 `storage.close()` 不在 `finally` 里；`--resume` 时 workflow 用当前 `--dir/--model` 重建，与快照来源不一致不会报错。
- 注释/文档 stale：mesh workflow 里“超时放宽到 120s”注释与 `180_000` 不符；规范 §11 顶部写 Node 22 LTS 又写“Node 24 内置 node:sqlite”；trace 文档 §8.3 仍写 120s；`workflow-e2e.test.ts` 一条用例标题“终态 run → 抛错”与正文不符；facts 键命名不统一（parse 用 `mesh.triangle_count` / `mesh.degenerate_triangles`，topology 用 `degenerate_triangles`）。
- `models/cube.obj` 与 `LLM调用链路全解析.md` 目前仍是 untracked，注意确认是否入库。

---

## 六、验证记录

| 验证项 | 方式 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck`（`tsc -b`） | 通过 |
| 全量测试 | `npx vitest run` | 312/313 通过；`execution-protocol.test.ts` 的 abort 用例 10s 超时 |
| 失败用例隔离重跑 | `npx vitest run packages/platform/src/execution-protocol.test.ts` | 11/11 通过（178ms），确认是负载下抖动 |
| thinwall null 字段 | `tsx` 脚本对 `thinwallInspectDescriptor.outputSchema` 校验 sampled=0 输出 | 3 项 `expected type "number", got "null"` |
| G3 策略旁路 | `PolicyEngineImpl` + `meshAssessmentPolicy` 评估 `fs.open` | mesh.parse 越界路径 → `allow (matchedRule=0)`；toy.read → `deny` |
| `isMain` URL 判断 | `new URL("file://D:/...")` | 规范化后与 `import.meta.url` 一致（`file:///D:/...`），Windows 可用 |

---

## 七、建议修复顺序

1. **可信性边界**：P0-1（policy 评估点 / fs realpath）→ P0-2（按实际消耗记账 + model_calls 上限）→ P0-3（补充 fact 回流 risk/report）→ P0-4（取消与 resume 语义、decisions 恢复、dedupe await）。
2. **确定性缺陷**：P1-1 thinwall schema → P1-2 loader 缓存 → P1-5 事件 payload / 临时目录清理。
3. **方案决策回流规范**：多模型循环（P1-3）、PlanGate 多轮（P1-4）、Tool 路径 / ArtifactRef 是否 V1 启用、性能索引（P1-6）。
4. **清理工作区**：调试埋点收口或移除（内核侧不读 env）、修 README、提交 trace 文档与样例模型。
5. **补测试**：为 P0-1 / P0-2 / P0-3 / P1-1 / P1-2 各补防回归用例；处理 acceptance 套件 180s 耗时与 `execution-protocol` 10s 超时抖动（提高该用例 timeout 或降低并行争用）。
