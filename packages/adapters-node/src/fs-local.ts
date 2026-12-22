/**
 * FilesystemPort 的本地实现（规范 §7）。
 * 范围化文件访问：root 在构造时 resolve+规范化钉死；每次访问先 path.resolve 再校验
 * 落在任一 root 内——拒绝 `..` 逃逸、拒绝 root 外绝对路径（§6.8 G3 的底层保证；
 * 每次 open 过 Policy 由内核在委托前完成）。
 *
 * V1 契约只有读方法（readFile/readDir/stat），mode 字段按契约保留；
 * "read" 模式下仅提供读方法，与契约一致。
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { FileStat, FilesystemPort, ScopedFileSystem } from "@agent-platform/contracts";

/** rel 为空串 → resolved 即 root 本身；".." 开头（严格匹配 ".." 或 "..<sep>"，避免误伤 "..foo" 类目录名）或绝对 → root 外 */
function isInsideRoot(root: string, resolved: string): boolean {
  const rel = relative(root, resolved);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return !(rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../"));
}

export class LocalScopedFileSystem implements ScopedFileSystem {
  readonly roots: readonly string[];
  readonly mode: "read" | "read-write";

  constructor(roots: readonly string[], mode: "read" | "read-write") {
    if (roots.length === 0) {
      throw new Error("LocalFilesystemPort.createScope: at least one root is required");
    }
    // root 本身先 resolve+规范化（展开 "." / ".." 段、去掉尾部分隔符）
    this.roots = roots.map((root) => resolve(root));
    this.mode = mode;
  }

  async readFile(target: string): Promise<Uint8Array> {
    return readFile(this.resolveWithin(target));
  }

  async readDir(target: string): Promise<string[]> {
    return readdir(this.resolveWithin(target));
  }

  async stat(target: string): Promise<FileStat> {
    const s = await stat(this.resolveWithin(target));
    return { size: s.size, mtimeMs: s.mtimeMs, isDirectory: s.isDirectory() };
  }

  /** 解析并校验：结果必须落在任一 root 内，否则 throw */
  private resolveWithin(target: string): string {
    const resolved = resolve(target);
    for (const root of this.roots) {
      if (isInsideRoot(root, resolved)) return resolved;
    }
    throw new Error(
      `filesystem scope: path "${target}" escapes scope roots [${this.roots.join(", ")}]`,
    );
  }
}

export class LocalFilesystemPort implements FilesystemPort {
  createScope(roots: readonly string[], mode: "read" | "read-write"): ScopedFileSystem {
    return new LocalScopedFileSystem(roots, mode);
  }
}
