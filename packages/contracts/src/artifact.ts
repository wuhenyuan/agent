/**
 * Artifact Reference —— 大产物引用（规范 §6.1 / D14）。
 * 大型网格数据跨进程只传引用，二进制不经过 JSON 序列化 / IPC 载荷传输。
 */

export interface ArtifactMeta {
  byteSize: number;
  mediaType: string;
  checksum?: string;
}

export interface ArtifactRef {
  /** ScopedStorage 键 */
  storageKey: string;
  meta: ArtifactMeta;
}
