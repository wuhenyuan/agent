/**
 * Tool 契约 —— Capability 面向 LLM 的派生视图（规范 §6.3）。
 * Tool 不是独立注册物：由 CapabilityDescriptor 派生，名称用 descriptor.toolName 或 deriveToolName(id)。
 */

export interface ToolDefinition {
  name: string;
  description: string;
  /** 继承 capability inputSchema；允许白名单收紧 */
  inputSchema: Record<string, unknown>;
}
