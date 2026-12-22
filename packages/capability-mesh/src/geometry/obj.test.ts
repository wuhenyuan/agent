import { describe, expect, it } from "vitest";
import { CapabilityFailure } from "../errors.js";
import { parseObj } from "./obj.js";

describe("OBJ 解析", () => {
  it("基本 v/f 解析", () => {
    const parsed = parseObj(["o tet", "v 0 0 0", "v 1 0 0", "v 0 1 0", "v 0 0 1", "f 1 3 2", "f 1 2 4", "f 1 4 3", "f 2 3 4"].join("\n"));
    expect(parsed.triangleCount).toBe(4);
    expect(parsed.unit).toBe("mm");
    expect([...parsed.mesh.positions.slice(0, 3)]).toEqual([0, 0, 0]);
    expect([...parsed.mesh.indices]).toEqual([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]);
  });

  it("多边形面按扇形三角化（quad → 2 三角形）", () => {
    const parsed = parseObj(["v 0 0 0", "v 1 0 0", "v 1 1 0", "v 0 1 0", "f 1 2 3 4"].join("\n"));
    expect(parsed.triangleCount).toBe(2);
    expect([...parsed.mesh.indices]).toEqual([0, 1, 2, 0, 2, 3]);
  });

  it("五边形面 → 3 个三角形", () => {
    const text = ["v 0 0 0", "v 1 0 0", "v 1 1 0", "v 0.5 1.5 0", "v 0 1 0", "f 1 2 3 4 5"].join("\n");
    expect(parseObj(text).triangleCount).toBe(3);
  });

  it("负索引（相对当前顶点表末尾）", () => {
    const parsed = parseObj(["v 0 0 0", "v 1 0 0", "v 0 1 0", "f -3 -2 -1"].join("\n"));
    expect([...parsed.mesh.indices]).toEqual([0, 1, 2]);
  });

  it("v/vt 与 v//vn 形式取顶点索引；vn/vt 行被忽略", () => {
    const text = [
      "v 0 0 0",
      "v 1 0 0",
      "v 0 1 0",
      "vt 0 0",
      "vt 1 0",
      "vn 0 0 1",
      "f 1/1 2/2 3/1",
      "f 1//1 2//1 3//1",
    ].join("\n");
    const parsed = parseObj(text);
    expect(parsed.triangleCount).toBe(2);
    expect([...parsed.mesh.indices]).toEqual([0, 1, 2, 0, 1, 2]);
  });

  it("忽略无关行：g/s/usemtl/mtllib/注释", () => {
    const text = [
      "# comment",
      "mtllib scene.mtl",
      "g group1",
      "s off",
      "usemtl material",
      "v 0 0 0",
      "v 1 0 0",
      "v 0 1 0",
      "f 1 2 3",
    ].join("\n");
    expect(parseObj(text).triangleCount).toBe(1);
  });

  it("无 f 行 → 0 三角形（结构合法）", () => {
    const parsed = parseObj("v 0 0 0\nv 1 0 0\n");
    expect(parsed.triangleCount).toBe(0);
    expect(parsed.mesh.indices).toHaveLength(0);
  });

  it("f 少于 3 个顶点 → MESH_PARSE_FAILED", () => {
    const failure = captureFailure(() => parseObj("v 0 0 0\nv 1 0 0\nf 1 2\n"));
    expect(failure.code).toBe("MESH_PARSE_FAILED");
    expect(failure.category).toBe("permanent");
    expect(failure.retryable).toBe(false);
  });

  it("索引越界（正索引超出已声明的 v 数）→ MESH_PARSE_FAILED", () => {
    expect(captureFailure(() => parseObj("v 0 0 0\nv 1 0 0\nf 1 2 3\n")).code).toBe("MESH_PARSE_FAILED");
  });

  it("负索引越界 → MESH_PARSE_FAILED", () => {
    expect(captureFailure(() => parseObj("v 0 0 0\nv 1 0 0\nv 0 1 0\nf -1 -2 -9\n")).code).toBe("MESH_PARSE_FAILED");
  });

  it("v 坐标非数字 → MESH_PARSE_FAILED", () => {
    expect(captureFailure(() => parseObj("v x y z\n")).code).toBe("MESH_PARSE_FAILED");
  });

  it("CRLF 与 BOM 容忍", () => {
    const text = "\uFEFFv 0 0 0\r\nv 1 0 0\r\nv 0 1 0\r\nf 1 2 3\r\n";
    expect(parseObj(text).triangleCount).toBe(1);
  });
});

function captureFailure(run: () => unknown): CapabilityFailure {
  try {
    run();
  } catch (error) {
    if (error instanceof CapabilityFailure) return error;
    throw error;
  }
  throw new Error("expected CapabilityFailure to be thrown");
}
