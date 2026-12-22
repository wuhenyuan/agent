/**
 * 内核内置的运行级存储（CapabilityContext.storage）：内存实现。
 * 真实产物存储由组合根/适配器提供；内核内置内存版保证任何能力都拿得到一个可用句柄（D14 的引用语义在此仅作占位）。
 */
import type { ArtifactMeta, ArtifactRef, ScopedStorage } from "@agent-platform/contracts";

export class InMemoryScopedStorage implements ScopedStorage {
  private readonly objects = new Map<string, unknown>();
  private readonly blobs = new Map<string, { data: Uint8Array; meta: ArtifactMeta }>();

  async put(key: string, data: Uint8Array, meta: ArtifactMeta): Promise<ArtifactRef> {
    this.blobs.set(key, { data, meta });
    return { storageKey: key, meta };
  }

  async get(ref: ArtifactRef): Promise<Uint8Array> {
    const blob = this.blobs.get(ref.storageKey);
    if (blob === undefined) {
      throw new Error(`artifact not found in scoped storage: ${ref.storageKey}`);
    }
    return blob.data;
  }

  putObject(key: string, value: unknown): void {
    this.objects.set(key, value);
  }

  getObject<T = unknown>(key: string): T | undefined {
    return this.objects.get(key) as T | undefined;
  }
}
