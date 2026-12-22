import { describe, expect, it } from "vitest";
import type { CapabilityBinding, CapabilityDescriptor } from "@agent-platform/contracts";
import {
  CapabilityRegistryImpl,
  VersionRangeError,
  matchesVersionRange,
} from "./registry.js";

function descriptor(id: string, version: string, over: Partial<CapabilityDescriptor> = {}): CapabilityDescriptor {
  return {
    id,
    version,
    domain: "mesh",
    title: id,
    description: `${id} for tests`,
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    executionHints: {
      timeoutMs: 100,
      idempotent: false,
      sideEffects: ["none"],
      costTier: "cheap",
      concurrency: "exclusive",
    },
    stability: "stable",
    ...over,
  };
}

function binding(id: string, version: string, over: Partial<CapabilityDescriptor> = {}): CapabilityBinding {
  return {
    kind: "inprocess",
    descriptor: descriptor(id, version, over),
    executor: { describe: () => descriptor(id, version, over), execute: async () => ({ status: "succeeded", output: {}, facts: [] }) },
  };
}

describe("matchesVersionRange（版本区间语义）", () => {
  it("精确版本", () => {
    expect(matchesVersionRange("1.2.3", "1.2.3")).toBe(true);
    expect(matchesVersionRange("1.2.4", "1.2.3")).toBe(false);
  });

  it("^ 区间：主版本不变且 >= base", () => {
    expect(matchesVersionRange("1.2.3", "^1.2.3")).toBe(true);
    expect(matchesVersionRange("1.9.0", "^1.2.3")).toBe(true);
    expect(matchesVersionRange("2.0.0", "^1.2.3")).toBe(false);
    expect(matchesVersionRange("1.2.2", "^1.2.3")).toBe(false);
  });

  it("~ 区间：次版本不变且 >= base", () => {
    expect(matchesVersionRange("1.2.3", "~1.2.3")).toBe(true);
    expect(matchesVersionRange("1.2.9", "~1.2.3")).toBe(true);
    expect(matchesVersionRange("1.3.0", "~1.2.3")).toBe(false);
    expect(matchesVersionRange("2.1.5", "~2.1.3")).toBe(true);
  });

  it('"1.x" 与 "1.2.x"', () => {
    expect(matchesVersionRange("1.0.0", "1.x")).toBe(true);
    expect(matchesVersionRange("1.9.9", "1.x")).toBe(true);
    expect(matchesVersionRange("2.0.0", "1.x")).toBe(false);
    expect(matchesVersionRange("1.2.5", "1.2.x")).toBe(true);
    expect(matchesVersionRange("1.3.0", "1.2.x")).toBe(false);
  });

  it('"*" 与空区间匹配任意版本', () => {
    expect(matchesVersionRange("0.0.1", "*")).toBe(true);
    expect(matchesVersionRange("99.0.0", "*")).toBe(true);
    expect(matchesVersionRange("3.2.1", "")).toBe(true);
  });

  it("非法版本抛 VersionRangeError", () => {
    expect(() => matchesVersionRange("abc", "1.x")).toThrow(VersionRangeError);
    expect(() => matchesVersionRange("1.2", "1.x")).toThrow(VersionRangeError);
  });
});

describe("CapabilityRegistryImpl", () => {
  it("同 id 多版本共存；get 缺省返回最高版本", () => {
    const registry = new CapabilityRegistryImpl();
    registry.register(binding("mesh.topology.inspect", "1.0.0"));
    registry.register(binding("mesh.topology.inspect", "1.4.2"));
    registry.register(binding("mesh.topology.inspect", "1.2.0"));
    expect(registry.get("mesh.topology.inspect")?.descriptor.version).toBe("1.4.2");
  });

  it("get 按区间解析区间内最高版本", () => {
    const registry = new CapabilityRegistryImpl();
    registry.register(binding("c", "1.0.0"));
    registry.register(binding("c", "1.5.0"));
    registry.register(binding("c", "2.1.0"));
    expect(registry.get("c", "^1.0.0")?.descriptor.version).toBe("1.5.0");
    expect(registry.get("c", "~1.0.0")?.descriptor.version).toBe("1.0.0");
    expect(registry.get("c", "1.x")?.descriptor.version).toBe("1.5.0");
    expect(registry.get("c", "2.1.0")?.descriptor.version).toBe("2.1.0");
    expect(registry.get("c", "*")?.descriptor.version).toBe("2.1.0");
  });

  it("区间无匹配返回 undefined；未知 id 返回 undefined", () => {
    const registry = new CapabilityRegistryImpl();
    registry.register(binding("c", "1.0.0"));
    expect(registry.get("c", "^2.0.0")).toBeUndefined();
    expect(registry.get("missing")).toBeUndefined();
  });

  it("list 按 domain / stability 过滤", () => {
    const registry = new CapabilityRegistryImpl();
    registry.register(binding("mesh.a", "1.0.0", { domain: "mesh", stability: "stable" }));
    registry.register(binding("mesh.b", "1.0.0", { domain: "mesh", stability: "experimental" }));
    registry.register(binding("fs.a", "1.0.0", { domain: "fs", stability: "stable" }));
    expect(registry.list({ domain: "mesh" })).toHaveLength(2);
    expect(registry.list({ stability: "stable" })).toHaveLength(2);
    expect(registry.list({ domain: "mesh", stability: "experimental" })).toHaveLength(1);
    expect(registry.list()).toHaveLength(3);
  });

  it("重复注册同 id+version 抛错", () => {
    const registry = new CapabilityRegistryImpl();
    registry.register(binding("c", "1.0.0"));
    expect(() => registry.register(binding("c", "1.0.0"))).toThrow(/already registered/);
  });

  it("注册非法版本抛错", () => {
    const registry = new CapabilityRegistryImpl();
    expect(() => registry.register(binding("c", "one"))).toThrow(VersionRangeError);
  });
});
