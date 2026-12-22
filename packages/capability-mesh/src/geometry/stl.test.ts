import { describe, expect, it } from "vitest";
import { CapabilityFailure } from "../errors.js";
import {
  isBinaryStl,
  parseAsciiStl,
  parseBinaryStl,
  parseStl,
} from "./stl.js";
import { CUBE_TRIANGLES, stlAsciiText, stlBinaryBytes } from "../testing/fixtures.js";

const textEncoder = new TextEncoder();

describe("STL 嗅探", () => {
  it("自洽二进制 → binary（84 + 50×count == 文件长度）", () => {
    const bytes = stlBinaryBytes(CUBE_TRIANGLES);
    expect(isBinaryStl(bytes)).toBe(true);
    const parsed = parseStl(bytes);
    expect(parsed.format).toBe("binary");
    expect(parsed.triangleCount).toBe(12);
    expect(parsed.unit).toBe("mm");
  });

  it("ASCII（solid 开头 + facet）→ ascii", () => {
    const bytes = textEncoder.encode(stlAsciiText(CUBE_TRIANGLES));
    expect(isBinaryStl(bytes)).toBe(false);
    const parsed = parseStl(bytes);
    expect(parsed.format).toBe("ascii");
    expect(parsed.triangleCount).toBe(12);
  });

  it("头部以 solid 开头的二进制 STL 仍判 binary（84 字节嗅探优先）", () => {
    const bytes = stlBinaryBytes(CUBE_TRIANGLES, "solid misleading binary header");
    expect(isBinaryStl(bytes)).toBe(true);
    expect(parseStl(bytes).format).toBe("binary");
  });

  it("长度不自洽且非 solid 开头 → MESH_PARSE_FAILED(permanent, 不可重试)", () => {
    const truncated = stlBinaryBytes(CUBE_TRIANGLES).slice(0, 200); // 截断：长度不自洽
    const failure = captureFailure(() => parseStl(truncated));
    expect(failure.code).toBe("MESH_PARSE_FAILED");
    expect(failure.category).toBe("permanent");
    expect(failure.retryable).toBe(false);
  });

  it("solid 开头但无 facet（截断二进制伪 ASCII）→ MESH_PARSE_FAILED", () => {
    const bytes = stlBinaryBytes(CUBE_TRIANGLES, "solid x");
    const truncated = bytes.slice(0, 123); // 破坏长度自洽
    const failure = captureFailure(() => parseStl(truncated));
    expect(failure.code).toBe("MESH_PARSE_FAILED");
  });

  it("空输入 → MESH_PARSE_FAILED", () => {
    expect(captureFailure(() => parseStl(new Uint8Array(0))).code).toBe("MESH_PARSE_FAILED");
  });
});

describe("STL binary 解析", () => {
  it("三角形 soup：positions 展开、indices 顺序编号", () => {
    const parsed = parseBinaryStl(stlBinaryBytes(CUBE_TRIANGLES));
    expect(parsed.mesh.positions).toHaveLength(12 * 9);
    expect(parsed.mesh.indices).toEqual(Uint32Array.from({ length: 36 }, (_v, i) => i));
    expect(parsed.triangleCount).toBe(12);
  });

  it("count=0 的合法空网格", () => {
    const parsed = parseBinaryStl(stlBinaryBytes([]));
    expect(parsed.triangleCount).toBe(0);
    expect(parsed.mesh.positions).toHaveLength(0);
  });

  it("截断 → MESH_PARSE_FAILED", () => {
    const bytes = stlBinaryBytes(CUBE_TRIANGLES).slice(0, 150);
    expect(captureFailure(() => parseBinaryStl(bytes)).code).toBe("MESH_PARSE_FAILED");
  });
});

describe("STL ASCII 解析", () => {
  it("大小写不敏感 + 空行 + 注释式杂行容忍", () => {
    const text = [
      "SOLID upper",
      "",
      "FACET NORMAL 0 0 1",
      "OUTER LOOP",
      "vertex 0 0 0",
      "vertex 1 0 0",
      "vertex 0 1 0",
      "ENDLOOP",
      "ENDFACET",
      "",
      "ENDSOLID upper",
    ].join("\n");
    const parsed = parseAsciiStl(text);
    expect(parsed.format).toBe("ascii");
    expect(parsed.triangleCount).toBe(1);
    expect([...parsed.mesh.positions]).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  it("facet 含 2 个 vertex → MESH_PARSE_FAILED", () => {
    const text = ["solid x", "facet normal 0 0 1", "outer loop", "vertex 0 0 0", "vertex 1 0 0", "endloop", "endfacet", "endsolid x"].join("\n");
    expect(captureFailure(() => parseAsciiStl(text)).code).toBe("MESH_PARSE_FAILED");
  });

  it("facet 未闭合 → MESH_PARSE_FAILED", () => {
    const text = ["solid x", "facet normal 0 0 1", "outer loop", "vertex 0 0 0", "vertex 1 0 0", "vertex 0 1 0", "endloop", "endsolid x"].join("\n");
    expect(captureFailure(() => parseAsciiStl(text)).code).toBe("MESH_PARSE_FAILED");
  });

  it("vertex 在 facet 外 → MESH_PARSE_FAILED", () => {
    const text = ["solid x", "vertex 0 0 0", "endsolid x"].join("\n");
    expect(captureFailure(() => parseAsciiStl(text)).code).toBe("MESH_PARSE_FAILED");
  });

  it("vertex 坐标非数字 → MESH_PARSE_FAILED", () => {
    const text = ["solid x", "facet normal 0 0 1", "outer loop", "vertex a b c", "vertex 1 0 0", "vertex 0 1 0", "endloop", "endfacet", "endsolid x"].join("\n");
    expect(captureFailure(() => parseAsciiStl(text)).code).toBe("MESH_PARSE_FAILED");
  });

  it("与 binary 往返一致的网格（同一合成输入）", () => {
    const fromAscii = parseAsciiStl(stlAsciiText(CUBE_TRIANGLES));
    const fromBinary = parseBinaryStl(stlBinaryBytes(CUBE_TRIANGLES));
    // float32 精度：坐标都是整数，往返应完全一致
    expect([...fromAscii.mesh.positions]).toEqual([...fromBinary.mesh.positions]);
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
