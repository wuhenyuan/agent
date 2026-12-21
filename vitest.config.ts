import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts"],
    environment: "node",
    // 内核/执行器测试禁用真实网络与长超时
    testTimeout: 20000,
  },
});
