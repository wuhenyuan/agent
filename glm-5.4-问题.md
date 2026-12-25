# agentDemo 全量评审问题汇总（glm-5.4）

| 项 | 内容 |
|---|---|
| 评审日期 | 2026-12-23（汇总写入 2026-12-24） |
| 评审范围 | `docs/architecture-spec.md`、`LLM调用链路全解析.md`、`packages/*` 全部源码（约 1.1 万行非测试 TS + Python 执行器）及测试、评审当日未提交的 diff |
| 代码基线 | 评审时为提交 `63f2956` 加当日未提交改动，这些改动已随 `90180b6` 入库。写入本文时对照 `90180b6` 逐条复核，**行号以 `90180b6` 为准** |
| 评审方法 | 通读规范、契约层、内核、组合根，以及适配器与 mesh 领域的关键路径；另派 3 个独立子评审分别覆盖适配器、mesh 领域和内核二审；全部结论由本人对照代码复核，关键判断用仓库外的脚本在真实内核/适配器上实测 |
| 基线结果 | 评审时：类型检查通过；测试 313 条过 312，1 条偶发失败。`90180b6` 复核：类型检查通过；测试 315 条全部通过（分三组运行）；偶发失败的那条在低负载下通过，根因未修 |

**状态标注**：
【已复现】用仓库外脚本在真实代码上跑出了所述现象；【读码确认】逐行核对过代码路径，没有单独跑；【待确认】有嫌疑，既未复现也未完整追踪；【增量】`90180b6` 新增代码里发现的。

**总体结论**：方案方向正确，分层纪律是真的落实了，内核里没有任何领域词汇。但实现覆盖的范围明显小于规范声称的范围，并且有三类问题需要先处理：会给出错误结论的（P0-1 到 P0-4）、会丢工作或泄漏资源的（P1-2、P1-4、P1-5、P1-8）、让核心检测对真实规模模型失效的（P0-4、P1-11）。测试数量可观，但对 PlanGate 的恢复路径、真实进程被杀、策略在多个评估点上的交互几乎没有覆盖，所以这些问题在现有测试下全部不可见。

---

## 一、问题总览

| 编号 | 级别 | 位置 | 一句话结论 | 状态 |
|---|---|---|---|---|
| P0-1 | P0 | risk-rules.ts、agent-runtime.ts、cli/policy.ts | LLM 可通过计划步骤把自编的风险等级写成不可变事实 | 读码确认 |
| P0-2 | P0 | workflow-runtime.ts | 恢复后补充步骤按位置被静默跳过 | 已复现 |
| P0-3 | P0 | risk-rules.ts、cli/mesh-assembly.ts | 补充检测结果不回灌风险规则与确定性报告 | 读码确认 |
| P0-4 | P0 | intersect.ts、risk-rules.ts | 风险引擎把"没测出来"算成低风险；自相交对真实模型必然 unknown | 已复现 |
| P0-5 | P0 | execution.ts、workflow-runtime.ts | signal 已中止后取消丢失 | 已复现 |
| P0-6 | P0 | workflow-runtime.ts | 计划校验与派发用的不是同一套策略主体 | 已复现 |
| P0-7 | P0 | cli/policy.ts、platform/policy.ts | G3 被 G1 的无条件放行规则旁路 | 读码确认 |
| P0-8 | P0 | fs-local.ts | TS 侧文件围栏不解析 junction 和符号链接 | 已复现 |
| P1-1 | P1 | workflow-runtime.ts | PlanGate 只能跑一轮，回环空转到步数上限 | 已复现 |
| P1-2 | P1 | workflow-runtime.ts、ports.ts、state.ts | 恢复只还原快照：预算重置、去重未等待、决策不回读 | 已复现 |
| P1-3 | P1 | workflow-runtime.ts | parallel 节点没有终态守卫，恢复即失败 | 已复现 |
| P1-4 | P1 | execution.ts | 临时目录只增不减，孤儿进程无人回收 | 读码确认 |
| P1-5 | P1 | agent-runtime.ts、model-anthropic.ts | 预算是事后统计，不是事前约束 | 已复现 |
| P1-6 | P1 | model-anthropic.ts | 失败分类不准，`max_tokens` 截断不参与判定 | 已复现 |
| P1-7 | P1 | worker-entry.ts | 输出不可序列化时静默挂死到超时 | 已复现 |
| P1-8 | P1 | storage-sqlite.ts | 批量追加不是原子的，facts 无唯一约束 | 已复现 |
| P1-9 | P1 | capabilities.py、thinwall.ts | 薄壁检测零采样时输出 null | 已复现 |
| P1-10 | P1 | boolean-diff.ts | 资源类异常被记成确定的失败事实 | 读码确认 |
| P1-11 | P1 | intersect.ts | 共面判定容差过紧 | 已复现 |
| P1-12 | P1 | agent-runtime.ts、workflow-runtime.ts | 取消不中断进程内能力；降级标记失真 | 已复现 |
| P2-1 … P2-14 | P2 | 多处 | 设计缺口与规范漂移，见第四节 | 多为读码确认 |
| P3-* | 低 | 多处 | 瑕疵清单，见第五节 | 见各条 |

---

## 二、P0 详述

### P0-1 LLM 可通过计划步骤写入伪造事实（读码确认）

**现象**

- `mesh.risk.assess` 的输入契约接受调用方提供的 `facts`，还接受整体替换规则表的 `rules`（[risk-rules.ts:235-249](packages/capability-mesh/src/capabilities/risk-rules.ts#L235-L249)、[risk-rules.ts:290](packages/capability-mesh/src/capabilities/risk-rules.ts#L290)），执行后把自己算出的 `risk_level`、`risk_reasons` 作为事实产出（[risk-rules.ts:314-336](packages/capability-mesh/src/capabilities/risk-rules.ts#L314-L336)）。`report.generate` 同样产出事实（[report.ts:238-253](packages/capability-mesh/src/capabilities/report.ts#L238-L253)）。
- 给 LLM 的能力目录是注册表的全量（[agent-runtime.ts:381](packages/platform/src/agent-runtime.ts#L381)），这两个能力都在其中。
- 基线策略对计划步骤是"预算内全部放行"（[cli/policy.ts:20](packages/cli/src/policy.ts#L20)），校验链四步里没有"哪些能力可被计划调用"这一环（[workflow-runtime.ts:1259-1376](packages/platform/src/workflow-runtime.ts#L1259-L1376)）。

**影响**

模型提议一步"用更新后的事实重新评估风险"，它自己编的 `facts` 就能通过全链校验并执行，产出的 `risk_level` 以不可变事实的身份进入事实表。gate 位于 risk 节点之前，所以伪造事实先于真实结果落库，并且会进入后续 compose 节点的 prompt。这打破了规范 §6.6 的"LLM 对 facts 没有写通道"。能写入的只有风险等级和报告两类事实，但它们是结论层。触发不需要恶意：目录里列着，模型顺手就会提。

**建议**

- 描述符增加"可被计划调用"标记，默认关闭，校验链在存在性检查一步拒绝未开放的能力。风险引擎与报告生成默认不开放。
- `mesh.risk.assess` 的 `rules` 覆盖入口不应暴露给 LLM。

---

### P0-2 恢复后补充步骤被静默跳过（已复现）

**现象**

补充步骤的节点名按位置生成 `<gate>.supplement.<i>`，执行前遇到终态节点直接跳过（[workflow-runtime.ts:1228-1230](packages/platform/src/workflow-runtime.ts#L1228-L1230)）。被接受的计划没有持久化：恢复时 gate 重新询问模型，新计划第 i 步只要落在旧计划第 i 步的位置上，就被当作已完成。

**复现**（真实内核 + 内存存储，仓库外脚本）

1. 首次运行完整跑完，模型提出的计划是 `[t.a{x:1}, t.slow{x:1}]`。
2. 把快照和事件改写成"进程在步骤 1 执行中被杀"的样子：gate 为 running，步骤 0 为 succeeded，步骤 1 不存在。
3. `kernel.resume`，这次模型提出计划 B `[t.b{x:5}, t.b{x:6}]`。

```
model call #2 -> plan steps=[t.b, t.b]
exec t.b {"x":6}                                ← 只有步骤 1 执行了
decisions: plan.accepted["t.b","t.b"]
plan B step 0 (t.b {"x":5}) executed: false
```

**影响**

计划被记为已接受、轮数已记账，但其中一个检测从未执行，报告里也没有任何缺失标记。trace 文档 5.5 节的真实运行里就有补充步骤，进程被杀后 `--resume` 就会走到这条路径。

**建议**

把已接受的计划持久化到 gate 的节点状态或决策表，恢复时重放未完成的步骤，而不是重新提议。步骤标识用轮次加下标，或直接用去重键。

---

### P0-3 补充检测结果不回灌风险规则与确定性报告（读码确认）

**现象**

- 风险规则取事实时只认同 key 的第一条（[risk-rules.ts:280-282](packages/capability-mesh/src/capabilities/risk-rules.ts#L280-L282)）。risk 节点的入参是全部事实按追加顺序的投影（[mesh-assembly.ts:87-93](packages/cli/src/mesh-assembly.ts#L87-L93)），主流程的检测事实排在前面。
- 能力目录里的检测能力主流程已经全部跑过，所以补充检测只能是"同一能力换参数再跑一次"，产出的是同一个 key。trace 实录里就有两份 `thin_wall`（主流程 stride=7，补充 stride=1）。
- 确定性报告的检测清单来自写死的节点表（[mesh-assembly.ts:15-22](packages/cli/src/mesh-assembly.ts#L15-L22)、[mesh-assembly.ts:99-115](packages/cli/src/mesh-assembly.ts#L99-L115)），`gate.supplement.*` 合成节点不在其中。

**影响**

如果主流程采样没扫到薄壁而补充检测扫到了，风险等级不会变化；报告的确定性层也看不到这次补充检测。计划门的产出只进了 LLM 的 prompt，没有进入规则引擎和确定性报告，与规范 §8.3 和 §12.2 的要求冲突。

**建议**

明确同一 `(subject, key)` 多条事实的合并规则（取更严、取最新，或把参数不同的结果都纳入）。报告的检测清单改为从节点台账动态生成。

---

### P0-4 风险引擎把"没测出来"算成低风险；自相交检测对真实模型必然 unknown（已复现）

三个问题叠加：

1. 自相交检测是暴力双循环，没有空间加速；每一对不相邻的三角形（包括被包围盒预筛淘汰的）都计入配对预算（[intersect.ts:97-118](packages/capability-mesh/src/geometry/intersect.ts#L97-L118)），默认上限 200 万对（[self-intersection.ts:26](packages/capability-mesh/src/capabilities/self-intersection.ts#L26)）。约 2000 个三角形以上的模型必然 `unknown`。规范 §12.1 背景里的 140 万到 220 万面模型永远得不到精确结果。
2. 风险规则只给自相交的 unknown 加 1 分；Manifold 导入和布尔差为 unknown 或缺失时计 0 分；零事实也是 low（[risk-rules.ts:101-139](packages/capability-mesh/src/capabilities/risk-rules.ts#L101-L139)）。风险等级类型里没有 unknown。
3. "已确认多处相交但因预算耗尽而 unknown"与"unknown 且零发现"同为 medium，因为 3 分的规则要求状态为精确。

子评审实测：2001 个三角形的 STL 在 70ms 后即 `unknown/budget_exceeded`；Manifold 不可用加干净拓扑得 low；预算耗尽前确认 50 处相交得 medium。

**影响**

对真实规模的模型，"是否适合迁移到 Manifold"这个问题在关键检测没有结论时会被答成 low 或 medium。

**建议**

加均匀网格或 BVH 预筛，预算只计候选对；为每个关键事实补 unknown 规则；unknown 且已有确认发现时应给高分；风险等级需要能表达"未知"。

---

### P0-5 取消会丢失（已复现）

**现象**

signal 在监听器挂上之前就已中止时，abort 事件不会重放。执行管理器的进程内路径和远端路径都是先挂监听再继续（[execution.ts:229-233](packages/platform/src/execution.ts#L229-L233)、[execution.ts:438-441](packages/platform/src/execution.ts#L438-L441)），远端路径在挂监听之前还要经过创建临时目录和启动子进程两次等待。工作流里重试退避之后重新挂监听处同理（[workflow-runtime.ts:704-709](packages/platform/src/workflow-runtime.ts#L704-L709)、[workflow-runtime.ts:958-960](packages/platform/src/workflow-runtime.ts#L958-L960)）。

**复现**（真实 `KernelExecutionManager` + 假传输）

```
[remote]    A: signal 在 start() 之前已中止       60ms 后仍在执行，帧序列为 hello、invoke；196ms 后落 unknown(timeout)
[remote]    B: start() 之后、launch 完成之前中止   同上
[inprocess] C: signal 在 start() 之前已中止       completed/succeeded，执行器看到的 signal.aborted 是 false
```

**关联的失败测试**

[execution-protocol.test.ts:292-307](packages/platform/src/execution-protocol.test.ts#L292-L307) 用固定 10ms 的 sleep 代替"等到 invoke 发出"这个条件。负载下 10ms 不够时，`launched[0]` 还是空，`kernel.cancel("")` 静默无效；或者取消落进上面的窗口。评审当日的全量运行里这条用例因此超时。

**影响**

`kernel.cancel` 之后仍可能多执行一次完整的能力调用，最坏情况跑到超时。当前 CLI 没有接取消入口，所以主要影响 API 调用方和测试的稳定性。

**建议**

挂监听之前先检查 `signal.aborted`，或改用 `AbortSignal.any`；退避等待做成可中止；测试改成等条件而不是固定 sleep。

---

### P0-6 计划校验与真正派发用的不是同一套策略检查（已复现）

校验链第 3 步按 `{ planAction: capabilityId }` 评估（[workflow-runtime.ts:1311-1314](packages/platform/src/workflow-runtime.ts#L1311-L1314)），步骤执行时 G1 按 `{ capability: capabilityId }` 评估（[workflow-runtime.ts:606-608](packages/platform/src/workflow-runtime.ts#L606-L608)）。策略引擎只按主体形态匹配规则，两种主体命中的规则可以完全不同。

子评审实测（`failFast: true`）：一个被能力规则拒绝、被计划规则放行的步骤通过了计划门，记为 `plan.validated` 和 `plan.accepted`；前面的步骤执行完、轮数记完账之后才在派发处被拒，run 失败。这与规范 §6.5 的"任一环节失败 run 不中断"相悖。当前基线策略里没有这种能力，所以是潜伏的。

**建议**：校验链第 3 步对每个步骤同时按派发主体做一次干跑。

---

### P0-7 G3 被 G1 的无条件放行规则旁路（读码确认）

策略规则不带评估点（[policy.ts:103-120](packages/platform/src/policy.ts#L103-L120)），G3 请求的主体也是 `{ capability: 调用方 id }`（[workflow-runtime.ts:1639-1643](packages/platform/src/workflow-runtime.ts#L1639-L1643)）。基线策略第 0 条 `mesh.*` 放行规则没有条件（[cli/policy.ts:16](packages/cli/src/policy.ts#L16)），对所有 `mesh.*` 能力的 `fs.open` 都首条命中、直接放行；`fs.scan_models` 同理命中第 1 条。因此末尾专门写的 `fsScope: <modelsDir>/**` 只读规则（[cli/policy.ts:26-30](packages/cli/src/policy.ts#L26-L30)）对真正使用文件系统的能力完全不起作用。

**影响**

规范 §6.8 把 G3 列为"不可绕过的强制评估点"，实际约束目录范围的只有适配器里 `LocalScopedFileSystem` 的根目录钉死，而那个检查只做词法解析（见 P0-8）。组合根一旦把 `capabilityFsRoots` 配得更宽，策略层不会有任何拦截。

**建议**：策略规则增加评估点维度，或 `fs.open` 只匹配带 `fsScope` 条件的规则；加载策略时校验规则冲突。

---

### P0-8 TS 侧文件围栏不解析 junction 和符号链接（已复现）

`resolveWithin` 只做 `path.resolve` 加 `relative` 的词法判断（[fs-local.ts:49-57](packages/adapters-node/src/fs-local.ts#L49-L57)），不解析链接。worker 里构造的围栏用的是同一个实现（[worker-entry.ts:124-127](packages/adapters-node/src/worker-entry.ts#L124-L127)）。

**复现**（真实 `LocalFilesystemPort`，仓库外临时目录）

```
denied   sibling-prefix dir  (models-sibling/secret.obj)
denied   dot-dot traversal   (models/../outside/secret.obj)
denied   absolute outside    (outside/secret.obj)
ALLOWED  junction escape     (models/link/secret.obj)      ← 根目录内一个指向外部的目录联接
readDir through junction listed: ["secret.obj"]
```

**影响**

`..`、兄弟目录前缀、根外绝对路径都被正确拒绝，但 Windows 上创建目录联接不需要管理员权限，模型目录里带一个联接就能读到范围外的文件。Python 侧围栏用了 `os.path.realpath`（[executor.py:66-73](packages/capability-mesh/python/executor.py#L66-L73)），没有这个问题：同一个概念两套实现，强度不同。

**建议**：对根目录和目标路径都做 `realpath` 后再判断包含关系；两侧围栏共用一套一致性测试。

---

## 三、P1 详述

### P1-1 PlanGate 实际只能跑一轮，回环会空转（已复现）

gate 无论走哪个出口都落 `succeeded`（默认分支在 [workflow-runtime.ts:1091-1105](packages/platform/src/workflow-runtime.ts#L1091-L1105)，接受计划在 [workflow-runtime.ts:1240-1248](packages/platform/src/workflow-runtime.ts#L1240-L1248)），再次到达时直接按旧方向跳转（[workflow-runtime.ts:428-429](packages/platform/src/workflow-runtime.ts#L428-L429)）。子评审另外指出：走了默认分支的 gate 重入时也会被导向 `afterSupplement`，mesh 工作流里两个目标恰好相同，所以被掩盖。

**复现**：构造一个"gate 之后用 decision 回到 gate"的工作流，`maxSupplementRounds=3`。

```
model call #1 -> plan steps=[t.b]        ← 模型只被问了 1 次
-> status=failed after 16ms
branch.taken decisions written: 3333
```

循环拿不到第二轮，空转到 10,000 步上限后 run 失败，其间写入 3333 条重复的 `branch.taken` 决策。

**影响**：规范 D10 和 §6.5 描述的"多轮补充、轮数累计"不可达；`maxSupplementRounds` 大于 1 和 `supplement_rounds` 预算实际上是死配置。

**建议**：要么把 gate 的节点生命周期与本次访问的决策分开建模并支持重入，要么在规范里如实降级为"V1 单轮补充"并删掉多余配置。

---

### P1-2 恢复只还原快照（已复现）

| 缺口 | 位置 | 证据 |
|---|---|---|
| 预算从满额重新开始 | [workflow-runtime.ts:195](packages/platform/src/workflow-runtime.ts#L195) | 实测 `maxModelTokens: 4` 的 run 跨恢复总共花了 8 个 token |
| 去重表是异步重建且没有等待 | [workflow-runtime.ts:233](packages/platform/src/workflow-runtime.ts#L233)、[workflow-runtime.ts:255-274](packages/platform/src/workflow-runtime.ts#L255-L274) | 子评审实测：存储的 `listEvents` 延迟 40ms 时，恢复后的 gate 接受并重复执行了已成功的步骤 |
| 决策不回读 | [ports.ts:48-60](packages/contracts/src/ports.ts#L48-L60)、[state.ts:140-148](packages/platform/src/state.ts#L140-L148) | 契约没有 `listDecisions`；实测恢复后的 `outcome.decisions` 不含之前的 `plan.accepted` |
| 被优雅取消的节点永久 unknown | [acceptance.test.ts:496-497](packages/cli/src/acceptance.test.ts#L496-L497) | 节点落 `unknown(cancelled)` 终态，恢复时跳过；A5 测试把这个行为断言成了预期 |
| 恢复终态 run 重复发事件 | [workflow-runtime.ts:286-294](packages/platform/src/workflow-runtime.ts#L286-L294) | 子评审实测：failed 的 run 恢复后发出 `run.completed` 而状态仍是 failed |

**影响**：文档里"run 挂了可 `--resume`"目前只对固定链路成立；预算上限可以被恢复操作绕过。

**建议**：预算余量写进快照或从事件重建；等待去重表重建完成；契约补 `listDecisions`；恢复时把 `unknown(cancelled)` 的节点重置为 pending；终态 run 不再发终态事件。

---

### P1-3 parallel 节点没有终态守卫（已复现）

`stepNode` 对 capability、agent、planGate 都有终态判断，对 parallel 没有（[workflow-runtime.ts:432-433](packages/platform/src/workflow-runtime.ts#L432-L433)）。`runParallelNode` 直接做 `succeeded` 到 `running` 的非法迁移（[workflow-runtime.ts:1396](packages/platform/src/workflow-runtime.ts#L1396)），抛出的状态迁移错误被 walk 当成内核内部错误，run 以 `KERNEL_INTERNAL` 失败。子评审实测：含 parallel 节点的工作流在该节点成功后恢复即失败。mesh 工作流没有用 parallel，所以测试没覆盖。

**建议**：parallel 分支加终态守卫。

---

### P1-4 临时目录只增不减，孤儿进程无人回收

`reconcile()` 全仓没有调用方。每次远端执行在系统临时目录下建一个目录（[execution.ts:578-587](packages/platform/src/execution.ts#L578-L587)），终态只杀进程不删目录（[execution.ts:568-576](packages/platform/src/execution.ts#L568-L576)）。这台机器的 `%TEMP%\agent-platform` 下已有 446 个残留目录。进程被杀后的 python 和 worker 孤儿子进程没有任何回收机制；`reconcile` 即使被调用也只认识当前进程创建的目录（[execution.ts:154-161](packages/platform/src/execution.ts#L154-L161)）。规范 §7.2 的"结束必清理"和"孤儿回收"没有落地。

**建议**：终态时删除本次执行的临时目录；恢复时调用 `reconcile`；持久化子进程 pid，或用进程组、Job 对象管理子进程树。

---

### P1-5 预算是事后统计，不是事前约束（已复现）

- `costBudget` 从不下传给模型端口，适配器从不读取它，也从不抛 `budget`。子评审实测：`costBudget: { maxTokens: 10 }` 时请求仍带 `max_tokens: 8192` 并被接受。
- 内核只在剩余 token 不大于 0 时才停止（[agent-runtime.ts:159-167](packages/platform/src/agent-runtime.ts#L159-L167)），剩 1 个 token 也会放行一次全额调用。
- 失败和超时的调用不计费（[agent-runtime.ts:267-269](packages/platform/src/agent-runtime.ts#L267-L269)）。trace 文档里最贵的恰恰是烧满 4096 的失败首试，预算对这部分完全看不见。
- `model_calls` 维度没有上限字段，扣减永远是空操作。
- 恢复后预算重置（见 P1-2）。

**建议**：把剩余额度作为 `costBudget` 下传，由适配器限制 `max_tokens` 并把超限映射为 `budget`；所有收到响应的调用都按 `usage` 记账；调用前做额度预估。

---

### P1-6 Anthropic 适配器的失败分类不准（已复现）

位置 [model-anthropic.ts:189-251](packages/adapters-node/src/model-anthropic.ts#L189-L251)。

- 响应头到了、响应体读取阶段超时，被映射成 `invalid_output`，触发一次无意义的修复轮；网关返回 HTML 或 SSE 的 200 响应体同样算 `invalid_output`。应当分别是 `timeout` 和 `unavailable`。目前被内核的同时长兜底超时部分掩盖。
- `stop_reason: max_tokens` 不参与判定：宽松 schema 下被截断的结构化输出会被当成有效结果。`90180b6` 把默认 `maxTokens` 提到 8192 是缓解，根因还在。
- 回喂给修复轮的"原始回复"不是模型的原话：没有 JSON 时是 API 响应信封的前 500 字符（[model-anthropic.ts:234](packages/adapters-node/src/model-anthropic.ts#L234)），校验失败时是候选对象序列化后的前 800 字符（[model-anthropic.ts:246](packages/adapters-node/src/model-anthropic.ts#L246)），长计划会被截掉校验错误指向的那一端。

**建议**：响应体阶段的失败按错误名区分超时；有结构化输出契约时把 `max_tokens` 截断按无效输出处理；回喂使用模型正文且不截断。

---

### P1-7 worker 输出不可序列化时静默挂死（已复现）

`writeEnvelope` 把序列化失败也当成"管道已断"，置位之后所有帧都被吞掉（[worker-entry.ts:46-53](packages/adapters-node/src/worker-entry.ts#L46-L53)）。子评审实测：执行器返回含 BigInt 或循环引用的输出时，只发出了 hello，没有 result，也没有 stderr；宿主等到超时，记成 `unknown(timeout)`。一个永久性的执行器 bug 被伪装成"结论未知"。

**建议**：序列化放在 try 之外；失败时回 `failed`，错误码表明输出不可序列化，类别 permanent。

---

### P1-8 SQLite 批量追加不是原子的（已复现）

事实和注解的批量追加逐行自动提交，没有事务（[storage-sqlite.ts:196-215](packages/adapters-node/src/storage-sqlite.ts#L196-L215)、[storage-sqlite.ts:237-253](packages/adapters-node/src/storage-sqlite.ts#L237-L253)）。子评审实测：三行里第二行绑定失败时，第一行已落库、第三行丢失，重试会再插一遍第一行。facts 表也没有唯一约束。事实先于节点终态落库，这个窗口里进程被杀的话，恢复重跑会产生重复事实。

**建议**：每个批次包在事务里；facts 加 `(run_id, node_id, subject, key)` 唯一约束并用 upsert。

---

### P1-9 薄壁检测零采样时输出 null（已复现）

`sampled == 0` 时 `thinRatio`、`minThicknessMm`、`p50ThicknessMm` 输出 `None`（[capabilities.py:112-114](packages/capability-mesh/python/capabilities.py#L112-L114)），而输出契约把它们声明为 `number`（[thinwall.ts:40-42](packages/capability-mesh/src/capabilities/thinwall.ts#L40-L42)）。子评审实测内核报 3 项 `expected type "number", got "null"`，节点落 `failed(permanent)`。同时事实里仍标 `status: "exact"`、`thinFaces: 0`，尽管什么都没测到。

**建议**：零采样时返回 `unknown`；或契约允许 null。

---

### P1-10 布尔差测试把资源类异常记成确定的失败事实（读码确认）

`catch` 里非 ManifoldError 的异常（内存不足、WASM 中止）被标为 `resource`，但仍返回 `status: "succeeded"` 加一条 `status: "failed"` 的事实（[boolean-diff.ts:134-141](packages/capability-mesh/src/capabilities/boolean-diff.ts#L134-L141)、[boolean-diff.ts:150-204](packages/capability-mesh/src/capabilities/boolean-diff.ts#L150-L204)）。风险规则据此加 2 分。按规范 §6.1，资源类问题应当是 `unknown`。另外导入阶段的失败在导入测试和布尔测试里各计一次分。

**建议**：资源类异常返回 `unknown`；导入失败不重复计分。

---

### P1-11 共面判定容差过紧（已复现）

平面距离用的是未归一化的法向量点积，再与 `1e-9 × 坐标幅度` 比较（[intersect.ts:162-185](packages/capability-mesh/src/geometry/intersect.ts#L162-L185)）。对 100mm 量级的面，等效几何容差约 1e-11mm，低于 float32 的噪声。子评审实测：面 B 落在面 A 内部、三个顶点都在 A 平面上方 5e-6 时判为不相交；噪声方向相反时判为相交。变换或布尔运算留下的重叠共面面可能因此漏检。

**建议**：距离除以法向量长度后再比较；容差与焊点容差保持同一量级。

---

### P1-12 取消与降级的语义问题（已复现）

- `kernel.cancel` 不会中断进程内能力。工作流只把中止信号传给执行器，从不调用 `execution.cancel`（[workflow-runtime.ts:737-758](packages/platform/src/workflow-runtime.ts#L737-L758)）；不响应信号的执行器会跑完，节点照样记 `succeeded`。实测：取消后执行器仍跑完 300ms 并落 succeeded。
- 适配器抛出的非类型化异常一律归为 `unavailable`（[agent-runtime.ts:242](packages/platform/src/agent-runtime.ts#L242)），适配器自身的 bug 会伪装成"LLM 不可用"并静默降级。
- 降级标记恒为 `llm_unavailable`（[agent-runtime.ts:345](packages/platform/src/agent-runtime.ts#L345)），哪怕真实原因是预算耗尽或策略拒绝。实测：预算耗尽的节点标记是 `llm_unavailable`。

**建议**：取消时调用 `execution.cancel`；标记反映真实原因；非类型化异常单独归类，并在事件里带上原始错误名。

---

## 四、P2 中优先级（设计缺口与规范漂移）

1. **纵切面只验证了单模型**。固定流程取 `nodes.scan.output.models.0.path`（[index.ts:204](packages/capability-mesh/src/index.ts#L204)），组合根的投影也按第一个模型取 subject，而报告的 `models` 列出全部文件。内核没有动态扇出。另外扫描把 `.glb` 列为模型而解析器不支持（[fs-scan-models.ts:27-30](packages/capability-mesh/src/capabilities/fs-scan-models.ts#L27-L30)），排第一时整条检测链失败。这是相对目标最大的功能缺口。【读码确认】
2. **主流程没有 DecisionNode**。解析失败或目录为空后，后续检测和三个 LLM 节点照跑。规范 §12.2 第 5 步没有落地。【读码确认】
3. **AgentNode 没有输入定义**。compose 节点看不到确定性报告和风险等级；全部事实以 2 空格缩进塞进 prompt，没有 token 上限；prompt 里写死了适配器专属的工具名 `structured_output`（[agent-runtime.ts:381-410](packages/platform/src/agent-runtime.ts#L381-L410)），换一个模型端口实现就对不上。【读码确认】
4. **基线策略没有任何 `require_approval` 规则**，超预算的计划步骤落到 deny（[cli/policy.ts:20](packages/cli/src/policy.ts#L20)），与规范 §12.4 不符。【读码确认】
5. **副作用"默认拒绝"是约定不是机制**。`mesh.*` 的放行规则会自动放行未来注册在这个命名空间下的任何带副作用能力，内核不做"有副作用必须命中显式规则"的检查。【读码确认】
6. **G3 用未经规范化的原始路径做大小写敏感匹配**，不发任何事件，`require_approval` 等同于 deny 且抛的是普通 Error（[workflow-runtime.ts:1639-1650](packages/platform/src/workflow-runtime.ts#L1639-L1650)）。【读码确认】
7. **`void ctx.emit` 的 fire-and-forget 发事件**（[workflow-runtime.ts:730](packages/platform/src/workflow-runtime.ts#L730)、[workflow-runtime.ts:752](packages/platform/src/workflow-runtime.ts#L752)）：存储写入失败会成为未处理的 rejection，事件落盘顺序也没有保证。【读码确认】
8. **远端 `event` 信封的 payload 被丢弃**，领域事件寄生在 `capability.progress` 上；IPC 结果里的 `facts`、`error` 不做 schema 校验，格式损坏的执行器可以用内核内部错误打崩 run（[execution.ts:514-537](packages/platform/src/execution.ts#L514-L537)）。【读码确认】
9. **流式路径只在 `AGENT_TRACE` 下启用**【增量】。组合根只在 trace 打开时配置增量回调（[main.ts:312](packages/cli/src/main.ts#L312)），内核据此决定走 `stream` 还是 `generate`（[agent-runtime.ts:236](packages/platform/src/agent-runtime.ts#L236)）。调试开关让被调试的代码换了适配器路径，trace 下跑通不代表正常模式跑通。【读码确认】
10. **流式路径的中途超时和断流没有类型化**【增量】。读响应体的循环抛出的是原始异常（[model-anthropic.ts:378](packages/adapters-node/src/model-anthropic.ts#L378)），内核归为 `unavailable`；同样的故障在 `generate` 路径上是 `invalid_output`。两种分类都不对。【读码确认】
11. **G4 审批不走状态机**。模型调用前的 `require_approval` 直接问审批人，不迁移到 `waiting_approval`，不记决策（[agent-runtime.ts:197-198](packages/platform/src/agent-runtime.ts#L197-L198)），与 G1 的审批路径不一致。【读码确认】
12. **JSON Schema 校验器对不支持的关键字静默放行**（[jsonschema.ts:66](packages/contracts/src/jsonschema.ts#L66)）。`$ref`、`oneOf`、`pattern`、`minLength` 都被当作无约束，`integer` 类型则一律报错（[jsonschema.ts:93-96](packages/contracts/src/jsonschema.ts#L93-L96)）。它站在"payload 过校验才能进 State"的边界上却不是 fail-closed 的。目前仓库内的 schema 没用到这些关键字，属于潜在风险。【读码确认】
13. **配置类 HTTP 错误与临时不可用同等对待**。401、400、404 都归为 `unavailable` 并静默降级，run 照常完成（[model-anthropic.ts:178-186](packages/adapters-node/src/model-anthropic.ts#L178-L186)）。【读码确认】
14. **空计划记为 `plan.accepted` 并记一轮**（[workflow-runtime.ts:1217-1221](packages/platform/src/workflow-runtime.ts#L1217-L1221)）。【读码确认】

---

## 五、P3 低优先级 / 瑕疵清单

- 【增量】生成档默认模型 `glm-5.2` 硬编码在 CLI（[main.ts:217](packages/cli/src/main.ts#L217)），换网关后 compose 节点会用一个不存在的模型 id 并静默降级。
- spawn 失败（如 python 不在 PATH）被吞掉，宿主只看到 "exited before producing a result" 且 retryable（[transport.ts:92-96](packages/adapters-node/src/transport.ts#L92-L96)）；worker 从 PATH 启动字面量 `node` 而不是 `process.execPath`（[transport.ts:212](packages/adapters-node/src/transport.ts#L212)）。
- `onExit` 由子进程的 `exit` 事件驱动（[transport.ts:97](packages/adapters-node/src/transport.ts#L97)），该事件可能先于 stdout 排空，子进程打印结果后立即退出时结果帧可能丢失。子评审在 Windows 上 100 次试验未能复现，Linux/macOS 待确认。
- 协作取消后子进程如果自行退出而不回结果，会被归为 `failed(resource)` 而不是 cancelled（[execution.ts:549-562](packages/platform/src/execution.ts#L549-L562)）。待确认。
- 取消路径没有清理超时定时器（[execution.ts:235-253](packages/platform/src/execution.ts#L235-L253)）。
- 执行器抛错的分类在两种通道下不一致：worker 记 `EXECUTOR_CRASHED`（resource，可重试，[worker-entry.ts:153-165](packages/adapters-node/src/worker-entry.ts#L153-L165)），进程内记 `EXECUTOR_THROWN`（permanent，[execution.ts:296-309](packages/platform/src/execution.ts#L296-L309)）。
- 协议版本比较口径不一致：宿主要求完全相等（[execution.ts:468](packages/platform/src/execution.ts#L468)），worker 和 python 只比主版本。
- Python 执行器同步读 stdin，协作式取消到不了正在执行的能力，宽限期纯属等待；`--meshfix-src` 会被已存在的同名环境变量覆盖（[executor.py:168](packages/capability-mesh/python/executor.py#L168)、[executor.py:172](packages/capability-mesh/python/executor.py#L172)）。能力里的 `print()` 会落到协议通道上，待确认。
- trace 代码：`mirrorConsole` 把 info 日志和指标写到 stdout，与"只写 stderr"的注释不符（[sink-jsonl.ts:56](packages/adapters-node/src/sink-jsonl.ts#L56)、[main.ts:292](packages/cli/src/main.ts#L292)）；trace 助手在三个文件里各有一份；请求体在关闭 trace 时也会被序列化一次（[model-anthropic.ts:155](packages/adapters-node/src/model-anthropic.ts#L155)）。
- 观测落盘用 `appendFileSync`，异常直接抛进内核调用点（[sink-jsonl.ts:78](packages/adapters-node/src/sink-jsonl.ts#L78)），观测磁盘出问题可以让 run 失败。
- `toJsonText` 把 NaN、Infinity 静默变成 null（[json.ts:7-9](packages/adapters-node/src/json.ts#L7-L9)）。
- 修复轮的 assistant 消息可能是空串（[agent-runtime.ts:113](packages/platform/src/agent-runtime.ts#L113)），`mapMessage` 没有兜底（[model-anthropic.ts:471](packages/adapters-node/src/model-anthropic.ts#L471)）。当前 Anthropic 路径下回喂内容非空，换模型端口实现时才会触发。
- CLI：`--resume` 用当前的 `--dir` 重建策略和根目录（[main.ts:283](packages/cli/src/main.ts#L283)、[main.ts:305](packages/cli/src/main.ts#L305)），而不是原始 run 的输入；没有 SIGINT 处理，Ctrl+C 会留下 running 状态的 run 和孤儿子进程；`parseArgs` 不校验选项缺失值；`storage.close()` 不在 `finally` 里；README 示例的 `--workflow` 参数不存在（[README.md:30](README.md#L30)）。
- 几何细节：量化焊点漏合并落在相邻格子的近邻点（[mesh.ts:85-90](packages/capability-mesh/src/geometry/mesh.ts#L85-L90)）；ASCII STL 遇到第一个 `endsolid` 就停（[stl.ts:103-105](packages/capability-mesh/src/geometry/stl.ts#L103-L105)）；共享顶点的折叠面不计入自相交（[intersect.ts:110](packages/capability-mesh/src/geometry/intersect.ts#L110)）；无向边键让重复面和绕向不一致看不出来（[topology.ts:93-96](packages/capability-mesh/src/geometry/topology.ts#L93-L96)）。
- `manifold-loader` 的装载失败被永久缓存，与注释相反（[manifold-loader.ts:52-63](packages/capability-mesh/src/capabilities/manifold-loader.ts#L52-L63)）；V1 每次执行独占进程，目前没有实际影响。
- `toWasmMesh` 创建的 Mesh 没有被 `delete`（[boolean-diff.ts:102](packages/capability-mesh/src/capabilities/boolean-diff.ts#L102)）。
- 风险引擎和报告生成的描述符 `sideEffects` 用 `[]` 而不是 `["none"]`（[risk-rules.ts:182](packages/capability-mesh/src/capabilities/risk-rules.ts#L182)、[report.ts:164](packages/capability-mesh/src/capabilities/report.ts#L164)）。
- 校验器的 `required` 和属性遍历用 `in` 运算符，原型链上的键会被当成存在（[jsonschema.ts:149](packages/contracts/src/jsonschema.ts#L149)）。
- `deriveToolName` 的注释和实现不一致（[capability.ts:100-103](packages/contracts/src/capability.ts#L100-L103)）。
- 仓库卫生：`__pycache__/*.pyc` 入库；Node 版本口径 D11 写 22、§11 写 24；[index.ts:313](packages/capability-mesh/src/index.ts#L313) 的注释写"放宽到 120s"而值是 180 秒；Native CLI 绑定的 `io.{input, reportFlag}` 被传输层忽略（[transport.ts:195-203](packages/adapters-node/src/transport.ts#L195-L203)）。

---

## 六、规范与实现差距

规范写"改架构先改规范"，多处标注"已冻结"。下面这些条目在代码里没实现或被简化，偏差目前只散落在代码注释里。建议在规范里加一节"实现状态矩阵"，逐条标注已实现、简化、未实现及原因。

| 规范条目 | 实际状态 | 说明 |
|---|---|---|
| §6.3 / §9 Tool 调用路径 | 未实现 | `toolDefinitions`、`toolCalls` 内核从不处理；`tool.call` 评估点从未被评估 |
| D10 / §8.3 / §12.2 第 1 步 初始规划 | 未实现 | `agentKind: "plan"` 的输出被直接丢弃 |
| D10 多轮补充 | 不可达 | 见 P1-1 |
| §12.2 第 5 步 DecisionNode 分支 | 主流程没有 | 见 P2-2 |
| §8.3 / §12.2 第 8、9 步 补充检测进入结论 | 部分实现 | 结果不回灌风险规则与报告，见 P0-3 |
| §6.6 事件重放恢复 | 只有快照 | 事件只用于 eventId 续号和去重表 |
| §6.6 决策完整存在 | 恢复后不完整 | 没有 `listDecisions`，见 P1-2 |
| §6.7 / §6.9 因果链 | 未实现 | `causedBy` 从不填充；`execution.*` 事件从未发出 |
| §6.8 G3 每次访问过策略 | 被旁路 | 见 P0-7 |
| §6.8 副作用默认拒绝 | 只靠策略配置 | 内核不做机械保证 |
| §6.8 / §12.4 超预算 require_approval | 落到 deny | 基线策略没有 require_approval 规则 |
| §7 / §7.1 围栏"路径规范化防逃逸" | TS 侧只做词法解析 | 见 P0-8 |
| §7.2 孤儿回收、结束必清理 | 未接线 | 见 P1-4 |
| §6.4 `costBudget` 与预算超限错误 | 未实现 | 从不下传，`budget` 从不抛出 |
| §6.4 超时"按 AgentNode 策略重试" | 未实现 | 一次超时直接降级，AgentNode 没有重试策略字段 |
| §6.1 resource 类降参重试；`retryable` | 未实现 / 被忽略 | 重试只看类别是否 transient |
| D14 ArtifactRef 大产物传递 | 只有契约 | 没有真实能力使用 `ctx.storage` |
| §8.3 `fallback_workflow` | 未实现 | 内核按 skip 处理，入口也没有实现 |
| §7 Native CLI 绑定的 `io.{input, reportFlag}` | 被忽略 | 传输层另起了一套占位符 |
| §12.1 自相交检测 | 对真实规模不可用 | 见 P0-4 |

---

## 七、验收标准实际覆盖

| # | 状态 | 说明 |
|---|---|---|
| A1 | 充分 | 报告字段、版本、modelId 都有断言 |
| A2 | 充分 | 降级矩阵各分支有 e2e 覆盖 |
| A3 | 弱 | "违反 Policy"只用计划规则的 deny 测过；能力规则那条路径（P0-6）没测 |
| A4 | 弱 | 运行内去重有测；"预算耗尽后停止补充"没有测试；恢复后的去重没测 |
| A5 | 弱 | 是同进程内的优雅取消，不是进程被杀；不含 gate、parallel、去重；断言把"被取消节点不重跑"固化成预期 |
| A6 | 基本充分 | toy 能力直通，没有与 gate、策略、agent 节点交互 |

---

## 八、评审中确认可靠的部分

- 契约包零运行时依赖；内核、适配器、领域包都只依赖契约；内核源码里没有 mesh 词汇。
- unknown 是一等结果：超时和取消落 unknown，已产出的事实保留，decision 可以按 unknown 路由。
- 校验链顺序固定，deprecated 能力被拒；G1 在每次直接派发前评估，G2 在计划步骤上评估，G4 在每次模型调用（含修复轮）前评估。
- D17 的机械规则（非 cheap 不允许进程内绑定）在执行管理器里强制。
- 握手、协议版本不符、非正常退出的错误分类正确；超时后迟到的结果被丢弃。
- 结构化输出在内核边界再校验一次；修复轮回喂原始回复和逐项校验错误。评审当日的未提交改动是真修复，有回归测试。
- 降级矩阵按声明生效；模型 token 耗尽后停止调用。
- `stableStringify` 的键排序稳定；去重键在两处调用点一致。
- 适配器：分帧（半行缓冲、尾行补发）、带外 cancel、stdin EPIPE 处理正确；Windows 路径技巧（`.. `、`...`、尾点、ADS、大小写）都被围栏拒绝或 ENOENT，只有重解析点能逃逸；SQLite 全部参数化，按插入序回放。
- 领域：OBJ 和 STL 解析对常见变体（负索引、n 边形、BOM、CRLF、二进制优先嗅探）正确；Python 围栏对 `..` 和根外路径 fail-closed；依赖缺失、加载失败、检测崩溃都落 unknown。
- `90180b6` 新增的 trace 装饰器已透传 `stream`；`usedModels` 已进入运行结果和报告。

---

## 九、验证记录

| 验证项 | 方式 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 评审时与 `90180b6` 上均通过 |
| 全量测试 | `npx vitest run` | 评审时 312/313，`execution-protocol` 的 abort 用例负载下 10s 超时，单独重跑通过；`90180b6` 上分三组运行 315/315 |
| 已中止的 signal（P0-5） | 真实 `KernelExecutionManager` + 假传输，三个场景 | 取消被忽略 |
| 恢复后的计划步骤（P0-2） | 真实内核 + 内存存储，改快照模拟进程被杀 | 新计划的步骤 0 未执行 |
| PlanGate 回环（P1-1） | 含回边的工作流 | 模型只问 1 次；空转 10,000 步后失败；3333 条重复决策 |
| 预算跨恢复（P1-2、P1-5） | `maxModelTokens: 4` 的 run 取消后恢复 | 总共 8 个 token |
| 降级标记（P1-12） | 预算耗尽的 agent 节点 | 标记为 `llm_unavailable` |
| 取消进程内能力（P1-12） | 不响应信号的执行器 | 跑完后落 succeeded |
| 非类型化异常（P1-12） | 模型端口抛 TypeError | 归为 `unavailable` 并降级 |
| 文件围栏（P0-8） | 真实 `LocalFilesystemPort` + 临时目录 | junction 逃逸成功，其余三种被拒 |
| 临时目录残留（P1-4） | 统计 `%TEMP%\agent-platform` | 446 个目录 |

以下由子评审用脚本复现，本人对照代码复核：

| 验证项 | 方式 | 结果 |
|---|---|---|
| 自相交配对上限（P0-4） | 2001 三角形的 STL | 70ms 后 `unknown/budget_exceeded` |
| 风险规则（P0-4） | 三组事实 | Manifold 不可用得 low；确认 50 处相交的 unknown 得 medium |
| 薄壁零采样（P1-9） | 单个开放三角形 OBJ | 3 项 `got "null"` |
| 共面容差（P1-11） | 单侧 5e-6 偏移 | 漏检 |
| 响应体阶段超时（P1-6） | 本地静默服务 | `invalid_output` |
| `costBudget`（P1-5） | `maxTokens: 10` | 请求带 8192 并被接受 |
| `max_tokens` 截断（P1-6） | 宽松 schema | 截断结果被接受 |
| worker 序列化（P1-7） | BigInt 和循环引用输出 | 只发出 hello |
| SQLite 批量（P1-8） | 第二行绑定失败 | 部分落库 |
| G2 与 G1 主体（P0-6） | `failFast: true` | 派发处被拒，run 失败 |
| 去重表重建竞态（P1-2） | `listEvents` 延迟 40ms | 重复执行已成功的步骤 |
| parallel 恢复（P1-3） | 含 parallel 的工作流 | `KERNEL_INTERNAL` |
| 终态 run 恢复（P1-2） | failed 的 run | 发出 `run.completed` 而状态仍是 failed |
| 重试退避期间取消（P0-5） | transient 失败后退避中取消 | 第二次尝试照常派发并成功 |

---

## 十、与 `ds-v4-flash问题.md` 的交叉核对

两份评审独立完成。重叠的结论相互印证，包括：预算只记成功调用、恢复语义缺口、多轮补充不可达、临时目录泄漏、几何算法不 scale、薄壁零采样、单模型限制、Python 执行器的取消与环境变量问题。

对照本文写入时的发现：

- 对方列出、本文复核后补进来的有两条：补充检测结果不回灌（本文 P0-3）和 G3 被规则旁路（本文 P0-7）。两条都成立，且都属于会产出错误结论的一类。
- 对方列出、本文复核后未收录的：`ds-v4-flash问题.md` P2-4 称"G4 的 policy deny 不发 `policy.denied`"，与代码不符，G4 路径上有发出（[agent-runtime.ts:187](packages/platform/src/agent-runtime.ts#L187)）。
- 对方的"报告缺 served model"和"trace 装饰器会丢 `stream`"两条在 `90180b6` 里已经修复。

---

## 十一、建议修复顺序

1. **先堵会产出错误结论的**：P0-1、P0-3、P0-4 的规则部分、P0-2、P0-6、P0-7。
2. **再修会丢工作的**：P0-5、P1-2、P1-5、P1-4、P1-8、P0-8。
3. **然后是能力有效性**：P0-4 的加速结构、P1-11、P1-9、P1-10、P1-6、P1-7。
4. **结构性决策并回流规范**：P1-1、P2-1（多模型）、P2-3（AgentNode 输入）、P2-9 和 P2-10（流式）、第六节的差距矩阵。
5. **清理与补测试**：trace 收口、README、P3 清单；为 P0 各项补防回归用例；把偶发失败的用例改成等条件。
