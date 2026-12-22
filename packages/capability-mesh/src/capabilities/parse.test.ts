import { describe, expect, it } from "vitest";
import { meshParseExecutor } from "./parse.js";
import { InMemoryFs, makeFakeContext } from "../testing/fake-ctx.js";
import {
  CUBE_TRIANGLES,
  DEGENERATE_CUBE_TRIANGLES,
  objText,
  stlAsciiText,
  stlBinaryBytes,
} from "../testing/fixtures.js";

function contextWith(files: Record<string, Uint8Array | string>) {
  const fs = new InMemoryFs(files, ["/data"]);
  return makeFakeContext({ fs });
}

describe("mesh.parse", () => {
  it("二进制 STL：triangleCount/format/unit + 三条 facts", async () => {
    const bytes = stlBinaryBytes(CUBE_TRIANGLES);
    const ctx = contextWith({ "/data/m.stl": bytes });
    const result = await meshParseExecutor.execute({ modelPath: "/data/m.stl" }, ctx);

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output).toEqual({ triangleCount: 12, format: "stl-binary", unit: "mm" });
    expect(result.facts.map((f) => f.key).sort()).toEqual([
      "mesh.degenerate_triangles",
      "mesh.format",
      "mesh.triangle_count",
    ]);
    const count = result.facts.find((f) => f.key === "mesh.triangle_count");
    expect(count).toMatchObject({ subject: "/data/m.stl", value: 12, evidence: { format: "stl-binary", capabilityVersion: "1.0.0" } });
  });

  it("ASCII STL：format=stl-ascii", async () => {
    const ctx = contextWith({ "/data/m.stl": stlAsciiText(CUBE_TRIANGLES) });
    const result = await meshParseExecutor.execute({ modelPath: "/data/m.stl" }, ctx);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output.format).toBe("stl-ascii");
    expect(result.output.triangleCount).toBe(12);
  });

  it("OBJ：format=obj", async () => {
    const ctx = contextWith({ "/data/m.obj": objText(CUBE_TRIANGLES) });
    const result = await meshParseExecutor.execute({ modelPath: "/data/m.obj" }, ctx);
    if (result.status !== "succeeded") throw new Error(String(result));
    expect(result.output).toEqual({ triangleCount: 12, format: "obj", unit: "mm" });
  });

  it("退化三角形在解析层即被计数（soup，未焊点）", async () => {
    const ctx = contextWith({ "/data/degen.stl": stlBinaryBytes(DEGENERATE_CUBE_TRIANGLES) });
    const result = await meshParseExecutor.execute({ modelPath: "/data/degen.stl" }, ctx);
    if (result.status !== "succeeded") throw new Error(String(result));
    const degenerate = result.facts.find((f) => f.key === "mesh.degenerate_triangles");
    expect(degenerate?.value).toBe(1);
  });

  it("坏 STL → failed(MESH_PARSE_FAILED, permanent, 不可重试)", async () => {
    const bad = stlBinaryBytes(CUBE_TRIANGLES).slice(0, 100);
    const ctx = contextWith({ "/data/bad.stl": bad });
    const result = await meshParseExecutor.execute({ modelPath: "/data/bad.stl" }, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("MESH_PARSE_FAILED");
    expect(result.error.category).toBe("permanent");
    expect(result.error.retryable).toBe(false);
  });

  it("文件不存在 → failed(MODEL_READ_FAILED, permanent)", async () => {
    const ctx = contextWith({});
    const result = await meshParseExecutor.execute({ modelPath: "/data/missing.stl" }, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("MODEL_READ_FAILED");
  });

  it("不支持的扩展名（.glb）→ failed(UNSUPPORTED_MODEL_FORMAT)", async () => {
    const ctx = contextWith({ "/data/m.glb": new Uint8Array([1]) });
    const result = await meshParseExecutor.execute({ modelPath: "/data/m.glb" }, ctx);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("UNSUPPORTED_MODEL_FORMAT");
  });

  it("ctx.fs 未注入 → failed(FS_UNAVAILABLE, policy)", async () => {
    const result = await meshParseExecutor.execute({ modelPath: "/data/m.stl" }, makeFakeContext());
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("FS_UNAVAILABLE");
    expect(result.error.category).toBe("policy");
  });

  it("结论事件携带 capabilityId/version/subject", async () => {
    const ctx = contextWith({ "/data/m.stl": stlBinaryBytes(CUBE_TRIANGLES) });
    await meshParseExecutor.execute({ modelPath: "/data/m.stl" }, ctx);
    expect(ctx.events).toEqual([
      {
        type: "mesh.detection.concluded",
        payload: expect.objectContaining({
          capabilityId: "mesh.parse",
          version: "1.0.0",
          subject: "/data/m.stl",
          status: "succeeded",
        }),
      },
    ]);
  });
});
