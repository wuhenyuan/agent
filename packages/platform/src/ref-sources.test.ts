/**
 * refSources 扩展点：组合根注入的额外 ref 输出源（机制领域无关）。
 * 覆盖：精确键、点路径取字段、view 内容（facts/outputs/input/nodeStates）、未注册 ref 仍报错。
 */
import { describe, expect, it } from "vitest";
import type {
  CapabilityBinding,
  CapabilityResult,
  PlatformEvent,
  WorkflowDefinition,
} from "@agent-platform/contracts";
import { createKernel } from "./kernel.js";
import { InMemoryStoragePort } from "./memory-storage.js";
import { CapabilityRegistryImpl } from "./registry.js";

function echoBinding(
  id: string,
  onExecute?: (input: unknown) => void,
): CapabilityBinding {
  const descriptor = {
    id,
    version: "1.0.0",
    domain: "test",
    title: id,
    description: `${id} echo`,
    inputSchema: {},
    outputSchema: {},
    executionHints: {
      timeoutMs: 200,
      idempotent: false,
      sideEffects: ["none" as const],
      costTier: "cheap" as const,
      concurrency: "exclusive" as const,
    },
    stability: "stable" as const,
  };
  return {
    kind: "inprocess",
    descriptor,
    executor: {
      describe: () => descriptor,
      execute: async (input: unknown): Promise<CapabilityResult<unknown>> => {
        onExecute?.(input);
        return {
          status: "succeeded",
          output: { echo: input },
          facts: [
            {
              subject: "model_a",
              key: "boundary_edges",
              value: 128,
              evidence: { method: "test" },
            },
          ],
        };
      },
    },
  };
}

function linearWorkflow(): WorkflowDefinition {
  return {
    id: "wf-refs",
    version: "1.0.0",
    initialNode: "a",
    nodes: {
      a: {
        kind: "capability",
        capabilityRef: { id: "test.echo", versionRange: "^1.0.0" },
        input: { type: "literal", value: 1 },
        outputAs: "a",
      },
      consumer: {
        kind: "capability",
        capabilityRef: { id: "test.echo", versionRange: "^1.0.0" },
        input: { type: "ref", path: "proj" },
        outputAs: "consumer",
      },
      consumerDot: {
        kind: "capability",
        capabilityRef: { id: "test.echo", versionRange: "^1.0.0" },
        input: { type: "ref", path: "proj.deep.value" },
        outputAs: "consumerDot",
      },
    },
    errorPolicy: { maxRetries: 0, backoffMs: 5, failFast: true },
  };
}

function makeKernel(
  storage: InMemoryStoragePort,
  registry: CapabilityRegistryImpl,
  refSources?: Parameters<typeof createKernel>[0]["refSources"],
) {
  return createKernel({
    registry,
    policy: { default: "deny", rules: [{ subject: { capability: "test.*" }, effect: "allow" }] },
    storage,
    modelPorts: {},
    refSources,
  });
}

describe("refSources 扩展点", () => {
  it("精确键：provider 返回值整体作为节点输入", async () => {
    const seen: unknown[] = [];
    const registry = new CapabilityRegistryImpl();
    registry.register(echoBinding("test.echo", (input) => seen.push(input)));
    const kernel = makeKernel(new InMemoryStoragePort(), registry, {
      proj: (view) => ({ summary: `facts=${view.facts.length}`, deep: { value: 42 } }),
    });
    const outcome = await kernel.run(linearWorkflow(), {});
    expect(outcome.status).toBe("completed");
    // consumer 收到整个投影对象
    expect(seen).toContainEqual({ summary: "facts=1", deep: { value: 42 } });
  });

  it("点路径：对 provider 结果取余下路径；view 暴露 outputs/input/facts/nodeStates", async () => {
    const views: unknown[] = [];
    const registry = new CapabilityRegistryImpl();
    registry.register(echoBinding("test.echo"));
    const kernel = makeKernel(new InMemoryStoragePort(), registry, {
      proj: (view) => {
        views.push(view);
        return { deep: { value: "ok" } };
      },
    });
    const outcome = await kernel.run(linearWorkflow(), { hello: "world" });
    expect(outcome.status).toBe("completed");
    // consumerDot 收到 proj.deep.value
    const dotEcho = (outcome.outputs["consumerDot"] as { echo: unknown }).echo;
    expect(dotEcho).toBe("ok");
    // provider 被多次调用（每个引用解析一次）；不锁调用时机，只断言 view 暴露的状态形状
    expect(views.length).toBeGreaterThanOrEqual(2);
    const last = views[views.length - 1] as {
      runId: string;
      outputs: Record<string, unknown>;
      facts: Array<{ key: string; subject: string; value: unknown }>;
      input: Record<string, unknown>;
      nodeStates: Record<string, { status: string }>;
    };
    expect(last.outputs["a"]).toBeDefined();
    expect(last.facts.length).toBeGreaterThanOrEqual(1);
    expect(last.facts[0]?.key).toBe("boundary_edges");
    expect(last.facts[0]?.subject).toBe("model_a");
    expect(last.input.hello).toBe("world");
    expect(last.nodeStates["a"]?.status).toBe("succeeded");
    expect(last.runId).toBe(outcome.runId);
  });

  it("object 组合形态：字段各自 literal/ref，组装出对象输入", async () => {
    const seen: unknown[] = [];
    const registry = new CapabilityRegistryImpl();
    registry.register(echoBinding("test.echo", (input) => seen.push(input)));
    const storage = new InMemoryStoragePort();
    const kernel = makeKernel(storage, registry);
    const def = linearWorkflow();
    (def.nodes["consumer"] as { input: unknown }).input = {
      type: "object",
      properties: {
        fromA: { type: "ref", path: "nodes.a.output.echo" },
        tag: { type: "literal", value: "composed" },
      },
    };
    // 本测试不注册 refSources：把依赖 proj 源的 consumerDot 改为 literal，避免无关失败
    (def.nodes["consumerDot"] as { input: unknown }).input = {
      type: "literal",
      value: 0,
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("completed");
    // consumer 收到组合对象：ref 字段取自节点 a 输出的 echo 字段（=1）、literal 字段原样
    expect(seen).toContainEqual({ fromA: 1, tag: "composed" });
  });

  it("未注册的 ref 路径仍解析失败（run failed）", async () => {
    const registry = new CapabilityRegistryImpl();
    registry.register(echoBinding("test.echo"));
    const storage = new InMemoryStoragePort();
    const kernel = makeKernel(storage, registry);
    const def = linearWorkflow();
    (def.nodes["consumer"] as { input: { type: string; path: string } }).input = {
      type: "ref",
      path: "no_such_source",
    };
    const outcome = await kernel.run(def, {});
    expect(outcome.status).toBe("failed");
    const events: PlatformEvent[] = await storage.listEvents(outcome.runId);
    expect(events.find((e) => e.type === "run.failed")).toBeDefined();
  });
});
