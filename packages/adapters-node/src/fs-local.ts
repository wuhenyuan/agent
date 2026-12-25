/**
 * FilesystemPort 的本地实现（规范 §7）。
 * 范围化文件访问：root 在构造时 resolve+规范化钉死；每次访问先 path.resolve 再校验
 * 落在任一 root 内——拒绝 `..` 逃逸、拒绝 root 外绝对路径（§6.8 G3 的底层保证；
 * 每次 open 过 Policy 由内核在委托前完成）。
 *
 * V1 契约只有读方法（readFile/readDir/stat），mode 字段按契约保留；
 * "read" 模式下仅提供读方法，与契约一致。
 */
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { FileStat, FilesystemPort, ScopedFileSystem } from "@agent-platform/contracts";

/** rel 为空串 → resolved 即 root 本身；".." 开头（严格匹配 ".." 或 "..<sep>"，避免误伤 "..foo" 类目录名）或绝对 → root 外 */
function isInsideRoot(root: string, resolved: string): boolean {
  const rel = relative(root, resolved);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return !(rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../"));
}

/** realpath 失败（通常是不存在）时，逐级向上解析已存在的祖先再拼回剩余段 */
async function realpathBestEffort(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    const parent = dirname(target);
    if (parent === target) return target;
    const realParent = await realpathBestEffort(parent);
    return resolve(realParent, basename(target));
  }
}

export class LocalScopedFileSystem implements ScopedFileSystem {
  readonly roots: readonly string[];
  readonly mode: "read" | "read-write";
  private realRootsPromise: Promise<string[]> | undefined;

  constructor(roots: readonly string[], mode: "read" | "read-write") {
    if (roots.length === 0) {
      throw new Error("LocalFilesystemPort.createScope: at least one root is required");
    }
    // root 本身先 resolve+规范化（展开 "." / ".." 段、去掉尾部分隔符）
    this.roots = roots.map((root) => resolve(root));
    this.mode = mode;
  }

  private realRoots(): Promise<string[]> {
    this.realRootsPromise ??= Promise.all(this.roots.map((root) => realpathBestEffort(root)));
    return this.realRootsPromise;
  }

  async readFile(target: string): Promise<Uint8Array> {
    return readFile(await this.resolveWithin(target));
  }

  async readDir(target: string): Promise<string[]> {
    return readdir(await this.resolveWithin(target));
  }

  async stat(target: string): Promise<FileStat> {
    const s = await stat(await this.resolveWithin(target));
    return { size: s.size, mtimeMs: s.mtimeMs, isDirectory: s.isDirectory() };
  }

  /**
   * 解析并校验：先词法 resolve 检查落在 root 内（拦 `..` / 根外绝对路径），
   * 再 realpath 解析符号链接 / Windows junction 后再次检查（防链接逃逸；与 Python 侧 realpath 口径一致）。
   */
  private async resolveWithin(target: string): Promise<string> {
    const resolved = resolve(target);
    if (!this.roots.some((root) => isInsideRoot(root, resolved))) {
      throw new Error(
        `filesystem scope: path "${target}" escapes scope roots [${this.roots.join(", ")}]`,
      );
    }
    const realResolved = await realpathBestEffort(resolved);
    const realRoots = await this.realRoots();
    if (!realRoots.some((root) => isInsideRoot(root, realResolved))) {
      throw new Error(
        `filesystem scope: path "${target}" resolves outside scope roots [${this.roots.join(", ")}]`,
      );
    }
    return realResolved;
  }
}

export class LocalFilesystemPort implements FilesystemPort {
  createScope(roots: readonly string[], mode: "read" | "read-write"): ScopedFileSystem {
    return new LocalScopedFileSystem(roots, mode);
  }
}
