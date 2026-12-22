/**
 * CapabilityRegistry 实现（规范 §6.2）。
 * 同 id 多版本共存；get 返回区间内最高版本（区间缺省 = 全区间最高）。
 *
 * 版本区间语义（内核定义，报告已注明）：
 *   "*"            任意版本
 *   "1.2.3"        精确版本
 *   "^1.2.3"       >=1.2.3 且 <2.0.0（主版本不变）
 *   "~1.2.3"       >=1.2.3 且 <1.3.0（次版本不变）
 *   "1.x" / "1.x.x"  >=1.0.0 且 <2.0.0；"1.2.x" → >=1.2.0 且 <1.3.0
 */
import type {
  CapabilityBinding,
  CapabilityDescriptor,
  CapabilityFilter,
  CapabilityRegistry,
} from "@agent-platform/contracts";

export class VersionRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VersionRangeError";
  }
}

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemVer(version: string): SemVer {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (m === null) {
    throw new VersionRangeError(`invalid semver version: "${version}"`);
  }
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function matchesVersionRange(version: string, range: string): boolean {
  const v = parseSemVer(version);
  const r = range.trim();
  if (r === "*" || r === "") return true;
  if (r.startsWith("^")) {
    const base = parseSemVer(r.slice(1));
    return v.major === base.major && compareSemVer(v, base) >= 0;
  }
  if (r.startsWith("~")) {
    const base = parseSemVer(r.slice(1));
    return (
      v.major === base.major &&
      v.minor === base.minor &&
      compareSemVer(v, base) >= 0
    );
  }
  let m = /^(\d+)\.x(\.x)?$/.exec(r);
  if (m !== null) return v.major === Number(m[1]);
  m = /^(\d+)\.(\d+)\.x$/.exec(r);
  if (m !== null) return v.major === Number(m[1]) && v.minor === Number(m[2]);
  const base = parseSemVer(r); // 精确版本
  return compareSemVer(v, base) === 0;
}

export class CapabilityRegistryImpl implements CapabilityRegistry {
  /** id → 该 id 的全部版本，按版本号降序（index 0 = 最高） */
  private readonly byId = new Map<string, CapabilityBinding[]>();

  register(binding: CapabilityBinding): void {
    const descriptor = binding.descriptor;
    if (!descriptor || typeof descriptor.id !== "string" || descriptor.id === "") {
      throw new Error("registry.register: binding.descriptor.id is required");
    }
    parseSemVer(descriptor.version); // 版本必须可解析
    const list = this.byId.get(descriptor.id) ?? [];
    if (list.some((b) => b.descriptor.version === descriptor.version)) {
      throw new Error(
        `capability already registered: ${descriptor.id}@${descriptor.version}`,
      );
    }
    list.push(binding);
    list.sort((a, b) => compareSemVer(parseSemVer(b.descriptor.version), parseSemVer(a.descriptor.version)));
    this.byId.set(descriptor.id, list);
  }

  get(id: string, versionRange?: string): CapabilityBinding | undefined {
    const list = this.byId.get(id);
    if (list === undefined || list.length === 0) return undefined;
    if (versionRange === undefined || versionRange === "*") return list[0];
    const matching = list.filter((b) => matchesVersionRange(b.descriptor.version, versionRange));
    return matching[0]; // 区间内最高版本
  }

  list(filter?: CapabilityFilter): CapabilityDescriptor[] {
    const out: CapabilityDescriptor[] = [];
    for (const list of this.byId.values()) {
      for (const binding of list) {
        if (filter?.domain !== undefined && binding.descriptor.domain !== filter.domain) continue;
        if (filter?.stability !== undefined && binding.descriptor.stability !== filter.stability) continue;
        out.push(binding.descriptor);
      }
    }
    return out;
  }
}
