import { describe, expect, it } from "vitest";
import { fsScanModelsExecutor } from "./fs-scan-models.js";
import { InMemoryFs, makeFakeContext } from "../testing/fake-ctx.js";
import { stlBinaryBytes, objText, CUBE_TRIANGLES } from "../testing/fixtures.js";

function scanContext(root = "/data/models") {
  const fs = new InMemoryFs(
    {
      [`${root}/a.stl`]: stlBinaryBytes(CUBE_TRIANGLES),
      [`${root}/b.obj`]: objText(CUBE_TRIANGLES),
      [`${root}/notes.txt`]: "ignored",
      [`${root}/sub/c.GLB`]: new Uint8Array([1, 2, 3]),
      [`${root}/sub/deep/d.stl`]: stlBinaryBytes(CUBE_TRIANGLES),
      ["/outside/hidden.stl"]: stlBinaryBytes(CUBE_TRIANGLES),
    },
    ["/data"],
  );
  const ctx = makeFakeContext({ fs });
  return { ctx, fs };
}

describe("fs.scan_models", () => {
  it("递归枚举 .stl/.obj/.glb，按路径排序；非模型文件忽略", async () => {
    const { ctx } = scanContext();
    const result = await fsScanModelsExecutor.execute({ root: "/data/models" }, ctx);

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output.models.map((m) => m.path)).toEqual([
      "/data/models/a.stl",
      "/data/models/b.obj",
      "/data/models/sub/c.GLB",
      "/data/models/sub/deep/d.stl",
    ]);
    expect(result.output.models[0]).toEqual({ path: "/data/models/a.stl", format: "stl", byteSize: expect.any(Number) });
    expect(result.output.models[2]!.format).toBe("glb");
    expect(result.facts).toHaveLength(4);
    expect(result.facts[0]).toMatchObject({
      subject: "/data/models/a.stl",
      key: "asset.discovered",
      value: { format: "stl" },
      evidence: { scanRoot: "/data/models" },
    });
  });

  it("byteSize 来自 stat；逐文件 emit 事件", async () => {
    const { ctx } = scanContext();
    const result = await fsScanModelsExecutor.execute({ root: "/data/models" }, ctx);
    if (result.status !== "succeeded") throw new Error(String(result));
    const stlBytes = stlBinaryBytes(CUBE_TRIANGLES);
    const discovered = result.output.models.find((m) => m.path === "/data/models/a.stl");
    expect(discovered?.byteSize).toBe(stlBytes.byteLength);
    expect(ctx.events.filter((e) => e.type === "mesh.asset.discovered")).toHaveLength(4);
  });

  it("空目录 → 空清单（成功）", async () => {
    const fs = new InMemoryFs({ "/data/empty/.keep": "" }, ["/data"]);
    const ctx = makeFakeContext({ fs });
    const result = await fsScanModelsExecutor.execute({ root: "/data/empty" }, ctx);
    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output.models).toEqual([]);
    expect(result.facts).toEqual([]);
  });

  it("根目录不存在 → failed(FS_ROOT_NOT_FOUND, permanent)", async () => {
    const fs = new InMemoryFs({}, ["/data"]);
    const ctx = makeFakeContext({ fs });
    const result = await fsScanModelsExecutor.execute({ root: "/data/missing" }, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("FS_ROOT_NOT_FOUND");
    expect(result.error.category).toBe("permanent");
    expect(result.error.retryable).toBe(false);
  });

  it("ctx.fs 未注入 → failed(FS_UNAVAILABLE, policy)", async () => {
    const ctx = makeFakeContext();
    const result = await fsScanModelsExecutor.execute({ root: "/data" }, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("FS_UNAVAILABLE");
    expect(result.error.category).toBe("policy");
  });

  it("输入缺 root → failed(INVALID_INPUT)", async () => {
    const { ctx } = scanContext();
    const result = await fsScanModelsExecutor.execute({} as never, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("INVALID_INPUT");
  });

  it("descriptor：cheap + inprocess 兼容，sideEffects 声明 fs.read", () => {
    const descriptor = fsScanModelsExecutor.describe();
    expect(descriptor.id).toBe("fs.scan_models");
    expect(descriptor.executionHints.costTier).toBe("cheap");
    expect(descriptor.executionHints.sideEffects).toEqual(["fs.read"]);
    expect(descriptor.executionHints.idempotent).toBe(true);
  });
});
