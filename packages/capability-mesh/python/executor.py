"""Agent Platform Python stdio 执行器 —— worker-entry.ts 的 Python 镜像。

协议（规范 §7.1 IpcEnvelope，一行一个 JSON）：
  host → executor: hello / invoke / cancel / bye
  executor → host: hello / progress / event / result / error

生命周期：
  - hello 握手（protocolVersion 主版本不一致 → error + exit(1)，§7.1）；
  - invoke → 按 capabilityId 派发到本目录 capabilities 注册表 → result 信封；
  - cancel 帧在帧间隙生效（V1 简化：帧内检测不可中断，超时由内核 force kill 兜底）；
  - fsRoots 只读围栏：路径必须落在某个 root 内才可读（内核已在派发前过 Policy，G1/G3 域）。

用法：python executor.py [--meshfix-src <path>]
  --meshfix-src：meshfix 产品包源码路径（D:\\code\\meshFIxer\\meshfix\\src），
  注入 sys.path 供能力延迟导入；缺省读环境变量 AP_MESHFIX_SRC；都没有则能力按
  unknown("python_deps_missing") 诚实降级（规范 §6.6：unknown 是一等结果）。
"""
from __future__ import annotations

import json
import os
import sys
from typing import Any, Callable

IPC_PROTOCOL_VERSION = "1"
PROTOCOL_VERSION_MISMATCH = "PROTOCOL_VERSION_MISMATCH"

# 能力注册表：capabilityId → execute(input, ctx) -> result dict
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from capabilities import CAPABILITIES  # noqa: E402


class Ctx:
    """最小 CapabilityContext 镜像（与 worker-entry.ts 口径一致）。"""

    def __init__(self, invoke: dict, reply: Callable[[str, Any], None]):
        self.run_id = invoke.get("runId", "")
        self.node_id = invoke.get("nodeId", "")
        self.fs_roots: list[str] = list(invoke.get("fsRoots") or [])
        self._reply = reply
        self._cancelled = False
        self._storage: dict[str, Any] = {}
        self.signal = self  # 提供 .aborted 属性的轻量替身

    # -- signal 替身 --
    @property
    def aborted(self) -> bool:
        return self._cancelled

    def abort(self) -> None:
        self._cancelled = True

    # -- 进度 / 领域事件 --
    def report_progress(self, percent: int | None = None, message: str | None = None) -> None:
        payload: dict[str, Any] = {}
        if percent is not None:
            payload["percent"] = percent
        if message is not None:
            payload["message"] = message
        self._reply("progress", payload)

    def emit(self, event_type: str, payload: Any) -> None:
        self._reply("event", {"type": event_type, "payload": payload})

    # -- 只读围栏文件访问（根目录钉死；内核已在派发前过 Policy） --
    def assert_in_scope(self, path: str) -> None:
        """仅做包含性检查（不打开文件）；文件不存在等 OSError 交由能力侧按 unknown 降级。"""
        real = os.path.realpath(path)
        for root in self.fs_roots:
            root_real = os.path.realpath(root)
            if real == root_real or real.startswith(root_real.rstrip("\\/") + os.sep):
                return
        raise PermissionError(f"fs fence: '{path}' outside scoped roots {self.fs_roots}")

    def open_in_scope(self, path: str, mode: str = "rb"):
        if mode not in ("rb", "r"):
            raise PermissionError(f"fs fence: mode '{mode}' denied (read-only scope)")
        self.assert_in_scope(path)
        return open(os.path.realpath(path), mode)

    # -- 运行级存储（同进程内存；大产物 V1 不经 Python 通道回传） --
    def put_object(self, key: str, value: Any) -> None:
        self._storage[key] = value

    def get_object(self, key: str) -> Any:
        return self._storage.get(key)


def _write(envelope: dict) -> None:
    sys.stdout.write(json.dumps(envelope, ensure_ascii=False, default=str) + "\n")
    sys.stdout.flush()


def make_reply(request: dict) -> Callable[[str, Any], None]:
    request_id = request.get("requestId", "")

    def reply(kind: str, payload: Any) -> None:
        _write({
            "protocolVersion": IPC_PROTOCOL_VERSION,
            "kind": kind,
            "requestId": request_id,
            "payload": payload,
        })

    return reply


def crashed_result(err: BaseException) -> dict:
    return {
        "status": "failed",
        "error": {
            "code": "EXECUTOR_CRASHED",
            "category": "resource",
            "retryable": True,
            "message": f"{type(err).__name__}: {err}",
        },
    }


def handle_invoke(request: dict, invoke: dict, pending_cancel: list[bool]) -> None:
    reply = make_reply(request)
    capability_id = invoke.get("capabilityId", "")
    fn = CAPABILITIES.get(capability_id)
    if fn is None:
        reply("result", {
            "status": "failed",
            "error": {
                "code": "CAPABILITY_MISMATCH",
                "category": "permanent",
                "retryable": False,
                "message": f"python executor has no capability '{capability_id}'",
            },
        })
        return
    ctx = Ctx(invoke, reply)
    if pending_cancel[0]:
        ctx.abort()
    try:
        result = fn(invoke.get("input"), ctx)
        facts = result.get("facts") if isinstance(result, dict) else None
        payload = {
            "status": result.get("status", "succeeded"),
            "output": result.get("output"),
            "facts": facts or [],
        }
        if result.get("status") == "unknown":
            payload["reason"] = result.get("reason", "")
            if result.get("partial") is not None:
                payload["partial"] = result["partial"]
        if result.get("status") == "failed":
            payload["error"] = result.get("error")
        reply("result", payload)
    except BaseException as err:  # noqa: BLE001 —— 任何崩溃都必须类型化回传（§6.4 禁止裸抛）
        reply("result", crashed_result(err))


def main() -> int:
    # 协议通道强制 UTF-8（Windows 管道缺省跟随 locale 编码，中文进度帧会乱码）
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")
    meshfix_src = None
    argv = sys.argv[1:]
    for i, a in enumerate(argv):
        if a == "--meshfix-src" and i + 1 < len(argv):
            meshfix_src = argv[i + 1]
    # 显式 --meshfix-src 参数优先于环境变量
    if meshfix_src:
        os.environ["AP_MESHFIX_SRC"] = meshfix_src
    elif "AP_MESHFIX_SRC" not in os.environ:
        os.environ["AP_MESHFIX_SRC"] = ""

    hello_done = False
    pending_cancel = [False]
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            envelope = json.loads(line)
        except json.JSONDecodeError as err:
            _write({
                "protocolVersion": IPC_PROTOCOL_VERSION,
                "kind": "error",
                "requestId": "",
                "payload": {"code": "BAD_FRAME", "message": str(err)},
            })
            continue

        kind = envelope.get("kind")
        if kind == "bye":
            break
        if kind == "hello":
            if str(envelope.get("protocolVersion", "")).split(".")[0] != IPC_PROTOCOL_VERSION:
                _write({
                    "protocolVersion": IPC_PROTOCOL_VERSION,
                    "kind": "error",
                    "requestId": envelope.get("requestId", ""),
                    "payload": {"code": PROTOCOL_VERSION_MISMATCH, "message": "major version mismatch"},
                })
                return 1
            hello_done = True
            _write({
                "protocolVersion": IPC_PROTOCOL_VERSION,
                "kind": "hello",
                "requestId": envelope.get("requestId", ""),
                "payload": {"role": "executor"},
            })
            continue
        if not hello_done:
            _write({
                "protocolVersion": IPC_PROTOCOL_VERSION,
                "kind": "error",
                "requestId": envelope.get("requestId", ""),
                "payload": {"code": PROTOCOL_VERSION_MISMATCH, "message": "invoke before hello"},
            })
            return 1
        if kind == "cancel":
            pending_cancel[0] = True
            continue
        if kind == "invoke":
            handle_invoke(envelope, envelope.get("payload") or {}, pending_cancel)
            pending_cancel[0] = False
            continue
    return 0


if __name__ == "__main__":
    sys.exit(main())
