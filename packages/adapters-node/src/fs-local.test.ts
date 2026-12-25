import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalFilesystemPort } from "./fs-local.js";

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "adapters-node-fs-"));
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(join(root, "..dir-name"), { recursive: true }); // 名字以 .. 开头的合法目录
  writeFileSync(join(root, "a.txt"), "alpha", "utf8");
  writeFileSync(join(root, "sub", "b.txt"), "beta", "utf8");
  writeFileSync(join(root, "..dir-name", "c.txt"), "gamma", "utf8");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("LocalFilesystemPort", () => {
  it("正常读：readFile / readDir / stat 往返", async () => {
    const fs = new LocalFilesystemPort().createScope([root], "read");
    const bytes = await fs.readFile(join(root, "a.txt"));
    expect(new TextDecoder().decode(bytes)).toBe("alpha");

    const entries = await fs.readDir(join(root, "sub"));
    expect(entries).toEqual(["b.txt"]);

    const fileStat = await fs.stat(join(root, "a.txt"));
    expect(fileStat.isDirectory).toBe(false);
    expect(fileStat.size).toBe(5);
    expect(typeof fileStat.mtimeMs).toBe("number");

    const dirStat = await fs.stat(root);
    expect(dirStat.isDirectory).toBe(true);
  });

  it("root 归一化：带尾分隔符 / 内嵌 .. 的 root 仍可用", async () => {
    const fs = new LocalFilesystemPort().createScope([join(root, "sub", "..") + "/"], "read");
    const bytes = await fs.readFile(join(root, "sub", "b.txt"));
    expect(new TextDecoder().decode(bytes)).toBe("beta");
    expect(fs.roots[0]).toBe(root); // 已被 resolve 规范化
  });

  it("相对路径按进程 cwd 解析，root 外被拒", async () => {
    const fs = new LocalFilesystemPort().createScope([root], "read");
    // vitest 的 cwd 是仓库根，不在 tmp root 内 → 拒绝
    await expect(fs.readFile("a.txt")).rejects.toThrow(/escapes scope roots/);
  });

  it("`../` 逃逸被拒绝", async () => {
    const fs = new LocalFilesystemPort().createScope([join(root, "sub")], "read");
    expect(fs.roots[0]).toBe(join(root, "sub"));
    await expect(fs.readFile(join(root, "sub", "..", "a.txt"))).rejects.toThrow(/escapes scope roots/);
    await expect(fs.readFile("../a.txt")).rejects.toThrow(/escapes scope roots/);
    await expect(fs.readDir(join(root))).rejects.toThrow(/escapes scope roots/);
    await expect(fs.stat(join(root, "sub", "..", "..", ".."))).rejects.toThrow(/escapes scope roots/);
  });

  it("root 外绝对路径被拒绝", async () => {
    const fs = new LocalFilesystemPort().createScope([join(root, "sub")], "read");
    await expect(fs.readFile(join(tmpdir(), "totally-outside.txt"))).rejects.toThrow(/escapes scope roots/);
    await expect(fs.readDir(root)).rejects.toThrow(/escapes scope roots/);
  });

  it("多 root：任一 root 内的路径均可读；两者之外被拒", async () => {
    const other = mkdtempSync(join(tmpdir(), "adapters-node-fs2-"));
    try {
      writeFileSync(join(other, "d.txt"), "delta", "utf8");
      const fs = new LocalFilesystemPort().createScope([join(root, "sub"), other], "read");
      expect(new TextDecoder().decode(await fs.readFile(join(root, "sub", "b.txt")))).toBe("beta");
      expect(new TextDecoder().decode(await fs.readFile(join(other, "d.txt")))).toBe("delta");
      await expect(fs.readFile(root + "/a.txt")).rejects.toThrow(/escapes scope roots/);
      expect(fs.roots).toHaveLength(2);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("名字以 .. 开头的子目录不被误判为逃逸", async () => {
    const fs = new LocalFilesystemPort().createScope([root], "read");
    const bytes = await fs.readFile(join(root, "..dir-name", "c.txt"));
    expect(new TextDecoder().decode(bytes)).toBe("gamma");
  });

  it("符号链接 / Windows junction 逃逸被 realpath 围栏拒绝", async () => {
    const outside = mkdtempSync(join(tmpdir(), "adapters-node-outside-"));
    const link = join(root, "linked-outside");
    try {
      writeFileSync(join(outside, "secret.txt"), "secret", "utf8");
      symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      const fs = new LocalFilesystemPort().createScope([root], "read");
      await expect(fs.readFile(join(link, "secret.txt"))).rejects.toThrow(/escapes scope roots|resolves outside/);
      await expect(fs.readDir(link)).rejects.toThrow(/escapes scope roots|resolves outside/);
      // 正常 root 内文件仍可读
      expect(new TextDecoder().decode(await fs.readFile(join(root, "a.txt")))).toBe("alpha");
    } finally {
      if (process.platform === "win32") {
        try { rmdirSync(link); } catch { /* ignore */ }
      } else {
        try { unlinkSync(link); } catch { /* ignore */ }
      }
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("空 root 列表在 createScope 即抛错", () => {
    expect(() => new LocalFilesystemPort().createScope([], "read")).toThrow(/at least one root/);
  });

  it("mode 字段按契约保留", () => {
    expect(new LocalFilesystemPort().createScope([root], "read").mode).toBe("read");
    expect(new LocalFilesystemPort().createScope([root], "read-write").mode).toBe("read-write");
  });
});
