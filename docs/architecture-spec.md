# Agent Platform 架构规范（Architecture Specification）

| | |
|---|---|
| 版本 | v0.1（草案，待评审） |
| 日期 | 2026-12-21 |
| 范围 | 平台核心契约、依赖规则、V1 内核组件边界、验证路径 |
| 状态 | 将已冻结的架构讨论结论正式化，**不扩大抽象范围** |

---

## 1. 目的与范围

本规范定义通用 Agent Platform 的：

1. **核心契约**——Capability / Tool / Workflow / ModelPort / State / Event / Policy 的接口与数据规范；
2. **依赖规则**——各层允许与禁止的依赖方向；
3. **V1 内核组件**——职责与边界；
4. **验证路径**——用 Mesh Assessment 领域纵切面验收内核。

本规范**不**包含：具体算法实现、UI 设计、部署拓扑、Code Assessment 领域设计（仅作为通用性验收口径，见 §10、§12）。

**设计总原则（冻结）：**

> 平台不应该知道自己在评测 3D 模型。平台只负责：注册能力、调用能力、管理执行状态、处理事件、控制权限。领域负责实现自己的专业能力。
>
> 以后增加代码审查等领域，不应该修改 Agent Runtime，只需要增加对应领域的 Capability 实现。

---

## 2. 架构总览

```
┌───────────────────────────────────────────────────────┐
│  应用入口 Entrypoints（组合根）                          │
│  Desktop / CLI / API —— 唯一允许知道一切、做装配的层       │
├───────────────────────────────────────────────────────┤
│  平台内核 Agent Platform Kernel                         │
│  Agent Runtime · Workflow Runtime · Capability Registry │
│  State Manager · Policy Engine · Event System           │
│  Context Manager · Observability                        │
├───────────────────────────────────────────────────────┤
│  契约层 Contracts（零依赖，语言中立）                      │
│  Capability Contract · Tool Contract · Workflow Contract │
│  ModelPort · State Contract · Event Contract ·           │
│  Policy Contract · Port Interfaces · Observability       │
├────────────────────────────┬──────────────────────────┤
│  领域能力实现 Domains        │  基础设施 Adapters         │
│  Mesh Assessment（V1）      │  LLM · Storage · FS ·     │
│  Code Assessment（未来）     │  Worker · Python ·        │
│  （彼此不可见）              │  WASM · Native            │
└────────────────────────────┴──────────────────────────┘
```

职责关系（LLM 相关，**表达职责，不代表每次调用都经过 LLM**）：

```
User Request（用户目标、约束、上下文）
      │
      ▼
Agent Runtime ── LLM（Reasoning & Decision）
      │            理解目标 · 规划任务 · 分析结果 · 提出下一步决策
      ▼
Policy Engine ── 检查权限 · 验证调用约束 · 控制风险操作
      │
      ▼
Workflow Runtime ── 执行流程 · 管理任务状态 · 处理重试和恢复
      │
      ▼
Capability Layer ── Mesh Inspection · Boolean Test · Risk Analysis · Report Generation
```

系统架构模式：**数据驱动 + 事件驱动 + 状态机**（冻结）。

---

## 3. 核心概念

三个概念不得混淆：

| 概念 | 定义 | 示例 |
|---|---|---|
| **Capability** | 系统具备什么能力。统一契约描述、输入输出、执行、状态和错误规范 | 网格拓扑检测 |
| **Tool** | Agent 如何使用这个能力。从 Capability 派生的 LLM 可调用视图 | `inspect_mesh_topology` |
| **Workflow** | 如何把多个能力组合起来。负责执行顺序、状态、重试与恢复 | 完整模型评估流程 |

```
Capability
    │
    ├── Tool（供 Agent / LLM 调用）
    │
    └── Workflow Node（供工作流调用）
```

补充概念：

| 概念 | 定义 |
|---|---|
| **Agent Runtime** | 内核组件。通过 ModelPort 驱动 LLM 完成"理解—规划—解读—提议"，**只产出结构化决策，不执行任何副作用** |
| **Port** | 平台定义的外部环境接口（契约层）。Adapter 是其具体实现 |
| **Fact（事实）** | Capability 产生的结构化检测结果，不可变，State 的一等公民 |
| **Annotation（解读）** | LLM 产生的解释、关联、建议。与 Fact 严格分层，可再生成、可缺失 |
| **Plan（计划）** | LLM 产出的结构化步骤序列，只能引用已注册 Capability，经校验后由 Workflow 执行 |

---

## 4. 架构决定记录（已冻结）

| # | 决定 | 内容 |
|---|---|---|
| D1 | 平台核心抽象 | Capability，不是 Tool |
| D2 | 领域接入方式 | 实现统一 Capability Contract，禁止平台侧领域分支 |
| D3 | 外部环境接入 | Ports & Adapters |
| D4 | 执行方式 | Workflow 为主，Agent 按需决策 |
| D5 | 系统架构模式 | 数据驱动 + 事件驱动 + 状态机 |
| D6 | LLM 定位 | 受约束的智能决策组件，不是执行引擎，不是总控制器 |
| D7 | LLM 执行纪律 | LLM 可以**建议**执行 Capability，但不能绕过 Policy Engine 直接执行 |
| D8 | LLM 可替换 | LLM 封装在 ModelPort 后，厂商实现是 Adapter；模型原始响应不作为可信业务结果 |
| D9 | 补充检测边界 | LLM 输出**结构化检测计划**，由 Workflow 校验后执行；不直接调用 Capability |
| D10 | 规划时机 | 两者都支持：Workflow 前初始规划 + 执行中动态调整；后者受 Workflow 定义和 Policy 约束 |
| D11 | 内核技术栈 | TypeScript（Node 24 LTS，node:sqlite 内置）；Python/Native 进程外 Adapter，WASM 进程内 Worker（§11） |
| D12 | 状态持久化 | SQLite 嵌入式单文件库，事件追加写（§6.6） |
| D13 | 契约语言 | 核心领域契约以 TypeScript 定义；跨进程传输使用版本化、语言无关协议，禁止直接传递 TS 对象 |
| D14 | 大数据传递 | 大型网格数据经 Artifact Reference 传递，不经过 JSON 序列化传输 |
| D15 | 执行生命周期 | Python / Native / WASM 的执行生命周期由统一 Execution 管理机制协调 |
| D16 | 几何依赖隔离 | 内核不直接依赖任何具体几何算法库 |
| D17 | 线程模型 | TS 内核负责调度和控制；计算密集型任务原则上不允许直接阻塞主进程事件循环 |

---

## 5. 分层与依赖规则

### 5.1 依赖方向表

| 层 | 允许依赖 | 禁止依赖 |
|---|---|---|
| **Contract 契约层** | 无（纯类型与 JSON Schema，不引入任何运行时依赖） | — |
| **Kernel 内核** | Contract | Domain、具体 Adapter、Entrypoint |
| **Domain 领域** | Contract（经注入的 ctx handles 使用 Port 能力） | Kernel 内部、其他 Domain、具体 Adapter |
| **Adapter 适配器** | Contract（实现其中的 Port 接口） | Kernel 内部、Domain |
| **Entrypoint 组合根** | 全部（唯一做依赖装配的地方） | — |

### 5.2 典型违例（评审时按此拒绝）

| 违例 | 违反的规则 |
|---|---|
| 内核代码 `import` 任何 mesh 相关模块 | 平台知道了领域 |
| 领域代码 `import` 内核 StateManager 类 | 领域只能通过 CapabilityContext 注入的句柄操作 |
| mesh 领域 import 未来 code-assessment 领域 | 跨领域依赖 |
| Adapter 反向 import 领域实现 | 适配器知道领域 |
| 领域 Capability 直接 new 一个 SQLite 客户端 | 绕过 Storage Port |
| LLM 工具调用路径绕过 Policy 直接触发 Capability | 绕过执行边界（D7） |
| 内核或 Adapter import manifold-3d / CGAL / numpy 等几何算法库 | 几何库只能是领域包依赖（D16） |
| IPC payload 内联大型网格数组 | 大数据必须走 ArtifactRef（D14） |
| costTier 为 medium/expensive 的能力使用 inprocess Binding | 主进程事件循环保护（D17） |

### 5.3 契约的定义语言与 wire format

核心领域契约以 **TypeScript 定义**（D13）：契约层导出 TS 类型与接口，是 TS 侧的权威定义处。

跨进程边界上，契约以**版本化、语言无关的协议**表达：由 TS 定义生成的标准 JSON Schema + §7.1 的 IpcEnvelope 信封。Python / Native 等其他语言按该协议实现同一契约，不依赖 TS 运行时，不直接传递 TS 对象。

最小 JSON Schema 校验器（§11）**实现在契约层**：内核边界（Capability I/O 与 LLM 结构化输出的最终校验）与适配器（ModelPort 结构化输出预检，失败映射 invalid_output 进修复轮）共用同一实现，避免两份校验器语义漂移。契约层不引入 zod/ajv 等外部校验库。

---

## 6. 平台核心契约

> 本章接口以 TypeScript 签名表达意图；wire format 以 JSON Schema 为准（§5.3）。字段标记 `[V1]` 表示首版必须实现，未标记的为预留定义。

### 6.1 Capability Contract

任何领域能力的唯一接入方式。

```ts
interface CapabilityDescriptor {
  /** 反向域名式 id，如 "mesh.topology.inspect" */
  id: string;
  /** semver；报告必须携带实际执行的版本 */
  version: string;
  /** 仅作分类/检索用途，平台不得据此分支逻辑 */
  domain: string;
  title: string;
  /** 供 LLM 在选择能力时阅读，必须自包含 */
  description: string;
  /** 输入契约（JSON Schema） */
  inputSchema: object;
  /** 输出契约（JSON Schema） */
  outputSchema: object;
  /** LLM Tool 视图名称；缺省由 id 自动派生（inspect_mesh_topology 风格） */
  toolName?: string;
  executionHints: {
    /** 默认超时；超时产生 unknown 结果而非 failed（§6.6） */
    timeoutMs: number;
    /** true 时 Workflow 才允许自动重试 */
    idempotent: boolean;
    /** 副作用声明，Policy 依据它做默认拒绝 */
    sideEffects: Array<"none" | "fs.read" | "fs.write" | "net" | "process">;
    /** 预算量级提示，供规划与预算控制 */
    costTier: "cheap" | "medium" | "expensive";
    concurrency: "exclusive" | "parallel";
  };
  stability: "stable" | "experimental" | "deprecated";
}
```

执行接口（领域实现此接口；进程外能力以 Binding 声明等效语义，见 §7）：

```ts
interface CapabilityExecutor<I, O> {
  describe(): CapabilityDescriptor;
  execute(input: I, ctx: CapabilityContext): Promise<CapabilityResult<O>>;
}

interface CapabilityContext {
  runId: string;
  nodeId: string;
  /** 协作式取消 */
  signal: AbortSignal;
  reportProgress(p: { percent?: number; message?: string }): void;
  /** 结构化领域事件（如逐模型检测结论），进事件系统 */
  emit(event: { type: string; payload: unknown }): void;
  /** 运行级存储句柄：capability 间大产物传递走引用，不走内存 */
  storage: ScopedStorage;
  /** 文件访问句柄；仅 Policy 授予的范围可用，每次 open 都过 Policy（§6.8） */
  fs?: ScopedFileSystem;
  logger: ScopedLogger;
  /** 查询/扣减剩余预算 */
  budget: BudgetHandle;
}
```

执行结果——**unknown 是一等结果**（Mesh 评测中"自相交检测超时、结论未知"是常态而非异常）：

```ts
type CapabilityResult<O> =
  | { status: "succeeded"; output: O; facts: FactRecord[] }
  | { status: "unknown"; reason: "timeout" | "partial_failure" | string;
      partial?: Partial<O>; facts: FactRecord[] }
  | { status: "failed"; error: CapabilityError };

interface FactRecord {
  /** 事实主题，如模型路径 */
  subject: string;
  /** 机器可读事实键，如 "boundary_edges" */
  key: string;
  value: unknown;
  /** 证据说明：怎么测出来的（方法、阈值、版本） */
  evidence: Record<string, unknown>;
}

interface CapabilityError {
  code: string;                       // 机器可读，如 "MESH_PARSE_FAILED"
  category: "permanent" | "transient" | "resource" | "policy";
  message: string;
  retryable: boolean;
  detail?: unknown;
}
```

重试语义（Workflow Runtime 执行）：`category = "transient"` 且 `idempotent = true` 时允许自动重试，上限与退避由 Workflow 定义声明；`permanent` 直接落 failed；`resource`（内存/超时类）允许一次降参重试。

大产物传递（D14）：输出中的大型网格数据（如切刀 OBJ、百万级面片数组）一律以 ArtifactRef 引用；跨进程只传引用，**网格二进制不经过 JSON 序列化 / IPC 载荷传输**，消费方经 ScopedStorage 按需读取：

```ts
interface ArtifactRef {
  storageKey: string;      // ScopedStorage 键
  meta: { byteSize: number; mediaType: string; checksum?: string };
}
```

### 6.2 Capability Registry

```ts
interface CapabilityRegistry {
  register(binding: CapabilityBinding): void;
  get(id: string, versionRange?: string): CapabilityBinding | undefined;
  list(filter?: { domain?: string; stability?: string }): CapabilityDescriptor[];
}
```

- `get` 返回的 Binding 同时携带 Descriptor 与执行通道声明（§7）。
- 注册来源（V1）：内核内置 + 领域包在组合根显式注册。**不做**远程注册表、动态热插拔（非目标，见 §10）。
- 版本策略：同 id 多版本可共存；Workflow 定义固定引用版本区间；运行记录实际解析版本。

### 6.3 Tool Contract（Capability → Tool 派生）

Tool 是 Capability 面向 LLM 的派生视图，**不是独立注册物**：

```ts
interface ToolDefinition {
  name: string;                       // descriptor.toolName 或自动派生
  description: string;                // 继承 descriptor.description
  inputSchema: object;                // 继承 capability inputSchema，允许白名单收紧
}
```

调用路径（纪律，冻结）：

```
LLM tool call
  → Agent Runtime（不做任何执行）
  → Policy Engine 校验（G2 评估点，§6.8）
  → Workflow Runtime 落为一次 Capability 调用（同 §6.5 的 Plan 校验链）
  → Capability Executor
```

LLM 只能调用 Registry 中已注册能力派生的 Tool；请求未注册工具一律拒绝并回喂错误信息。业界口径预留：Tool 的序列化形态对齐 MCP（stdio JSON-RPC），V1 仅内部直调，不对外暴露 MCP server（§10）。

### 6.4 ModelPort（LLM 集成契约）

```ts
interface ModelPort {
  generate(request: ModelRequest): Promise<ModelResponse>;
  stream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

interface ModelRequest {
  messages: ModelMessage[];
  systemPrompt?: string;
  toolDefinitions?: ToolDefinition[];
  /** 结构化输出契约（JSON Schema）；响应必须通过校验才算有效 */
  structuredOutputSchema?: object;
  maxTokens?: number;
  temperature?: number;
  timeoutMs: number;
  /** 本次调用 token/成本上限，超出抛 BudgetExceededError */
  costBudget?: CostBudget;
}

interface ModelResponse {
  content: string;
  structuredOutput?: unknown;         // 已通过 structuredOutputSchema 校验
  toolCalls?: Array<{ name: string; arguments: unknown }>;
  usage: { inputTokens: number; outputTokens: number };
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "timeout" | string;
  modelId: string;                    // 实际使用的模型，进运行记录
}
```

**失败类型化**（Adapter 必须映射到以下类型，禁止裸抛）：

| 失败 | 类型 | Agent Runtime 处理 |
|---|---|---|
| 超时 | `ModelTimeoutError` | 按 AgentNode 策略重试或落 unknown |
| 服务不可用 | `ModelUnavailableError` | 走降级路径（§8.3） |
| 结构化输出不合法 | `InvalidStructuredOutputError`（携带原始响应） | 允许一次修复轮（把原始响应+校验错误回喂模型）；仍失败落 unknown |
| 预算超限 | `ModelBudgetExceededError` | 停止 LLM 参与，走降级路径 |
| 工具调用失败 | `ToolExecutionError`（由平台回喂，非 Port 抛出） | 回喂 LLM 重新决策 |

模型切换：组合根按名称配置注入具体 Adapter（Anthropic / OpenAI / 其他）；运行记录携带 modelId。**Agent Runtime 不绑定任何厂商，不 import 任何厂商 SDK**（只 import ModelPort 契约）。

信任纪律（冻结）：模型原始响应不是可信业务结果——structuredOutput 必须过 schema 校验，toolCalls 必须过 Policy 与 Plan 校验链，才允许进入 State。

### 6.5 Workflow Contract

Workflow 定义是**数据**（D5），由 Workflow Runtime 解释执行。

```ts
interface WorkflowDefinition {
  id: string;
  version: string;
  initialNode: string;
  nodes: Record<string, WorkflowNode>;
  /** 全局错误策略：重试上限、退避、失败是否终止 run */
  errorPolicy: { maxRetries: number; backoffMs: number; failFast: boolean };
}

type WorkflowNode =
  | CapabilityNode      // 确定性步骤：调用一个 Capability
  | DecisionNode        // 确定性分支：基于 facts/状态做规则判断，不经过 LLM
  | AgentNode           // LLM 参与点，kind 决定职责
  | PlanGateNode        // 计划门：接收 Agent 提议的结构化计划，校验后展开为子步骤
  | ParallelNode;       // 可选：聚合并行子节点

interface CapabilityNode {
  kind: "capability";
  capabilityRef: { id: string; versionRange: string };
  input: NodeInputSpec;          // 静态值 / 引用 / object 组合（字段各自为 literal 或 ref）
  timeoutMs?: number;
}

type AgentNodeKind =
  | "interpret"       // 解读：读 facts，产出 Annotation
  | "plan"            // 初始规划：产出结构化计划（Workflow 实例化前）
  | "propose"         // 执行中提议：在 PlanGate 处产出补充计划
  | "compose";        // 报告分析层：读 facts + annotations，产出分析内容

interface AgentNode {
  kind: "agent";
  agentKind: AgentNodeKind;
  model: { portName: string; structuredOutputSchema: object };
  /** interpret/compose 输出进 annotations；plan/propose 输出必须接 PlanGate */
  output: { as: "annotation" | "plan" };
  degradation: DegradationPolicy;   // §8.3
}
```

**结构化计划（D9 的落地物）**：

```ts
interface DetectionPlan {
  /** 解释为什么提这些步骤；仅说明性，平台不据此决策 */
  rationale: string;
  steps: PlanStep[];
}
interface PlanStep {
  /** 只能引用 Registry 中存在的 capability */
  capabilityId: string;
  /** 必须通过该 capability 的 inputSchema 校验 */
  input: unknown;
  purpose: string;
}
```

**计划校验链（顺序固定，全部通过才可执行）**：

1. Schema 校验——计划本身 + 每个 step.input 过对应 capability inputSchema；
2. 存在性校验——capabilityId 必须在 Registry 中，且处于 stable/experimental；
3. Policy 校验——逐 step 过 Policy Engine；
4. 预算与去重——总预算余量检查 + 去重键 `hash(capabilityId + canonicalJson(input))` 已成功执行过的默认拒绝（Workflow 定义可声明 `allowRetry: true` 覆盖）。

任一环节失败：整个计划拒绝，拒绝原因**回喂 LLM 允许修正一次**，再失败则该 PlanGate 走默认分支（通常是继续标准流程），run 不中断。

**动态调整的硬约束（D10 的边界，冻结）**：

- 只有 Workflow 定义中显式声明的 PlanGateNode 允许接收执行中提议；其余节点一律确定性；
- LLM 提议不能修改/删除已完成的节点，不能移除门禁类节点（如风险判定、报告生成）；
- 补充轮数上限（V1 实现为**单轮**：`maxSupplementRounds` 运行时钳制为 1；多轮/回边重入留待后续版本）。轮数语义：**每次 gate 访问执行一轮"提议→校验→补充"**，已接受计划持久化在 decision 明细中（`plan.accepted` 含 `round` 与完整 `plan`），resume 时重放未完成步骤而不重新询问模型；建议把 propose 节点放在 gate→目标 的路由死区，只由 gate 执行（避免线性流与 gate 重复询问模型）；
- 补充步骤消耗统一预算，超预算即止；
- 计划展开后的子步骤仍是普通 CapabilityNode，享受同样的状态、事件、重试与观测；
- ref 语法内置（input / nodes.<n>.output / facts:<s>#<k>），组合根可经 **refSources 扩展点**注入额外输出源（provider 收到 run 只读视图）——机制领域无关，领域投影留在组合根，内核不感知领域。

参考主流程形态（Mesh 评估，示意）：

```
scan(fs.scan_models)
  → parse(mesh.parse)
  → 拓扑检测 ── 自相交检测 ── manifold 导入测试 ── boolean 差测试   [CapabilityNode]
  → interpret（AgentNode: interpret，产出 annotations）
  → PlanGate（AgentNode: propose → 校验链 → 补充检测子步骤 / 默认继续）
  → risk.assess（DecisionNode 语义，规则引擎算等级）
  → report.generate（确定性报告层）
  → compose（AgentNode: compose，产出分析层）
  → 完成
```

### 6.6 State Contract

**Run 状态机**：

```
created → planned → running ⇄ waiting_approval → completed
                         ↘ failed | cancelled
cancelled --resume→ running（恢复专有迁移：中断 run 续跑完成后落 completed）
```

**Node 状态**：`pending → running → succeeded | failed | skipped | unknown`。
`unknown` 为合法终态（对应 §6.1 的 unknown 结果）；报告必须如实呈现 unknown 及原因，不得当作失败或成功。

**数据分层（不可违反的纪律）**：

| 数据类别 | 来源 | 可变性 | LLM 不可用时的行为 |
|---|---|---|---|
| **facts** | Capability 产出（FactRecord） | 不可变 | 完整存在 |
| **annotations** | AgentNode 产出 | 可再生成、可缺失 | 缺失并标注 |
| **decisions** | Workflow / Policy（计划接受/拒绝、重试、分支） | 不可变 | 完整存在 |

LLM 永远只能**读** facts、**写** annotations；它对 facts 没有写通道。这是"LLM 不篡改检测事实""不能相信模型声称执行成功"在数据层的落实。

**持久化（D12）**：SQLite 单文件库（组合根经 Storage Port 注入）。事件表追加写（§6.7），状态由事件推导 + 周期快照；断点恢复 = 装载快照 + 重放未落快照的事件 + 从最近未完成节点续跑。Capability 的幂等声明（§6.1）是恢复安全的前提。

### 6.7 Event Contract

```ts
interface PlatformEvent {
  eventId: string;
  runId: string;
  nodeId?: string;
  type: string;            // 命名空间式，如 "capability.invoked" / "plan.rejected"
  timestamp: string;       // ISO 8601
  payload: unknown;        // 各事件族定义 payload schema
  causedBy?: { eventId?: string; nodeId?: string };  // 因果链
}
```

V1 最小事件族：

| 族 | 事件 |
|---|---|
| run | started / planned / completed / failed / cancelled |
| node | started / completed / skipped |
| capability | invoked / progress / completed / failed |
| plan | proposed / validated / rejected（payload 含拒绝原因） |
| model | invoked / completed / failed |
| policy | evaluated / denied |
| budget | exceeded |

完整事件枚举在实现期冻结；本表确定命名空间与覆盖面。V1 实现：进程内有序总线 + SQLite 追加持久化；消费点为 State Manager 与 Observability。**不引入外部消息中间件**（非目标）。

### 6.8 Policy Contract

策略模型（V1 为静态声明式配置，组合根加载）：

```ts
interface PolicyRule {
  subject:
    | { capability: string }      // 支持 glob，如 "mesh.*"
    | { tool: string }
    | { planAction: "*" };        // 对 LLM 提议的计划步骤生效
  effect: "allow" | "deny" | "require_approval";
  conditions?: {
    fsScope?: string;             // glob 路径范围
    mode?: "read" | "write";
    withinBudget?: boolean;       // 预算内才自动放行
  };
}
interface PolicySet { default: "deny"; rules: PolicyRule[] }   // 首条匹配生效
```

**强制评估点（Platform 内核保证，不可绕过）**：

| 门 | 时机 |
|---|---|
| G1 | 任何 Capability 派发前（Workflow 直调与 Tool 路径**同样**经过） |
| G2 | LLM Tool 调用 / 计划 step 展开前（§6.5 校验链第 3 步） |
| G3 | ScopedFileSystem 每次 open |
| G4 | ModelPort 每次调用前（成本预算检查） |

原则：**副作用操作默认拒绝**（`sideEffects ≠ "none"` 的能力必须有显式 allow 规则）；纯只读检测类默认放行可由策略声明。`require_approval` 使 run 进入 `waiting_approval` 状态（V1 提供人工确认入口，CLI 即可）。

V1 Mesh 评估基线策略示例：`models/` 目录 read-only 放行；`mesh.*` 全放行；任何 `fs.write` / `process` 类 deny；PlanGate 步骤预算内自动放行、超预算 require_approval。

### 6.9 Observability Contract

- **日志**：结构化 JSONL，runId / nodeId 贯穿；
- **指标**：每次 Capability 调用记录 duration / outcome / costTier；每次 ModelPort 调用记录 tokens / modelId / duration；
- **追踪**：`run → node → capability/model call` 三层 span，因果链由事件的 causedBy 天然构成；
- **V1 输出**：控制台 + SQLite + JSONL 文件。不做观测 UI（非目标）。

---

## 7. Infrastructure Ports 与 V1 Adapters

Port 接口定义在契约层；Adapter 在组合根装配注入。

| Port | 契约要点 | V1 Adapter | 领域使用方式 |
|---|---|---|---|
| **LLM（ModelPort）** | §6.4 | Anthropic / OpenAI SDK 封装（V1 先接一个，接口不变） | 仅 Agent Runtime 使用 |
| **Storage** | run/node/event/fact/annotation 的持久化与查询 | node:sqlite（Node 内置 SQLite，零原生依赖） | 仅内核使用；领域经 ctx.storage 访问运行级空间 |
| **Filesystem** | 范围化文件访问：根目录钉死、glob 白名单、路径规范化防逃逸、每次 open 过 Policy | 本地 fs 实现 | 领域经 ctx.fs |
| **Worker** | 受限并发执行、CPU 密集隔离（独立进程，满足 D17） | V1：node 子进程承载 tsx 入口，与 Python/Cli 共用 §7.1 进程传输与信封协议 | 平台按 Binding 自动派发 |
| **Python** | 子进程 + stdio JSON-RPC，信封协议见 §7.1（形态对齐 MCP）；子进程内按 invoke.fsRoots 构造只读围栏（§7.1 注记）；首个产品化执行器随 mesh 领域包交付（python/executor.py，能力注册表内置于该目录 capabilities.py） | spawn python | 领域以 Binding 声明，见下 |
| **WASM** | 进程内模块加载（worker 隔离） | manifold-3d（emsdk 构建） | 同上 |
| **Native** | 子进程 CLI 约定：输入文件 + `--report` JSON 输出（沿用 @pip/cli 已有模式） | spawn + 临时目录 | 同上 |

**Binding：领域声明"能力在哪执行"，不触碰适配器细节**：

```ts
type CapabilityBinding<I = unknown, O = unknown> = {
  descriptor: CapabilityDescriptor;
} & (
  | { kind: "inprocess"; executor: CapabilityExecutor<I, O> }        // 纯 TS / WASM 封装
  | { kind: "worker"; module: string; exportName: string }
  | { kind: "python"; command: string[]; transport: "stdio-jsonrpc" }
  | { kind: "cli"; command: string[]; io: { input: "file" | "stdin";
      reportFlag: string } }
);
```

Descriptor 相同、Binding 不同 → 平台负责按 Binding 派发到对应 Port。同一能力可换 Binding 而领域代码不变（例如拓扑检测先走 Python，后迁 WASM，仅改注册声明）。

### 7.1 跨进程协议（版本化、语言无关）

跨进程边界（Python / Native / Worker / 未来远程）只传输符合以下信封的 JSON 数据，**禁止传递 TS 对象、类实例、函数或共享引用**（D13）：

```ts
interface IpcEnvelope {
  protocolVersion: "1";     // 主版本；主版本不一致直接拒绝
  kind: "invoke" | "progress" | "result" | "event" | "error" | "cancel";
  requestId: string;
  payload: unknown;         // 必须可 JSON 序列化的纯数据，且过对应契约的 JSON Schema
}
```

- payload 一律过对应契约 JSON Schema 校验后才允许进入 State；
- 握手：Execution 启动时交换 protocolVersion，主版本不匹配 → `failed(category: "permanent", code: "PROTOCOL_VERSION_MISMATCH")`；
- 大型网格数据不进入 payload——只传 ArtifactRef（D14）；
- invoke 信封携带 `fsRoots`（只读根目录集合）：宿主已在派发前过 Policy（G1/G3 域），子进程内据此构造**只读围栏 fs**（根目录钉死防逃逸）；子进程内不做逐次 G3（V1 简化——隔离由进程边界 + 根围栏承担，逐次 G3 在内核边界对 inprocess 能力生效）。

### 7.2 统一 Execution 管理（D15）

Python、Native、WASM Worker 的执行生命周期由内核的统一 Execution 管理机制协调；Binding 之间的差异只在传输通道，生命周期语义完全一致：

```ts
interface ExecutionManager {
  start(binding: CapabilityBinding, request: InvocationRequest): ExecutionHandle;
  /** run 恢复时清理孤儿执行：残留子进程、worker、临时目录 */
  reconcile(): Promise<void>;
}
interface ExecutionHandle {
  readonly executionId: string;
  cancel(mode: "graceful" | "force"): Promise<void>;
  /** started / progress / completed / failed / timedout / cancelled */
  onEvent(listener: (e: ExecutionEvent) => void): void;
}
```

统一保证：

- 超时 → graceful cancel → 宽限期后 force；结果落 unknown（§6.6）；
- 取消传播：AbortSignal → 协议 cancel 消息 → SIGTERM/SIGKILL；
- **终态立即回收进程**：V1 每次执行独占进程、无连接池，result 交付后即 kill——残留子进程会钉住宿主事件循环（§7.3）；
- 结束必清理：临时目录删除，或转注册为 Artifact；
- 子进程崩溃 / 非零退出 → `failed(category: "resource")`，按 §6.1 重试语义处理。

### 7.3 执行线程模型（D17）

- 主进程只做**调度与控制**：编排、状态、事件、LLM I/O、轻量校验；
- **计算密集型任务原则上不允许直接阻塞主进程事件循环**；
- 机械可查规则：仅 `costTier = "cheap"` 允许 `inprocess` Binding；`medium / expensive` 必须走 `worker / python / cli`；
- WASM Adapter 是**通用模块加载器**，不知道任何具体几何库；manifold-3d 等属于领域包依赖，由领域声明 Binding 经 Worker 执行（D16）。

---

## 8. LLM 职责边界规范

### 8.1 LLM 负责（四类职责）

| 职责 | 具体工作 | Mesh Assessment 示例 |
|---|---|---|
| 意图理解 | 理解自然语言需求 | 评估某目录下的模型 |
| 任务规划 | 选择能力、安排检测步骤 | 是否需要额外兼容性检测 |
| 结果分析 | 综合多项检测结果，识别关联与异常组合 | 非流形、孔洞、布尔失败之间的关联 |
| 动态决策 | 根据执行结果决定下一步 | 某检测失败/未知后，判断是否补充检测 |

**结果分析和动态决策是 Agent 相比传统 Workflow 最重要的增量价值。**

Mesh Assessment 中 LLM 的三项主要承担（优先级序）：

1. **检测结果解读**——综合结构化事实解释可能的问题；区分"有证据的结论"与"推测"；指出当前检测还无法回答的问题。解读可以说明，不可以篡改事实或自行认定根因。
2. **辅助决定下一步检测**——发现信息缺口，从**已注册** Capability 中提议补充检测（受预算、超时、去重限制）。LLM 不应只是检测结果的文字翻译器。
3. **报告生成与表达**——仅限分析层（§8.2），不是核心智能能力。

### 8.2 LLM 不负责（必须留在确定性工程系统）

| 职责 | 负责者 | 原因 |
|---|---|---|
| 几何拓扑检测 | Domain Capability | 算法结果必须可复现 |
| 文件读写 | Infrastructure Adapter | 需要明确权限和边界 |
| 任务状态管理 | State Manager | 不能依赖模型记忆状态 |
| 执行顺序和恢复 | Workflow Runtime | 需要可靠的状态机 |
| 权限验证 | Policy Engine | 不能让 LLM 自行批准权限 |
| 风险等级计算 | Rule Engine（DecisionNode/规则表） | 必须有明确评估标准 |
| 执行结果验证 | Verification Logic | 不能相信模型声称执行成功 |

最终职责划分：

| 工作 | 执行主体 | LLM 参与 |
|---|---|---|
| 执行几何检测 | Capability | 否 |
| 记录检测事实 | State Manager | 否 |
| 计算基础风险等级 | Rule Engine | 否 |
| 解读检测结果 | Agent | 是 |
| 选择补充检测 | Agent + Policy | 是 |
| 决定固定流程执行顺序 | Workflow | 通常否 |
| 生成基础报告 | Report Capability | 否 |
| 生成分析性报告内容 | Agent | 是 |

### 8.3 报告分层与降级

报告两部分，**确定性报告层不依赖 LLM 且必须始终完整**：

- **确定性层**（Report Capability 产出）：模型基本信息、检测项及原始结果、缺陷数量和位置、风险等级（规则引擎）、检测失败/超时/未知状态、检测版本。
- **LLM 分析层**（AgentNode: compose 产出）：问题解释、风险关联、可能影响、尚未确定的结论、后续检测建议。

降级矩阵（LLM 超时 / 不可用 / 非法输出 / 预算超限时的行为，AgentNode 必须声明）：

| AgentNode kind | 降级行为 |
|---|---|
| interpret | 跳过，报告标注"无分析解读" |
| plan | 拒绝启动需要规划的 run，或回退到预置标准 Workflow（由入口决定） |
| propose（PlanGate） | 走默认分支：继续标准流程全量检测 |
| compose | 跳过，确定性报告完整产出并标注 |

结论：**LLM 完全不可用时，基础网格检测和确定性报告仍然正常运行**（冻结要求）。

---

## 9. V1 内核组件清单

| 组件 | 职责 | 明确不管 | 依赖 |
|---|---|---|---|
| **Capability Contract + Registry** | 契约定义；注册/查询/版本解析 | 能力实现、能力发现之外的一切 | Contract |
| **Agent Runtime（含 Tool Invocation）** | 驱动 LLM：理解/规划/解读/提议；Tool 视图派生；输出 schema 校验；降级执行；成本记账 | 执行任何副作用；权限批准；状态存储 | Contract（ModelPort、Registry） |
| **Workflow Runtime** | 解释执行 Workflow 定义；节点调度；计划校验链；重试/恢复；预算执行 | LLM 决策内容本身；算法 | Contract |
| **State Manager** | 状态机；facts/annotations/decisions 分层存取；快照与恢复 | 数据内容校验（schema 在边界） | Contract（Storage Port） |
| **Event System** | 进程内有序事件 + 追加持久化；因果链 | 消费者的业务逻辑 | Contract |
| **Infrastructure Ports（含 Execution Manager）** | §7 各 Port 接口与派发（按 Binding）；统一执行生命周期管理：启动/进度/取消/超时/清理/孤儿回收 | 具体技术实现（在 Adapter）；任何几何算法（D16） | Contract |
| **Policy Engine** | 四个强制评估点；策略匹配；审批状态 | 策略内容的生产（组合根配置） | Contract |
| **Observability** | 日志/指标/span 采集与落盘 | 告警、UI | Contract |

Context Manager 的职能在 V1 并入 CapabilityContext 与 Workflow 执行上下文，不单独成组件（避免抽象膨胀）。

---

## 10. V1 非目标（明确不做）

| 不做 | 理由 / 预留 |
|---|---|
| 多 Agent 协作 | 无场景验证；单 Agent + Workflow 已覆盖增量价值 |
| 自主插件市场 / 动态热插拔 | Registry 为组合根静态注册；远期再议 |
| 分布式调度 / 多机 | 单进程多 Worker 足够；事件与状态契约保持可外移 |
| 通用记忆系统 | facts/annotations 分层已覆盖 V1 需求 |
| 对外 MCP server 暴露 | Tool 序列化形态预留 MCP 对齐，但不作为 V1 交付 |
| 观测 UI / 告警 | JSONL + SQLite 已可事后分析 |
| Code Assessment 领域实现 | 仅作为通用性验收口径：接入时内核零改动（§12 A6） |

---

## 11. 技术选型（D11 / D12 的依据）

| 项 | 选型 | 理由 |
|---|---|---|
| 内核语言 | TypeScript 5.x / Node.js 22 LTS | ① 架构已将 Python 列为 Port，内核必然非 Python；② agent 基建业界双栈一等公民（MCP、厂商 SDK、LangGraph.js/Mastra 形态趋同），TS 无对齐损失；③ WASM 主路径（manifold-3d + emsdk）已在 JS 侧验证，可进程内/worker 直挂；④ 内核是 I/O 编排，不做几何计算，语言性能无关，类型安全优先；⑤ 入口 Desktop/CLI/API 一栈到底 |
| 执行模型 | 主进程调度控制 + worker_threads / 子进程承载计算 | 计算密集不阻塞事件循环（D17）；仅 cheap 允许 inprocess |
| Schema 校验 | 内核内置最小 JSON Schema 校验器（type/properties/required/items/enum/anyOf 子集），不引入 zod/ajv | wire contract 本就是标准 JSON Schema（§5.3）；零依赖、离线友好 |
| 持久化 | SQLite（Node 24 内置 node:sqlite，零原生依赖） | 嵌入式单文件、零服务、离线零安装风险；事件追加写 + 快照恢复（D12）；淘汰：裸 JSON 文件（查询/并发弱）、better-sqlite3（原生构建风险）、Postgres（V1 不引入服务依赖） |
| LLM Adapter | Anthropic Messages API 直连（Node 内置 fetch，零新增依赖）；鉴权与网关口径对齐 Claude Code 环境变量（ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY）；结构化输出用强制工具调用法，模型未调工具 → invalid_output 进内核修复轮；思考型模型需留足 maxTokens 与 AgentNode 超时 | ModelPort 之后可换；已实测内网网关（Anthropic 兼容代理，背后路由任意模型——D8 无感切换）。V1 已接：`--model anthropic`（interpret 层实测通过；弱模型对严格工具调用不服从时按 §8.3 降级矩阵优雅退出） |
| 测试 | vitest | 与既有 TS 项目一致 |
| 仓库形态 | npm workspaces monorepo：`contracts` / `platform`（内核） / `adapters-*` / `capability-mesh` / `cli` | 依赖规则由包依赖结构强制（§5） |
| Python 能力接入 | 子进程 stdio JSON-RPC，零新增重依赖 | meshfix 现有代码直接复用；帧协议对齐 MCP 形态 |
| 几何重活 | 全部留在 Capability 层：Python（CGAL/pymeshfix/embreex 生态）、WASM（manifold-3d）、Native（C++/TBB/Clipper2 构建链已备） | 内核永不承载几何计算 |

离线约束：所有 npm 依赖须可经现有内网镜像安装，无外部服务依赖（LLM 网关除外）。

---

## 12. 验证路径：Mesh Assessment 纵切面

V1 内核以以下纵切面验收。**切面覆盖全部七个内核组件**。

### 12.1 V1 Capability 清单

| capability id | 名称 | 实现来源 | 输出要点 |
|---|---|---|---|
| `fs.scan_models` | 目录扫描建模资产清单 | 新写（Filesystem Port） | 文件清单、格式、大小 |
| `mesh.parse` | 网格解析 | meshfix io_utils / pip engine loader | 三角形数、格式、单位说明 |
| `mesh.topology.inspect` | 拓扑检测 | meshfix detect / pip 引擎校验层 | boundary_edges、non_manifold_edges、连通分量 |
| `mesh.self_intersection.check` | 自相交检测 | meshfix 验收门（G2）经验 | status 为 exact 或 **unknown（含 reason，如 timeout）** |
| `mesh.manifold.import_test` | Manifold 导入测试 | manifold-3d（WASM Binding） | 导入成败、容错行为 |
| `mesh.boolean.difference_test` | Boolean 差测试 | manifold-3d | 成败、错误类别 |
| `mesh.thinwall.inspect` | 薄壁检测（**Python Binding，首个复用既有 Python 资产**） | meshFIxer `meshfix.detect.ray_thickness`（Embree 法线距离射线三段混合，实测 1.4M 面 ~12s） | 采样面数、低于阈值面数与比例、最小/中位厚度、无命中/仲裁面数；依赖缺失时按 unknown 降级 |
| `mesh.risk.assess` | 风险规则引擎 | 新写（规则表驱动，DecisionNode 语义） | 风险等级 + 证据引用（含薄壁规则 thinFaces>0） |
| `report.generate` | 确定性报告层 | 新写（参照 pip engine JSON 报告形态） | §8.3 确定性层全部字段 |

背景依据（来自 meshFIxer 实测教训，构成检测必要性）：manifold3d 对带自交输入**静默输出垃圾**；CGAL 在 2.2M+ 面确定性崩溃。因此"迁移 Manifold 评估"必须做显式专项检测，且 unknown 状态必须如实上报。

### 12.2 参考执行轨迹（验收必须可复现）

用户："帮我评估 models 目录下的模型是否适合迁移到 Manifold。"

| # | 步骤 | 涉及组件 |
|---|---|---|
| 1 | LLM 理解目标，产出初始结构化计划 | Agent Runtime（plan）→ 校验链 |
| 2 | Workflow Runtime 创建评估任务 | Workflow + State |
| 3 | `fs.scan_models` 扫描目录建资产清单 | Capability + Filesystem Port + G3 |
| 4 | Mesh 检测能力逐项执行确定性检测 | Capability + G1，facts 入 State |
| 5 | Workflow 按检测结果分支：是否进入 Manifold 兼容性测试 | DecisionNode |
| 6 | LLM 解读检测结果，识别值得关注的异常组合 | AgentNode(interpret) → annotations |
| 7 | LLM 提议补充检测（如"边界边较多 → 建议检查 Manifold 构造结果"） | AgentNode(propose) → PlanGate |
| 8 | 计划过四步校验链后展开为子步骤执行 | PlanGate + Policy(G2) + Registry + Budget |
| 9 | 规则引擎依据 facts 计算风险等级 | `mesh.risk.assess` |
| 10 | `report.generate` 产出确定性层，`compose` 产出分析层 | Report + AgentNode(compose) |

示例中的纪律：LLM 可以说"该模型存在大量边界边，建议补充检查其 Manifold 构造结果"，但**不能**直接把模型标记为不兼容——标记必须来自真实检测证据（`mesh.manifold.import_test` 的 facts）。

### 12.3 验收标准

| # | 验收项 |
|---|---|
| A1 | 正常路径端到端产出：确定性报告层 + LLM 分析层，报告携带全部检测版本与模型 id |
| A2 | 注入 `ModelUnavailableError` 后：标准流程全量执行、确定性报告完整、标注"无分析层"，run 正常完成 |
| A3 | LLM 提议未注册 capability / 不符 inputSchema / 违反 Policy 的计划 → 逐项拒绝，拒绝原因回喂一次，仍失败走默认分支，run 不中断 |
| A4 | 相同 `capabilityId+input` 不重复执行；预算耗尽后停止补充检测 |
| A5 | 运行中 kill 进程后重启：run 从快照恢复续跑，已成功检测不重跑 |
| A6 | 新增一个 toy 领域包（仅 echo 类 capability）接入，**内核零改动**；未来 Code Assessment 按同口径接入 |

### 12.4 V1 基线策略

`models/` 目录 read-only 放行；`mesh.*`、`fs.scan_models` 放行；`fs.write` / `process` 类 deny；PlanGate 步骤预算内自动放行、超预算 require_approval。

---

## 13. 开放问题（实现期决定，不阻塞本规范）

| # | 问题 | 备注 |
|---|---|---|
| Q1 | 事件完整枚举与各 payload schema | §6.7 命名空间已定，实现期冻结 |
| Q2 | 确定性报告 JSON 的具体字段 | 以 pip engine 报告形态为起点 |
| Q3 | Python stdio JSON-RPC 帧协议细节 | 对齐 MCP 帧形态 |
| Q4 | token 成本计价配置表 | 影响 G4 / ModelBudgetExceeded |
| Q5 | 多 run 并发模型（单进程内） | V1 可先串行，契约不受影响 |
| Q6 | Desktop 入口技术（Tauri / Electron） | 远期，CLI/API 先行 |

---

## 14. 实现状态矩阵（V1 修复后，2026-12-24）

| 规范条目 | 实际状态 | 说明 |
|---|---|---|
| §6.8 Policy 评估点 | 已强化 | `PolicyRule.points` 可选；缺省按 subject 形态 fail-closed 推导（capability→仅 capability.dispatch，不含 fs.open）。G3 必须显式 `points:["fs.open"]` |
| §6.6 LLM 写通道 | 已强化 | 能力描述符 `allowInPlan`（缺省 false）：仅显式声明为 true 的检测能力进入 plan/propose 目录并通过校验链存在性检查；风险/报告能力不对 LLM 开放 |
| §6.8 G2/G1 一致 | 已强化 | 计划校验链第③步对每步干跑 `capability.dispatch`，被拒则计划阶段拒绝 |
| §6.5 PlanGate 多轮 | 简化 | V1 单轮（`maxSupplementRounds` 运行时钳制为 1）；已接受计划持久化并在 resume 重放 |
| §6.3 Tool 调用路径 | 未实现 | V1 仅结构化计划通道；`toolDefinitions`/`toolCalls` 不被内核处理 |
| §12.2 第 1 步初始规划 / 第 5 步 DecisionNode 分支 | 未实现 | 主流程无独立 plan 节点与 DecisionNode 分支 |
| §6.4 预算 | 部分实现 | `maxModelCalls` 已支持；剩余 token 作为 `costBudget` 下传并由适配器限制 `max_tokens`；失败但返回 usage 的调用同样计费；预算剩余量随快照持久化，resume 续算 |
| §6.4 超时重试 | 未实现 | AgentNode 无重试策略字段；超时直接降级 |
| §6.6 事件重放恢复 | 部分实现 | 恢复 = 快照 + facts/annotations/decisions 回读 + 去重表（await 重建）+ 预算剩余量；`unknown(cancelled)` 节点 resume 重置 pending |
| §6.1 resource 类降参重试 | 未实现 | 重试仅 transient + idempotent |
| D14 ArtifactRef | 只有契约 | 无真实能力使用 `ctx.storage` 做跨进程大产物传递 |
| §8.3 fallback_workflow | 未实现 | 内核按 skip 处理，入口无实现 |
| §12.1 多模型评估 | 单模型 | V1 只评估扫描清单首个模型；报告 `models` 只列实际评估对象，其余在 `unevaluatedModels` 披露 |
| §12.1 .glb | 扫描列出但不支持解析 | `mesh.parse` 对 .glb 按 `UNSUPPORTED_MODEL_FORMAT` 如实拒绝；目录内 .glb 排在首个时整条检测链会失败，后续版本补齐解析器 |
| §12.1 自相交性能 | 未实现空间索引 | 仍为 O(T²) + AABB 预筛（预算只计未共享顶点的对）；真实规模模型会落 unknown，风险规则已如实反映 |
| §12.1 风险等级 | 已扩展 | `RiskLevel` 新增 `unknown`；关键事实 unknown/缺失命中 indeterminate 规则时等级为 unknown（除非已有 ≥3 权重的确认发现） |
| §6.8 副作用默认拒绝 / 超预算 require_approval | 仅靠策略配置 | 基线策略无 `require_approval` 规则，超预算落 deny |

## 附：术语中英对照

| 中文 | 英文 |
|---|---|
| 能力 | Capability |
| 工具 | Tool |
| 工作流 | Workflow |
| 端口 / 适配器 | Port / Adapter |
| 事实 / 解读 | Fact / Annotation |
| 计划门 | Plan Gate |
| 组合根 | Composition Root |
| 纵切面 | Vertical Slice |
