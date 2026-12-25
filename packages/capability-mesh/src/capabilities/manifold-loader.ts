/**
 * manifold-3d 装载器。
 * 纪律（任务简报 / D16）：manifold-3d 只能 dynamic import，禁止顶层静态 import；
 * 模块缺失/初始化失败 → 返回 undefined，由调用方落 unknown(reason="manifold_3d_unavailable")。
 *
 * 用变量化 specifier 让编译期不硬依赖可选依赖是否安装；运行时由 Node 原生解析。
 * 测试可用 setManifoldLoaderForTests 注入假装载器（成功/失败两条分支都可覆盖）。
 */

/** manifold-3d 的最小使用面（只声明本包用到的 API） */
export interface WasmMesh {
  numProp: number;
  vertProperties: Float32Array;
  triVerts: Uint32Array;
}

export interface WasmManifold {
  volume(): number;
  genus(): number;
  numTri(): number;
  isEmpty(): boolean;
  boundingBox(): { min: number[]; max: number[] };
  translate(v: number[]): WasmManifold;
  delete(): void;
}

export interface WasmManifoldStatic {
  new (mesh: WasmMesh): WasmManifold;
  cube(size: number, center?: boolean): WasmManifold;
  difference(a: WasmManifold, b: WasmManifold): WasmManifold;
}

export interface ManifoldModule {
  Manifold: WasmManifoldStatic;
  Mesh: new (options: { numProp: number; vertProperties: Float32Array; triVerts: Uint32Array }) => WasmMesh;
  setup(): void;
  version(): number[];
}

export type ManifoldLoader = () => Promise<ManifoldModule | undefined>;

let testOverride: ManifoldLoader | undefined;

/** 仅测试使用：注入后所有装载走 override；传 undefined 恢复默认装载 */
export function setManifoldLoaderForTests(loader: ManifoldLoader | undefined): void {
  testOverride = loader;
}

let cachedModule: ManifoldModule | undefined;
let pendingLoad: Promise<ManifoldModule | undefined> | undefined;

export async function loadManifoldModule(): Promise<ManifoldModule | undefined> {
  if (testOverride) return testOverride();
  if (cachedModule) return cachedModule;
  // 只缓存成功结果：失败（缺失/初始化异常）允许后续调用再次尝试
  pendingLoad ??= loadDefault();
  try {
    const loaded = await pendingLoad;
    if (loaded) cachedModule = loaded;
    return loaded;
  } finally {
    // 无论成功与否都清空 in-flight promise；成功结果已进 cachedModule
    pendingLoad = undefined;
  }
}

async function loadDefault(): Promise<ManifoldModule | undefined> {
  try {
    const specifier = "manifold-3d";
    const mod = (await import(specifier)) as { default?: () => Promise<ManifoldModule> };
    const factory = mod.default;
    if (typeof factory !== "function") return undefined;
    const wasm = await factory();
    wasm.setup();
    return wasm;
  } catch {
    // 模块缺失 / wasm 初始化失败 → 一律视为不可用（unknown 语义）
    return undefined;
  }
}

/** 由三角形 soup 组 Manifold 的 Mesh 输入（Float64 → Float32 转换） */
export function toWasmMesh(
  MeshCtor: ManifoldModule["Mesh"],
  mesh: { positions: Float64Array; indices: Uint32Array },
): WasmMesh {
  return new MeshCtor({
    numProp: 3,
    vertProperties: Float32Array.from(mesh.positions),
    triVerts: Uint32Array.from(mesh.indices),
  });
}
