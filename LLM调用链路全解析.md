# agentDemo LLM 调用链路全解析

> 本文基于 **2026-12-22 真实运行**的 trace 记录撰写，所有数据、日志摘录均来自实际执行结果，
> 非推测。运行环境：内网网关 `https://claude.jlcops.com/api`（请求 claude-sonnet-5-5，实际由
> `glm-5.3-flash` 服务，带 thinking 块）。
>
> 配套产物：
> - 探测日志：`.agent-platform/trace-probe.log`（23 行）
> - 全流程日志：`.agent-platform/trace-assess.log`（1731 行）
> - 最终报告：`.agent-platform/last-report.json`

---

## 0. 一图流：整个链路长什么样

```
packages/cli/src/main.ts（组合根，唯一允许 import 全部包的层）
  │  装配：registry / policy / storage(SQLite) / sink(JSONL) / modelPorts / transports
  │  ※本次埋点也全部住在这里：tracingModelPort 装饰器 + sink mirrorConsole
  ▼
kernel.run(workflowDef)                          packages/platform/src/kernel.ts
  ▼
WorkflowRuntime.walk()                           packages/platform/src/workflow-runtime.ts
  │  线性执行 13 个节点，逐节点发事件（node.started / node.completed / …）
  │  事件 → KernelObservability.logEvent → JsonlObservabilitySink（JSONL 落盘 + 控制台回显）
  │
  ├─ capability 节点 ×9：scan→parse→topology→selfx→manifold→boolean→thinwall→risk→report
  │    每步过 G1 policy（capability.dispatch）→ 执行 → 输出 schema 校验 → 落 outputs+facts
  │    （全程不碰 LLM，本次 7 个检测节点全部成功）
  │
  ├─ agent 节点 ×3：interpret / propose / compose —— 真正调 LLM 的地方
  │    ▼
  │  AgentRuntime.runNode()                     packages/platform/src/agent-runtime.ts
  │    ├─ buildMessages()：instructions + facts + prior annotations + 能力目录 + 输出纪律
  │    ├─ callModel()：
  │    │   ① 预算检查（model_tokens 剩余）
  │    │   ② G4 policy（point="model.call"，subject={tool: modelRef}）
  │    │   ③ require_approval 时问审批（本次规则全是 allow，未触发）
  │    │   ④ port.generate() → 真正的 HTTP 调用
  │    │   ⑤ 成功 → 记账 tokens/calls；失败 → 记 model.failed
  │    │   ⑥ 内核边界 schema 校验（§6.4 信任纪律）
  │    └─ invalid_output → 修复轮（仅一次）：原始回复 + 校验错误回喂，再调一次
  │
  └─ planGate 节点 ×1：gate —— 校验 propose 产出的 DetectionPlan
       计划校验链（schema→存在性→G2 policy→预算→去重）→ 逐步骤执行补充检测

AnthropicModelPort.generate()                    packages/adapters-node/src/model-anthropic.ts
  │  buildRequestBody()：messages + system 合并 + tools + 强制 structured_output 工具
  │  + tool_choice 锁定；adapter 侧先做一遍 schema 预校验
  ▼
fetch POST {ANTHROPIC_BASE_URL}/v1/messages      ← HTTP 出口，真正的网络请求
  ▼
网关（glm-5.3-flash）返回 content blocks：[thinking, tool_use, text?]
  ▼
解析 → structuredOutput（取强制工具入参）→ 回流内核 → 校验 → 修复轮或成功
```

**本次运行结果**：13 节点全部成功，run 状态 `completed`，overallRisk `low`。
**LLM 共调用 6 次**（3 个 agent 节点 × 2 次）：每个节点第一次都因 `max_tokens` 截断而
schema 校验失败，第二次（修复轮）全部成功。LLM 总耗时 ≈ 277.7s，成功调用合计消耗
17,469 tokens（失败的首次调用不计费）。

---

## 1. 埋点是怎么装的（以及怎么复现）

三个层面，全部由环境变量 `AGENT_TRACE=1` 控制，不设就完全静默：

| 层 | 标签 | 实现位置 | 记录内容 |
|---|---|---|---|
| 组合根 | `[trace][cli]` | `main.ts` 的 `traceCli()` | 装配信息（模型端口、节点顺序）、run 结果 |
| HTTP 边界 | `[trace][http]` | `main.ts` 的 `tracingModelPort()` 装饰器 | 每次 LLM 调用的完整 prompt、schema、响应 JSON、耗时、token |
| 适配器 | `[trace][anthropic]` | `model-anthropic.ts` 内 `trace()` | 最终 HTTP 请求体、HTTP 状态、响应解析细节、schema 预校验结论 |
| 内核 | `[trace][kernel]` | `agent-runtime.ts` 内 `trace()` | runNode 元信息、prompt 规模、修复轮进入时机 |
| 事件流 | `[info] ... event <type>` | sink 的 `mirrorConsole` 选项 | 内核事件全量回显（node/capability/model/policy/budget/plan） |

关键设计：`tracingModelPort` 是**装饰器**——包住任何 `ModelPort`，在 `generate()` 前后
写 trace，不改内核与适配器的任何逻辑。事件回显则复用了内核既有的观测管道
（`workflow-runtime.ts:204` 把每个事件交给 `KernelObservability.logEvent` → sink），
只需在组合根构造 sink 时打开 `mirrorConsole: AGENT_TRACE`，零内核改动。

复现命令（Git Bash）：

```bash
# 最小连通性探测（1 次 LLM 调用，~1.4s）
AGENT_TRACE=1 npm run cli -- probe-model --model anthropic \
  > .agent-platform/trace-probe.log 2>&1

# 完整工作流（13 节点，本次 6 次 LLM 调用，~6 分钟）
AGENT_TRACE=1 npm run cli -- assess --model anthropic \
  > .agent-platform/trace-assess.log 2>&1
```

环境变量要求：`ANTHROPIC_AUTH_TOKEN`（或 `ANTHROPIC_API_KEY`）必配；
`ANTHROPIC_BASE_URL` 指向网关；模型 id 可用 `--model-name` 或 `ANTHROPIC_MODEL` 覆盖。
样例模型：`models/cube.obj`（8 顶点 12 三角形的单位立方体，水密流形）。

---

## 2. 分层职责与关键代码位置

| 层 | 包 | 关键文件 | 职责 |
|---|---|---|---|
| 组合根 | `@agent-platform/cli` | [packages/cli/src/main.ts](packages/cli/src/main.ts) | 装配一切（规范 §5.1：唯一允许 import 全部包的层）；解析参数；构造 kernel；输出报告 |
| 契约 | `@agent-platform/contracts` | [packages/contracts/src/model.ts](packages/contracts/src/model.ts) | `ModelPort`/`ModelRequest`/`ModelResponse`/`ModelPortError` 等接口与类型化失败 |
| 内核 | `@agent-platform/platform` | [packages/platform/src/workflow-runtime.ts](packages/platform/src/workflow-runtime.ts) | 解释执行 workflow：线性 walk、事件、policy、预算、去重、计划校验链 |
| 内核 | 同上 | [packages/platform/src/agent-runtime.ts](packages/platform/src/agent-runtime.ts) | 单个 agent 节点的 LLM 调用生命周期：prompt 组装、三道关卡、修复轮、降级 |
| 适配器 | `@agent-platform/adapters-node` | [packages/adapters-node/src/model-anthropic.ts](packages/adapters-node/src/model-anthropic.ts) | Anthropic Messages API 直连：请求体构造、强制工具、HTTP、响应解析、预校验 |
| 观测 | adapters-node | [packages/adapters-node/src/sink-jsonl.ts](packages/adapters-node/src/sink-jsonl.ts) | JSONL 三件套（logs/metrics/spans）落盘 + 可选控制台镜像 |
| 领域能力 | `@agent-platform/capability-mesh` | [packages/capability-mesh/src/index.ts](packages/capability-mesh/src/index.ts) | mesh 检测能力注册 + workflow 定义（13 节点） |

设计要点（为什么这样分层）：

- **内核不认识厂商**：`AgentRuntime` 只 import `ModelPort` 契约，换 LLM = 换 adapter，
  内核零改动（D8 可替换性）。
- **LLM 只产出决策**：模型输出永远不是直接可信的业务结果——必须过内核边界的
  JSON Schema 校验；失败走修复轮，仍失败走降级矩阵（§6.4 / §8.3）。
- **workflow 是数据**：13 个节点是 `meshAssessmentWorkflow()` 返回的纯数据定义，
  组合根可按用户参数覆写（`applyScanRoot` / `applyModelRef`）。
- **模型选择是装配问题**：`buildModelPorts()` 决定 `fake`/`anthropic`/`none` 哪个端口存在，
  G4 policy 只放行实际装配的 ref（换模型 = 改组合根一处 + policy 规则自动跟着走）。

---

## 3. 一次 LLM 调用的完整生命周期（以 interpret 为例的 12 步）

以日志行号为索引（trace-assess.log），这是每个 agent 节点都会走一遍的固定流程：

| 步 | 发生什么 | 代码位置 | 本次日志证据 |
|---|---|---|---|
| 1 | workflow 走到 agent 节点，发 `node.started` | workflow-runtime.ts（runAgentNodeStep） | L88 `event node.started {"node":"interpret","kind":"agent"}` |
| 2 | 内核 `runNode`：确定 schema、组装 prompt | agent-runtime.ts `runNode()`/`buildMessages()` | L89-90 `[trace][kernel] runNode "interpret" … schema=node.structuredOutputSchema`、`prompt 组装: 1 条消息 / 3942 chars` |
| 3 | 预算检查：`model_tokens` 剩余量 | agent-runtime.ts `callModel()` 前置 | （余量充足，未发 `budget.exceeded`） |
| 4 | G4 policy：`point="model.call"`，subject=`{tool:"anthropic"}` | agent-runtime.ts `callModel()` | L91 `event policy.evaluated {"point":"model.call","effect":"allow","matchedRule":5}` |
| 5 | （若 require_approval）问审批人 | agent-runtime.ts → 组合根 approval 回调 | 本次未触发（规则全 allow） |
| 6 | 发 `model.invoked` 事件（带 attempt 序号） | agent-runtime.ts | L92 `event model.invoked {"node":"interpret",…,"attempt":1}` |
| 7 | 穿过装饰器：`[trace][http]` 记录完整请求 | main.ts `tracingModelPort` | L94-96 `━━ LLM call #1 ━━`、prompt 全文、schema JSON |
| 8 | adapter 构造 Anthropic 请求体并预校验 | model-anthropic.ts `buildRequestBody()` | L290-291 `[trace][anthropic] → POST …`、请求体 JSON |
| 9 | `fetch POST {baseUrl}/v1/messages`，AbortSignal 超时兜底 | model-anthropic.ts `generate()` | L292 `← HTTP 200 OK` |
| 10 | 解析响应 blocks → 取强制工具入参 → adapter 侧 schema 预校验 | model-anthropic.ts | L293-295 `解析: model=glm-5.3-flash stopReason=max_tokens …`、`预校验: 失败 ✗ 4 项` |
| 11a | 预校验失败 → 抛 `ModelPortError("invalid_output")` → 内核记 `model.failed` → **进入修复轮**（重走 2-7 步，messages 变 3 条） | agent-runtime.ts catch 分支 | L296-301 `threw after 74860ms`、`event model.failed …"attempt":1`、`[trace][kernel] ↻ … attempt=2` |
| 11b | 预校验通过 → 回到内核，内核边界**再校验一次**（信任纪律）→ 成功则记账（model_calls+1、model_tokens+n）、发 `model.completed`、落 annotation | agent-runtime.ts / workflow-runtime.ts `finishAgentOutcome` | L539-543 `event model.completed {"usage":{…2366},"durationMs":39851,"attempt":2}`、`node.completed {"status":"succeeded"}` |
| 12 | 控制流 `next` → 下一个节点 | workflow-runtime.ts `walk()` | L545 `event node.started {"node":"gate",…}` |

**计费纪律**：只有成功的调用才 charge（`model_calls` +1、`model_tokens` + in/out 总量）；
失败调用不消耗预算（agent-runtime.ts 注释：「仅成功调用计费」）。

---

## 4. probe-model 实录（完整日志 + 逐行解读）

probe-model 是最小真实调用：不走 workflow、不组 prompt，就是一次裸的 `generate()`，
用来验证「网关地址 + 鉴权 + 模型 id」三件事。

```log
probe: baseUrl=https://claude.jlcops.com/api model=claude-sonnet-5-5 auth=Bearer
                                        ← resolveAnthropicOptions 的解析结果（env → 缺省链）

[trace][http] ━━ LLM call #1 ━━
[trace][http] request: messages=1 structuredOutputSchema=no maxTokens=2048 timeoutMs=60000
[trace][http] message[0] role=user chars=11
[trace][http] message[0] content>>> 请只回复两个字符：OK
                                        ← 装饰器视角：内核/CLI 交给 ModelPort 的原始请求

[trace][anthropic] → POST https://claude.jlcops.com/api/v1/messages model=claude-sonnet-5-5
                            auth=Bearer messages=1 tools=0 schema=无 maxTokens=2048 timeout=60000ms
[trace][anthropic]    请求体: {"model":"claude-sonnet-5-5","max_tokens":2048,"messages":[
                            {"role":"user","content":"请只回复两个字符：OK"}]}
                                        ← 适配器视角：最终发出去的 HTTP 请求体
                                        ← probe 显式给了 maxTokens:2048（思考型模型要留推理预算）

[trace][anthropic] ← HTTP 200 OK
[trace][anthropic]    解析: model=glm-5.3-flash stopReason=end_turn usage=in:19/out:35
                            blocks=[thinking,text] textChars=2 toolUse=[]
                                        ← 三个关键信息：
                                        ← ① 网关把 claude-sonnet-5-5 路由到了 glm-5.3-flash
                                        ← ② 响应里有 thinking 块（思考型模型实锤）
                                        ← ③ stopReason=end_turn，正文 2 字符

[trace][http] success: 1370ms modelId=glm-5.3-flash stopReason=end_turn usage(in/out)=19/35
[trace][http] content >>> OK

probe: 1370ms          ← CLI 汇总：含 "OK" → exit 0
modelId: glm-5.3-flash
content: OK
usage: in=19 out=35
```

---

## 5. assess 全流程实录

### 5.1 装配（run 开始前）

```
[trace][cli] workflow "mesh-assessment" v1.0.0 node order:
  scan → parse → topology → selfx → manifold_import → boolean_diff → thinwall
  → interpret → gate → propose → risk → report → compose
[trace][cli] modelsDir=D:\code\agentDemo\models modelPorts=[fake, anthropic] active=anthropic
```

- 节点顺序 = `nodes` 对象的键顺序（内核的线性 fall-through 语义）；
- `fake` 端口恒装配（降级验收用），`anthropic` 端口因 `--model anthropic` 加入；
- 三个 agent 节点的 `modelRef` 已被 `applyModelRef(def, "anthropic")` 从 "fake" 覆写。

### 5.2 确定性能力阶段（7 个节点，零 LLM）

每个节点的固定节拍：`node.started` → G1 policy（capability.dispatch）→
`capability.invoked` → progress 事件流 → `capability.completed` → `node.completed`，
外加 span/metric 各一条。本次全部成功：

| 节点 | 能力 | 耗时 | 关键输出（进 facts） |
|---|---|---|---|
| scan | fs.scan_models | 194ms | 发现 1 个模型：models/cube.obj（obj, 242 字节） |
| parse | mesh.parse | 503ms | 12 个三角形；degenerate=0 |
| topology | mesh.topology.inspect | 573ms | boundary_edges=0、non_manifold_edges=0、connected_components=1 |
| selfx | mesh.self_intersection.check | 521ms | exact 模式，0/18 对相交 |
| manifold_import | mesh.manifold.import_test | 600ms | imported=true，volume=1，genus=0 |
| boolean_diff | mesh.boolean.difference_test | 570ms | 布尔差集成功（结果 24 三角形） |
| thinwall | mesh.thinwall.inspect | **6136ms** | 0/2 采样面低于 0.5mm，minThickness=1mm（Python Binding，expensive 档） |

> thinwall 是唯一的 Python Binding 能力（meshFIxer M1：Embree 法线距离射线 + 体素仲裁），
> `costTier: "expensive"`、独占并���、600s 超时。它成功了——说明本机 Python 环境
> （numpy/trimesh/embreex）可用。若缺失，按描述会降级为 unknown，run 继续走
> （`errorPolicy.failFast: false`）。

这些 facts 是后面所有 LLM prompt 的原料——interpret 的 3942 字符 prompt 里，
`# Facts` 段就是上面这张表的 JSON 形式（13 条 fact 记录）。


### 5.3 interpret 节点：第一次失败 → 修复轮 → 成功

**Prompt 解剖**（call #1，单条 user 消息，3942 chars，`buildMessages()` 的四段拼装）：

1. **角色指令**（`INTERPRET_INSTRUCTIONS`）：解读员身份 + 四条纪律
   （事实结论注明 fact 键 / 推测单独放 speculation / 无法回答进 open_questions /
   不得篡改事实、不得自行认定根因、不得直接给兼容性结论）；
2. **`# Facts`**：13 条检测事实的 JSON（只读声明：「你无写入通道」）；
3. **`# 输出纪律`**：必须调 structured_output 工具提交、禁止纯文本作答
   （这是给弱模型的协议明示，纯文本会被判 invalid_output）；
4. 同时以**强制工具**形式给了 schema（summary / evidence_backed / speculation /
   open_questions 四字段全必填、additionalProperties: false）。

**第一次尝试（call #1）——失败，74860ms：**

```
[trace][anthropic]    解析: stopReason=max_tokens usage=in:1591/out:4096
                      blocks=[thinking,tool_use] toolUse=[structured_output]
[trace][anthropic]    adapter 侧 schema 预校验: 失败 ✗ 4 项 → invalid_output
[trace][http] threw after 74860ms: ModelPortError: structured output failed schema validation (4 issue(s))
```

根因（本文档最重要的发现）：**`stopReason=max_tokens`**。
网关背后的 glm-5.3-flash 是思考型模型——先输出 thinking 块再输出 tool_use。
max_tokens 默认 4096（adapter 的 `resolveAnthropicOptions` 缺省），thinking 吃掉大头后
**工具入参 JSON 被拦腰截断**，所以 schema 校验报 4 项错误（缺 required 字段）。
注意：HTTP 是 200、强制工具也调了——失败发生在「输出完整性」而非「协议遵从」。

**修复轮（call #2）——成功，39851ms：**

内核 catch 到 invalid_output 后，把 messages 从 1 条扩到 3 条重发：

```
message[0] role=user      原始 prompt（3942 chars，原样重发）
message[1] role=assistant chars=0     ← 见 §7.2：本次是空的（原始回复没被带回来）
message[2] role=user      修复指令（129 chars）：
  你上一次的回复未通过 schema 校验。
  校验错误：
  anthropic: structured output failed schema validation (4 issue(s))
  请严格按 schema 重新输出（只输出 JSON，不要附加说明）。
```

第二次响应：`stopReason=tool_use`（没撞上限了），usage 1639/2366，预校验通过，
内核边界校验通过，产出高质量 annotation：8 条 evidence_backed（每条都引用了 fact 键）、
5 条 open_questions（如「薄壁仅采样 2/12 面，覆盖率有限」）、3 条 speculation、
一段综合 summary。`interpret` 节点 succeeded。

> 修复轮为什么这次能成？第二次 thinking 更短（总输出 2366 < 4096），没再撞上限。
> 修复指令本身没提供任何新信息（见 §7.2 的弱点分析），起作用的是「再试一次」。

### 5.4 gate + propose：计划校验链全流程

interpret 之后是 `gate`（planGate 节点）。gate 不直接执行，而是驱动 `propose` 节点
产出 DetectionPlan，然后走**固定顺序的计划校验链**（workflow-runtime.ts `validatePlan`）：

```
propose prompt = 17653 chars（call #3）：
  角色指令（补充检测规划员，四条纪律：只能选已注册能力/每步给 input+purpose/
  注意预算禁重复/没有值得提议的就返回空 steps）
  + # Facts（13 条）
  + # Prior annotations（interpret 刚产出的解读——这是 annotations 段首次进入 prompt）
  + # Registered capabilities（整个能力目录：id/版本/描述/stability/inputSchema）
  + # Output contract（DetectionPlan 结构说明）
  + # 输出纪律
```

- **call #3 失败**：又是 `max_tokens`（out:4096 撞墙），2 项 schema 错误，68414ms；
- **call #4 修复轮成功**：18630ms，usage 5541/1689，产出计划：

```json
{
  "rationale": "……唯一能用已注册 Capability 补齐的是薄壁检测的采样覆盖率——
                当前事实仅 sampledFaces=2（stride=7），对 12 面小模型以 sampleStride=1
                重跑成本极低且直接闭合该缺口……其余缺口均无对应能力，不为凑数提议。",
  "steps": [{ "capabilityId": "mesh.thinwall.inspect",
              "input": { "modelPath": "…cube.obj", "sampleStride": 1, "thresholdMm": 0.5 },
              "purpose": "全量面采样重跑薄壁检测……" }]
}
```

校验链逐环过（事件流完整可见）：

```
event plan.proposed  {"node":"gate","stepCount":1,"attempt":1}
event policy.evaluated {"point":"plan.step","effect":"allow","matchedRule":3,
                        "subject":"mesh.thinwall.inspect","step":0}   ← G2：预算内自动放行
event plan.validated {"node":"gate","stepCount":1}
```

### 5.5 补充检测执行：gate.supplement.0

校验通过后，gate 用**合成节点**（`gate.supplement.0`）执行计划的每一步——
与普通 capability 节点走完全相同的状态机/事件/重试/观测（workflow-runtime.ts
把 plan step 包装成伪 CapabilityNode 复用 `runCapabilityNode`）：

```
event node.started  {"node":"gate.supplement.0","kind":"capability"}
event policy.evaluated {"point":"capability.dispatch",…}      ← 补充步骤也要过 G1
event capability.completed {"durationMs":3313,…}
```

结果：全量 12 面采样，`0/12 低于 0.5mm`——把 interpret 提的「覆盖率有限」疑问
直接闭合了。这条新 fact（sampledFaces=12 版 thin_wall）随后进入 compose 的 prompt。

**为什么不算重复执行？** 去重键 = `dedupeKey(capabilityId, stableStringify(input))`，
两次 thinwall 的 input 不同（sampleStride 7 vs 1），去重表视为不同调用。
模型在 rationale 里也明确论证了这一点（「输入与上次不同故不构成重复」）。

gate 落终态：`node.completed {"node":"gate","status":"succeeded","supplementRounds":1}`，
控制流 goto → risk。

### 5.6 risk + report：确定性收尾层

- **risk**（66ms）：`mesh.risk.assess` 纯规则引擎，8 条内置规则
  （边界边/非流形边/退化三角形/薄壁/自相交/自相交未知/manifold 失败/布尔失败）
  **全部未命中** → `风险等级 low（权重 0）`。每条规则的判定依据（factFound、
  observedValue）都写进了报告——「低风险」是规则零命中，不是证据缺失。
- **report**（51ms）：`report.generate` 产出确定性报告层（检测明细 + 风险结果 +
  版本表）。规范 §12.2 的分层设计：**确定性层由代码产出，LLM 只写分析层**，
  后者缺席时报告仍成立。

### 5.7 compose：分析层撰写（同样的一波三折）

compose 的 prompt（10859 chars）= 撰写员指令（只写分析层、不得重复确定性层的事实/
计数/风险等级）+ Facts（现在含两轮 thin_wall）+ Prior annotations（interpret 的解读）
+ 输出纪律 + 同一个 annotation schema。

- **call #5 失败**：第三次 `max_tokens` 截断（out:4096），4 项错误，46635ms；
- **call #6 修复轮成功**：29348ms，usage 3964/2270。产出分析层：
  - evidence_backed 6 条（含「低风险来自 8 条规则零命中而非证据缺失」「两轮薄壁互证，
    覆盖率疑问已消解」这类跨节点关联）；
  - open_questions 5 条（布尔输出未独立校验封闭性 / 法线朝向未覆盖 / volume=1 无尺寸基准 /
    单位约定未声明 / weldEpsilon 普适性未验证）+ 对应的后续检测建议；
  - speculation 5 条（明确标注「不构成认定」）。

compose 落 annotation 后 → `run.completed`，outputs 键清单里能看到全部 11 个产出
（含 `gate.supplement.0`）。

### 5.8 run 收尾与 CLI 汇总

```
event run.completed {"outputs":["__input__","scan","parse","topology","selfx",
                     "manifold_import","boolean_diff","thinwall","gate.supplement.0","risk","report"]}
[span] workflow mesh-assessment outcome=completed
[trace][cli] kernel outcome: runId=run-mesh-assessment-mxyj7k1a-1-9mnh9i status=completed
run: run-mesh-assessment-mxyj7k1a-1-9mnh9i
status: completed
model: anthropic
models: 1
overallRisk: low
report: D:\code\agentDemo\.agent-platform\last-report.json
assess exit: 0
```

`last-report.json` 的结构 = 确定性层（`deterministic`：report.generate 的输出）+
分析层（`analysis`：interpret/compose 两条 annotation，带 modelId）+ 决策记录
（`planDecisions`：plan.accepted 等）。这份「代码写事实层 + LLM 写分析层」的
双拼结构正是整个架构的意图：LLM 的每一句话都能追溯到 facts。

---

## 6. 六次 LLM 调用汇总表

| # | 节点 | attempt | 结果 | 耗时 | tokens(in/out) | stopReason | 失败原因 |
|---|---|---|---|---|---|---|---|
| 1 | interpret | 1 | ✗ schema 4 项 | 74,860ms | 1591/4096 | **max_tokens** | thinking 挤占预算，工具入参截断 |
| 2 | interpret | 2 | ✓ | 39,851ms | 1639/2366 | tool_use | — |
| 3 | propose | 1 | ✗ schema 2 项 | 68,414ms | 5493/4096 | **max_tokens** | 同上 |
| 4 | propose | 2 | ✓ | 18,630ms | 5541/1689 | tool_use | — |
| 5 | compose | 1 | ✗ schema 4 项 | 46,635ms | 3916/4096 | **max_tokens** | 同上 |
| 6 | compose | 2 | ✓ | 29,348ms | 3964/2270 | tool_use | — |

- LLM 总耗时 ≈ **277.7s**；计费只算成功的 3 次（#2/#4/#6），
  合计 **17,469 tokens**（4005 + 7230 + 6234），失败的 #1/#3/#5 不计费；
- prompt 规模：interpret 3.9k chars → propose 17.7k（多了能力目录+annotations）→
  compose 10.9k（多了两轮 thin_wall facts + annotations）；
- 失败模式 **3/3 全部相同**：`max_tokens`。这不是随机抖动，是系统性配置问题
  （详见 §7.3）。


---

## 7. 关键机制深潜

### 7.1 强制工具结构化输出（协议核心）

LLM 的结构化输出不靠「请你输出 JSON」的祈使句，而是 **tool 协议强制**：

```json
// adapter 把 node.structuredOutputSchema 合成为工具（buildRequestBody）：
"tools": [{ "name": "structured_output",
            "description": "按给定 JSON Schema 输出结构化结果（强制调用）",
            "input_schema": <节点 schema> }],
"tool_choice": { "type": "tool", "name": "structured_output" }   // ← 锁死，模型没有自由发挥权
```

响应侧，`tool_use` 块的 `input` 就是结构化结果（本次 6 次调用全部走了工具通道，
`toolUse=[structured_output]`）。此外还有三层防御：

1. prompt 里同时给了 `# 输出纪律` 文字约束（弱模型兜底）；
2. adapter 拿到后先做一遍 schema 预校验（弱模型兼容：未调工具时还会尝试从纯文本
   里抠 JSON——`parseTextJsonCandidate`，本次未触发该回退路径）；
3. 内核边界**再**校验一次（§6.4 信任纪律：模型原始响应不是可信业务结果）。

### 7.2 修复轮：设计意图 vs 本次实际表现

设计（§6.4）：invalid_output 允许**一次**修复轮，回喂「原始响应 + 校验错误」，
让模型针对性修正。仍失败则按 `node.degradation` 声明降级
（interpret/compose → skip_with_marker 空标注；propose → default_branch 走 risk）。

本次实际（trace 揭示）：回喂打了折扣——

```
message[1] role=assistant chars=0          ← 原始回复没带回来（空消息）
message[2] 校验错误只有一行汇总：
  "anthropic: structured output failed schema validation (4 issue(s))"
```

原因在 `agent-runtime.ts` 的 catch 分支：只保留了 `err.kind` 和 `err.message`，
而 adapter 抛错时附带的 `validationErrors` 明细（哪 4 项、错在哪个 path）没有从
`err` 里取出来放进 `CallFailure`。也就是说 **§6.4 的「精准回喂」目前是半实现的**——
修复轮实质退化成「原样重试」。本次 3/3 侥幸成功纯靠第二次 thinking 变短；
若模型持续输出超预算，修复轮也救不回来。

### 7.3 max_tokens 截断：思考型模型的系统性坑

三次首次尝试全灭的完整因果链：

```
glm-5.3-flash 是思考型模型 → 每次响应都带 thinking 块
  → thinking + 正文 + 工具入参共享 max_tokens=4096（adapter 缺省，AgentNode 未覆写）
  → 首次尝试 thinking 都很长（模型认真规划输出）→ 预算被 thinking 吃光
  → tool_use.input 的 JSON 在中途被截断 → required 字段缺失 → schema 校验 4/2/4 项失败
  → 修复轮第二次 thinking 变短（≤2366 tokens）→ 不撞上限 → 成功
```

佐证：probe 命令的注释早就点过这个问题——「思考型模型（如网关背后的 GLM）会消耗
推理 token：预算留足，否则 max_tokens 截断无正文」，probe 自己给了 maxTokens: 2048
所以一次过。但 assess 的 agent 节点没有设置 `request.maxTokens`，
`AgentNode` 契约里也只有 `timeoutMs` 被放宽到 120s（「思考型模型放宽」注释），
**没有对应放宽输出预算**。

修复方向（按侵入性从小到大）：
a. agent 节点定义加 `maxTokens` 字段并给思考型模型配 8192+；
b. adapter 对网关模型提高缺省（如 8192）；
c. 修复轮自动翻倍 max_tokens（修一次不行就给更多空间）。

### 7.4 三道 policy 关卡与规则命中对照

policy 是**默认拒绝**（`default: "deny"`），放行全靠显式规则（cli/src/policy.ts）。
本次每个 LLM 调用前的 `matchedRule` 都能在规则表里对上号：

| 事件里的 matchedRule | 规则 | 含义 |
|---|---|---|
| 0 | `{capability:"mesh.*"}` | 6 个 mesh 检测能力放行 |
| 1 | `{capability:"fs.scan_models"}` | 目录扫描放行 |
| 2 | `{capability:"report.generate"}` | 报告生成放行 |
| 3 | `{planAction:"*", conditions:{withinBudget:true}}` | G2：计划步骤预算内自动放行 |
| 5 | `{tool:"anthropic"}` | **G4：model.call 放行 anthropic 端口**（规则 4 是 fake） |

注意三个细节：
- G4 在**每次** generate 前都评估（含修复轮），所以 6 次调用有 6 条
  `policy.evaluated(point=model.call)` 事件；
- policy 拒绝的模型调用**不计费**（在 port.generate 之前就拦下了）；
- `require_approval` 效果会回调组合根的 approval 函数（CLI 里是终端 y/N 问答），
  本次规则集里没有任何 require_approval 规则，故全程未触发。

### 7.5 预算与去重

- **预算维度**：`model_calls`（次数）、`model_tokens`（成功调用的 in+out 总量）、
  `capability_invocations`（按 costTier 计价）、`supplement_rounds`（计划补充轮数，
  gate 声明 maxSupplementRounds=3 封顶）。本次消耗：model_calls=3、model_tokens=17469、
  supplement_rounds=1——远未触顶。
- **去重**：`dedupeKey(capabilityId, stableStringify(input))`。同能力同输入的成功执行
  会命中去重表直接 skipped（复用既有输出）。补充检测 thinwall(stride=1) 与主流程
  thinwall(stride=7) 输入不同，各自落账（事件里能看到两个不同的 dedupeKey）。

### 7.6 降级矩阵：本次为什么一次都没触发

`node.degradation` 只在「两次尝试都失败」后才生效。本次每个节点第二次都成功了，
所以 skip_with_marker（空标注 + 报告注明「无分析解读」）和 default_branch
（propose 失败 → 直接走 risk）都只是**待命状态**。想观察降级行为：
`--model none`（全部端口不可用）或 `--unavailable-model`，或断网跑 assess。

---

## 8. 网关行为观察（对接真实环境的注意点）

1. **模型路由**：请求 `claude-sonnet-5-5`，服务 `glm-5.3-flash`（6/6 一致）。
   响应里的 `model` 字段是网关真实路由结果，内核 `addUsedModel` 记的也是它——
   审计「实际用了哪个模型」要看响应，不能只看请求。
2. **thinking 块**：响应 blocks 形如 `[thinking, tool_use]`。thinking 是网关/模型的
   私有推理输出，adapter 不解析它，但它**消耗 max_tokens 与时长**（本次每个失败
   调用烧满 4096 out、耗时 47-75s）。
3. **延迟量级**：简单调用 1.4s；带 schema 的认真调用 19-75s。给 agent 节点配
   timeoutMs 时要按「thinking 长度 × 输出长度」估，120s 的放宽是合理的。

---

## 9. 观测产物地图

| 产物 | 路径 | 内容 |
|---|---|---|
| trace 日志 | `.agent-platform/trace-probe.log` / `trace-assess.log` | 本文所有引用的来源（stderr+stdout 合流） |
| logs.jsonl | `.agent-platform/obs/logs.jsonl` | 每个 run 事件一行 JSON（同控制台回显内容，含 eventId 链） |
| metrics.jsonl | `.agent-platform/obs/metrics.jsonl` | model.tokens / model.duration_ms / capability.duration_ms |
| spans.jsonl | `.agent-platform/obs/spans.jsonl` | run→node→capability/model 三层 span（parentSpanId 因果链） |
| 最终报告 | `.agent-platform/last-report.json` | 确定性层 + analysis annotations + planDecisions |
| 运行存储 | `.agent-platform/runs.db`（SQLite） | 全部状态快照，支撑 `--resume <runId>` 断点续跑 |

---

## 10. 怎么调试这条链路

**断点法**（VS Code，`.vscode/launch.json` 已配好两个入口）：
- 只调 adapter：断点打 `model-anthropic.ts` 的 `generate()`，跑 `CLI: probe-model`；
- 调全链路：断点打 `agent-runtime.ts` 的 `runNode`/`callModel`，跑 `CLI: assess`。
  注意 probe-model **不经过内核**（直接 port.generate），内核断点要选 assess 配置。

**trace 法**（本文方案）：`AGENT_TRACE=1` 跑一次，所有日志在文件里，适合看全局时序。

**事件法**（不开 trace）：直接看 `obs/logs.jsonl`，内核事件全量都在。

**半路接管**：run 挂了可用 `--resume <runId>` 从 SQLite 快照恢复续跑
（终态节点直接跳过，从头执行的只有未完成部分）。

---

## 11. 本次 trace 暴露的改进点清单

| # | 发现 | 影响 | 建议修复 |
|---|---|---|---|
| 1 | agent 节点未设 max_tokens，思考型模型 3/3 首试即撞 4096 上限 | 每节点多烧一次全额调用（本次多花 ~190s + ~11k tokens） | AgentNode 增加 maxTokens 配置或 adapter 提高缺省 |
| 2 | 内核 catch 丢弃 ModelPortError 的 validationErrors 明细与原始回复 | 修复轮回喂退化为「原样重试」（§7.2） | catch 里取 `err.details` 填充 CallFailure.raw/validationErrors |
| 3 | 修复轮 assistant 消息为空字符串 | 白占一条消息位置，无信息量 | 与 #2 同源，修复 #2 后自然带上原始回复 |
| 4 | 网关实际模型与请求模型不一致只记在响应里 | 成本/审计口径易误读 | 报告里并列展示 requested vs served modelId（目前只有 served） |

> 其中 #1+#2 一起修收益最大：预算给足后首试就不会截断；即使仍失败，
> 修复轮带着具体校验错误回喂，命中率高得多。

**修复记录（2026-12-23）**：#1/#2/#3 已修复并经两轮真实链路验证——

- **#1 预算**：adapter 缺省 `maxTokens` 4096 → 8192（`resolveAnthropicOptions`；
  max_tokens 是上限不是目标值，抬高不增加成本）。
- **#2/#3 回喂**：内核 `callModel` 的 catch 现在从 `ModelPortError.detail` 取回
  `raw` + `validationErrors` 填入 `CallFailure`（契约注释本来就约定该字段
  "供修复轮回喂"，此前 catch 遗漏）。实测：修复轮 assistant 消息不再为空
  （携带 500 字符原始回复），修复指令同时含错误说明与原始回复块。
- **连带发现**：8192 预算下 agent 节点的 120s 超时成了新短板（v2 实测 compose
  超时→按 §8.3 降级，run 仍 completed），已放宽 workflow 三个 agent 节点
  `timeoutMs` 120s → 180s（[packages/capability-mesh/src/index.ts](packages/capability-mesh/src/index.ts)）。
- **回归防护**：新增 e2e 用例「adapter 抛 invalid_output 带 detail → 修复轮回喂
  原始回复与逐项校验错误」（workflow-e2e.test.ts），313/313 通过。
- **v3 终验**（`trace-assess-v3.log`）：4 次调用，interpret/propose 首试即过；
  compose 首试出现"思考失控"（thinking 独占 8192 全部预算、未调工具）→ 修复轮
  携带完整回喂 → 二试 42.8s 成功。run completed，overallRisk low。
  当天网关延迟为前日的 2~3 倍（同节点 94s vs 42s），剩余波动属网关侧，系统
  已由降级矩阵 + 修复轮兜住。#4 未动（报告展示问题，留待组合根自行决定）。
- **根治牌落地——模型分级路由（2026-12-23）**：网关探测结论——`thinking` 预算参数
  被网关**接受但不执行**（budget=256 低于官方最小值也不报错；A/B 实测 budget=1024
  组思考反而更长），治本之策只剩路由。网关目录 11 个模型中 glm-5.2/5.1/5/4.7 为
  **完全非思考**（think=0）。据此实现分级装配：`anthropic-deep`（思考档，缺省
  ANTHROPIC_MODEL）→ interpret/propose；`anthropic-quick`（非思考档，缺省 glm-5.2，
  可 `--model-quick` 覆写）→ compose。内核零改动，改动全部在组合根/工单层
  （main.ts 分级装配 + policy 放行两档 + mesh-assembly 新增 `applyModelTiers`）。
  **v4 终验**（`trace-assess-v4.log`）：3 次调用全部首试通过，compose 走 glm-5.2
  `blocks=[tool_use]`——无 thinking 块，失控物理上不可能，13.6s 完成（v3 同节点
  失控+修复共 211s）。
- **P1/P2 落地（2026-12-24）**：
  - **模型审计口径**：RunOutcome 新增 `usedModels`（实际服务模型）；last-report.json
    新增 `modelTiers`（requested）与 `servedModels`，两者不一致时 stderr 告警。
  - **流式**：契约 `ModelStreamEvent` 增加 `thinking_delta`；adapter 实现 Messages API
    SSE（`stream:true`，解析 message_start/content_block_*/message_delta/error，与
    generate 共用 `toModelResponse` 解析与预校验）；内核在「port 支持 stream 且组合根
    配置了 `onModelStreamDelta`」时走流式（增量仅实时回显，结果仍以 done 为准，
    不落 State）；CLI 在 `AGENT_TRACE=1` 时以 `[trace][stream:<节点>]` 前缀实时打印。
  - **metrics 聚合**：`npm run metrics`——按节点聚合 n/p50/p95/p99/max + 预算/超时
    建议（p99×1.5，按分布尾部设限的业界口径）。实测（v1~v4 数据）：propose tokens
    p99≈10.2k、interpret p99≈6.9k——8192 预算下 propose 仍有触顶空间。
  - 清理：agent-runtime 死代码 `truncate` 移除；修复轮 raw 不再重复内嵌于指令
    （由 assistant 消息唯一承载）。315/315 测试通过。
  - **v6 流式终验**（`trace-assess-v6.log`）：interpret/propose 实时回显 thinking 增量
    （各 1700+ 条 deltas），compose（glm-5.2）零增量（无思考块）；3 次调用全部首试
    通过，审计告警精确命中（requested=[sonnet, glm-5.2] vs served=[glm-5.3-flash]）。
  - **两个诚实注记**：① 装饰器曾吞掉可选方法 `stream` 导致内核流式失效（v5）——
    **包装模式必须透传全部能力**，这是装饰器模式的经典坑；② 本网关 SSE 的
    `message_start` 不带 usage，流式调用的 inputTokens 记 0（计费略低估），
    且 glm-5.2 在重 prompt 下偶发思考块（自适应思考）——quick 档并非绝对无思考，
    护栏仍然必要。

---

## 附：本文数据口径说明

- 所有「行号」均指 `.agent-platform/trace-assess.log`（1731 行版本）；
- 耗时均为事件 payload 里的 durationMs 或 trace 行的实测值；
- token 数为网关返回的 usage（in=inputTokens, out=outputTokens）；
- 运行日期 2026-12-22，runId `run-mesh-assessment-mxyj7k1a-1-9mnh9i`；
- 埋点代码位置：`main.ts`（tracingModelPort + traceCli + mirrorConsole）、
  `model-anthropic.ts` / `agent-runtime.ts`（文件内 trace 函数），
  全部由 `AGENT_TRACE` 门控，删除不影响任何业务行为。
