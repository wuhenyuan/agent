# Agent Platform

以 Capability 为核心的通用 Agent Platform（V1，用 Mesh Assessment 领域验证）。

- **架构规范**：[docs/architecture-spec.md](docs/architecture-spec.md) —— 核心契约、依赖规则（§5）、ADR 决定表（D1–D17）、验收标准（§12.3）。改架构先改规范。

## 包结构（npm workspaces）

| 包 | 层 | 职责 |
|---|---|---|
| `packages/contracts` | 契约层 | Capability / Tool / Workflow / ModelPort / State / Event / Policy / Port 接口。**零运行时依赖，一切包的共同依赖** |
| `packages/platform` | 内核 | Registry、Agent Runtime、Workflow Runtime、State、Event、Policy、Execution Manager、Observability |
| `packages/adapters-node` | 适配器 | SQLite 存储（node:sqlite）、本地文件系统、进程传输（python / cli / worker 共用）、FakeModelPort |
| `packages/capability-mesh` | 领域 | Mesh Assessment 能力：解析、拓扑、自相交、Manifold 导入/布尔测试、风险规则、确定性报告 |
| `packages/cli` | 组合根 | 唯一装配点：装配内核 + 适配器 + 领域，提供 CLI 入口 |

依赖规则（§5.1）：内核与领域与适配器只准依赖 contracts；只有 cli 允许 import 全部。

## 开发

```bash
npm install
npm run typecheck
npm test
```

入口示例（V1 验收路径见规范 §12）：

```bash
npm run cli -- assess --dir models/ --workflow mesh-assessment
```
