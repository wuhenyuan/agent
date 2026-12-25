import { afterAll, afterEach, describe, expect, it } from "vitest";
import { meshManifoldImportTestExecutor } from "./manifold-import.js";
import { meshBooleanDifferenceTestExecutor } from "./boolean-diff.js";
import { setManifoldLoaderForTests } from "./manifold-loader.js";
import type { ManifoldModule } from "./manifold-loader.js";
import { InMemoryFs, makeFakeContext } from "../testing/fake-ctx.js";
import {
  CUBE_TRIANGLES,
  OPEN_CUBE_TRIANGLES,
  OPEN_TETRAHEDRON_TRIANGLES,
  stlBinaryBytes,
} from "../testing/fixtures.js";

const CUBE = "/data/cube.stl";
const OPEN_CUBE = "/data/open-cube.stl";
const OPEN_TET = "/data/open-tet.stl";

function contextWith() {
  return makeFakeContext({
    fs: new InMemoryFs(
      {
        [CUBE]: stlBinaryBytes(CUBE_TRIANGLES),
        [OPEN_CUBE]: stlBinaryBytes(OPEN_CUBE_TRIANGLES),
        [OPEN_TET]: stlBinaryBytes(OPEN_TETRAHEDRON_TRIANGLES),
      },
      ["/data"],
    ),
  });
}

afterEach(() => setManifoldLoaderForTests(undefined));
afterAll(() => setManifoldLoaderForTests(undefined));

describe("mesh.manifold.import_test", () => {
  it("水密立方体 → imported=true，volume≈1，genus=0，triangleCountOut≥12", async () => {
    const result = await meshManifoldImportTestExecutor.execute({ modelPath: CUBE }, contextWith());

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output.imported).toBe(true);
    expect(result.output.triangleCountOut).toBeGreaterThanOrEqual(12);
    expect(Math.abs((result.output.volume ?? NaN) - 1)).toBeLessThan(1e-6);
    expect(result.output.genus).toBe(0);
    expect(result.facts[0]).toMatchObject({
      subject: CUBE,
      key: "manifold_import",
      value: { status: "succeeded", imported: true },
      evidence: { engine: "manifold-3d", capabilityVersion: "1.0.0" },
    });
  });

  it("非封闭网格（缺底面四面体）→ failed(MANIFOLD_IMPORT_FAILED, permanent) + 失败事件", async () => {
    const ctx = contextWith();
    const result = await meshManifoldImportTestExecutor.execute({ modelPath: OPEN_TET }, ctx);

    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("MANIFOLD_IMPORT_FAILED");
    expect(result.error.category).toBe("permanent");
    expect(result.error.retryable).toBe(false);
    expect(result.error.detail).toMatchObject({ errorStatus: "NotManifold" });
    // failed 结果不能携带 facts → 用结构化事件让内核落检测台账
    expect(ctx.events).toEqual([
      expect.objectContaining({
        type: "mesh.detection.failed",
        payload: expect.objectContaining({
          capabilityId: "mesh.manifold.import_test",
          subject: OPEN_TET,
          category: "permanent",
          errorStatus: "NotManifold",
        }),
      }),
    ]);
  });

  it("模块缺失（注入假装载器返回 undefined）→ unknown(manifold_3d_unavailable)", async () => {
    setManifoldLoaderForTests(async () => undefined);
    const result = await meshManifoldImportTestExecutor.execute({ modelPath: CUBE }, contextWith());

    expect(result.status).toBe("unknown");
    if (result.status !== "unknown") return;
    expect(result.reason).toBe("manifold_3d_unavailable");
    expect(result.facts[0]?.value).toEqual({ status: "unknown", reason: "manifold_3d_unavailable" });
  });

  it("假装载器成功路径（注入最小模块替身）→ 与真实模块同形结果", async () => {
    const fakeModule = makeFakeManifoldModule();
    setManifoldLoaderForTests(async () => fakeModule);
    const result = await meshManifoldImportTestExecutor.execute({ modelPath: CUBE }, contextWith());
    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output.imported).toBe(true);
    expect(result.output.triangleCountOut).toBe(12);
    expect(fakeModule.state.deleted).toBeGreaterThan(0);
  });

  it("真实模块确实可用（动态 import 不经顶层静态 import）", async () => {
    const { loadManifoldModule } = await import("./manifold-loader.js");
    const module = await loadManifoldModule();
    expect(module).toBeDefined();
    expect(module!.version().join(".")).toBe("4.0.0");
  });
});

describe("mesh.boolean.difference_test", () => {
  it("水密立方体 → success=true（差结果非空）", async () => {
    const result = await meshBooleanDifferenceTestExecutor.execute({ modelPath: CUBE }, contextWith());

    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output.success).toBe(true);
    expect(result.output.errorCategory).toBeUndefined();
    expect(result.facts[0]?.value).toEqual({ status: "succeeded", success: true });
  });

  it("非封闭网格 → success=false + errorCategory=permanent，事实 status=failed", async () => {
    const ctx = contextWith();
    const result = await meshBooleanDifferenceTestExecutor.execute({ modelPath: OPEN_CUBE }, ctx);

    // 测试本身跑完并得出确定性结论："布尔管线对该模型不可用"
    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output).toEqual({ success: false, errorCategory: "permanent" });
    expect(result.facts[0]?.value).toEqual({
      status: "failed",
      success: false,
      errorCategory: "permanent",
      stage: "import",
    });
    expect(ctx.events.some((e) => e.type === "mesh.detection.failed")).toBe(true);
  });

  it("模块缺失 → unknown(manifold_3d_unavailable)", async () => {
    setManifoldLoaderForTests(async () => undefined);
    const result = await meshBooleanDifferenceTestExecutor.execute({ modelPath: CUBE }, contextWith());
    expect(result.status).toBe("unknown");
    if (result.status !== "unknown") return;
    expect(result.reason).toBe("manifold_3d_unavailable");
    expect(result.facts[0]?.value).toMatchObject({ status: "unknown" });
  });

  it("文件不存在 → failed(MODEL_READ_FAILED)", async () => {
    const result = await meshBooleanDifferenceTestExecutor.execute({ modelPath: "/data/nope.stl" }, contextWith());
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.code).toBe("MODEL_READ_FAILED");
  });

  it("假装载器路径：cutter 为包围盒 1/8 且差结果非空 → success=true", async () => {
    const fakeModule = makeFakeManifoldModule();
    setManifoldLoaderForTests(async () => fakeModule);
    const result = await meshBooleanDifferenceTestExecutor.execute({ modelPath: CUBE }, contextWith());
    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.output.success).toBe(true);
    expect(fakeModule.state.lastDifferenceCutterSize).toBeCloseTo(1 / 8, 6);
    expect(fakeModule.state.lastDifferenceCenter).toEqual([0.5, 0.5, 0.5]);
  });
});

/** 最小 manifold 模块替身：验证注入路径与调用形态（cutter 尺寸/位置/清理） */
function makeFakeManifoldModule() {
  const state = {
    deleted: 0,
    lastDifferenceCutterSize: NaN,
    lastDifferenceCenter: [NaN, NaN, NaN] as number[],
  };
  class FakeManifold {
    private readonly tris: number;
    private readonly vol: number;
    constructor(meshLike: { triVerts: Uint32Array }) {
      this.tris = meshLike.triVerts.length / 3;
      this.vol = 1;
    }
    volume() {
      return this.vol;
    }
    genus() {
      return 0;
    }
    numTri() {
      return this.tris;
    }
    isEmpty() {
      return false;
    }
    boundingBox() {
      return { min: [0, 0, 0], max: [1, 1, 1] };
    }
    translate(v: number[]): FakeManifold {
      state.lastDifferenceCenter = [...v];
      return this;
    }
    delete() {
      state.deleted++;
    }
    static cube(size: number): FakeManifold {
      state.lastDifferenceCutterSize = size;
      return new FakeManifold({ triVerts: new Uint32Array(12 * 3) });
    }
    static difference(_a: FakeManifold, _b: FakeManifold): FakeManifold {
      return new FakeManifold({ triVerts: new Uint32Array(24 * 3) });
    }
  }
  const module: ManifoldModule = {
    Manifold: FakeManifold as unknown as ManifoldModule["Manifold"],
    Mesh: class {
      numProp = 3;
      vertProperties: Float32Array;
      triVerts: Uint32Array;
      constructor(options: { numProp: number; vertProperties: Float32Array; triVerts: Uint32Array }) {
        this.numProp = options.numProp;
        this.vertProperties = options.vertProperties;
        this.triVerts = options.triVerts;
      }
    } as unknown as ManifoldModule["Mesh"],
    setup: () => undefined,
    version: () => [4, 0, 0],
  };
  return Object.assign(module, { state }) as ManifoldModule & { state: typeof state };
}

describe("mesh.boolean.difference_test 资源类异常回归", () => {
  it("非 Manifold 异常（资源/崩溃）→ unknown 而非确定性 failed 事实", async () => {
    const module = {
      Manifold: class {
        constructor() {
          throw new Error("wasm memory exhausted");
        }
      },
      Mesh: class {
        numProp = 3;
        vertProperties = new Float32Array(0);
        triVerts = new Uint32Array(0);
      },
    } as unknown as ManifoldModule;
    setManifoldLoaderForTests(async () => module);
    const result = await meshBooleanDifferenceTestExecutor.execute({ modelPath: CUBE }, contextWith());
    expect(result.status).toBe("unknown");
    if (result.status !== "unknown") return;
    expect(result.reason).toContain("resource_error");
    expect(result.facts[0]?.value).toMatchObject({ status: "unknown" });
  });
});
