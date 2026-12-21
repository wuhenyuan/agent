/**
 * Capability Registry 契约（规范 §6.2）。
 * V1 注册来源：组合根显式注册（内核内置 + 领域包）；不做远程注册表/动态热插拔（§10）。
 */
import type { CapabilityDescriptor, CapabilityExecutor } from "./capability.js";

export type BindingKind = "inprocess" | "worker" | "python" | "cli";

/**
 * 领域声明"能力在哪执行"；Descriptor 相同、Binding 不同 → 平台按 Binding 派发。
 * 同一能力换 Binding 领域代码不变（规范 §7）。
 */
export type CapabilityBinding<I = unknown, O = unknown> =
  & { descriptor: CapabilityDescriptor }
  & (
    | { kind: "inprocess"; executor: CapabilityExecutor<I, O> }
    | { kind: "worker"; module: string; exportName: string }
    | { kind: "python"; command: readonly string[]; transport: "stdio-jsonrpc" }
    | {
        kind: "cli";
        command: readonly string[];
        io: { input: "file" | "stdin"; reportFlag: string };
      }
  );

export interface CapabilityFilter {
  domain?: string;
  stability?: CapabilityDescriptor["stability"];
}

export interface CapabilityRegistry {
  register(binding: CapabilityBinding): void;
  /** versionRange 为简单 semver 区间（"^1.2.3" / "1.x" / 精确版本） */
  get(id: string, versionRange?: string): CapabilityBinding | undefined;
  list(filter?: CapabilityFilter): CapabilityDescriptor[];
}
