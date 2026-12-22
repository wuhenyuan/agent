/**
 * 测试辅助 CapabilityExecutor —— worker 通道帧流测试使用。
 * 通过 Binding.module = "packages/adapters-node/src/test-helpers/executors.ts"
 * （相对仓库根路径）+ exportName 引用；由 worker-entry 动态 import。
 */
import type {
  CapabilityContext,
  CapabilityDescriptor,
  CapabilityExecutor,
  CapabilityResult,
} from "@agent-platform/contracts";

function testDescriptor(id: string, title: string): CapabilityDescriptor {
  return {
    id,
    version: "1.0.0",
    domain: "test",
    title,
    description: `test executor ${id}`,
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    executionHints: {
      timeoutMs: 5000,
      idempotent: true,
      sideEffects: ["none"],
      costTier: "cheap",
      concurrency: "parallel",
    },
    stability: "experimental",
  };
}

/** 正常路径：发 progress，返回 succeeded + facts */
export class EchoExecutor
  implements CapabilityExecutor<{ message: string }, { echoed: string }>
{
  describe(): CapabilityDescriptor {
    return testDescriptor("test.echo", "Echo");
  }

  async execute(
    input: { message: string },
    ctx: CapabilityContext,
  ): Promise<CapabilityResult<{ echoed: string }>> {
    ctx.reportProgress({ percent: 50, message: "halfway" });
    ctx.logger.info("echo executing", { length: input.message.length });
    return {
      status: "succeeded",
      output: { echoed: input.message },
      facts: [
        {
          subject: "echo",
          key: "message_length",
          value: input.message.length,
          evidence: { method: "fake" },
        },
      ],
    };
  }
}
export const echoExecutor = new EchoExecutor();

/** 崩溃路径：execute 裸抛 */
export class CrashExecutor
  implements CapabilityExecutor<Record<string, never>, Record<string, never>>
{
  describe(): CapabilityDescriptor {
    return testDescriptor("test.crash", "Crash");
  }

  async execute(): Promise<CapabilityResult<Record<string, never>>> {
    throw new Error("boom: injected executor crash");
  }
}
export const crashExecutor = new CrashExecutor();

/** ctx.storage 往返探测：put/get 大产物 + putObject/getObject */
export class StorageProbeExecutor
  implements CapabilityExecutor<
    { blobBase64: string; marker: string },
    { byteSize: number; markerRoundtrip: string }
  >
{
  describe(): CapabilityDescriptor {
    return testDescriptor("test.storage.probe", "StorageProbe");
  }

  async execute(input: { blobBase64: string; marker: string }, ctx: CapabilityContext) {
    const bytes = Uint8Array.from(Buffer.from(input.blobBase64, "base64"));
    const ref = await ctx.storage.put("probe.bin", bytes, {
      byteSize: bytes.byteLength,
      mediaType: "application/octet-stream",
    });
    const readBack = await ctx.storage.get(ref);
    ctx.storage.putObject("marker", input.marker);
    const marker = ctx.storage.getObject<string>("marker");
    return {
      status: "succeeded" as const,
      output: { byteSize: readBack.byteLength, markerRoundtrip: marker ?? "" },
      facts: [],
    };
  }
}
export const storageProbeExecutor = new StorageProbeExecutor();

/** 取消协作：等待 ctx.signal 中止后返回 unknown（reason=cancelled） */
export class CancelAwareExecutor
  implements CapabilityExecutor<Record<string, never>, Record<string, never>>
{
  describe(): CapabilityDescriptor {
    return testDescriptor("test.cancel", "CancelAware");
  }

  async execute(
    _input: Record<string, never>,
    ctx: CapabilityContext,
  ): Promise<CapabilityResult<Record<string, never>>> {
    await new Promise<void>((settle) => {
      if (ctx.signal.aborted) {
        settle();
        return;
      }
      ctx.signal.addEventListener("abort", () => settle(), { once: true });
    });
    return { status: "unknown", reason: "cancelled", facts: [] };
  }
}
export const cancelAwareExecutor = new CancelAwareExecutor();
