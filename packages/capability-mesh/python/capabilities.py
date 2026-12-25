"""mesh.thinwall.inspect —— 薄壁检测能力（Python Binding，规范 §12.1 扩展）。

复用 meshFIxer 产品包的 M1 检测（Embree 面法线射线测"法线距离"三段混合：
D1 射线扫掠 → 可疑分类 C1/C2/C3 → 体素仲裁），实测 1M 面 ~3s / 1.4M 面 ~12s。
这是平台第一次经 Python Port 复用既有 Python 资产（规范 §7 Python Binding）。

降级纪律（§6.6 unknown 一等结果）：
  - meshfix 源码/依赖缺失 → unknown("python_deps_missing")；
  - 输入网格不可解析 → unknown("mesh_load_failed")；
  - 检测超时由内核超时机制兜底 → unknown("timeout")。
"""
from __future__ import annotations

import importlib
import os
import sys
from typing import Any

CAPABILITY_ID = "mesh.thinwall.inspect"


def _load_meshfix():
    """延迟导入 meshfix.detect；AP_MESHFIX_SRC 注入 sys.path。失败返回 (None, 原因)。"""
    src = os.environ.get("AP_MESHFIX_SRC", "")
    if src and os.path.isdir(src) and src not in sys.path:
        sys.path.insert(0, src)
    missing = []
    for mod in ("numpy", "trimesh", "embreex"):
        try:
            importlib.import_module(mod)
        except Exception as err:  # noqa: BLE001
            missing.append(f"{mod}: {err}")
    if missing:
        return None, "python_deps_missing: " + "; ".join(missing)
    try:
        detect = importlib.import_module("meshfix.detect")
        config = importlib.import_module("meshfix.config")
        return (detect, config), None
    except Exception as err:  # noqa: BLE001
        return None, f"python_deps_missing: meshfix import failed: {err}"


def execute(input: dict | None, ctx) -> dict:
    inp = input or {}
    model_path = inp.get("modelPath")
    if not isinstance(model_path, str) or model_path == "":
        return {
            "status": "failed",
            "error": {
                "code": "INPUT_INVALID",
                "category": "permanent",
                "retryable": False,
                "message": "modelPath (string) is required",
            },
            "facts": [],
        }
    threshold_mm = float(inp.get("thresholdMm", 0.5))
    sample_stride = int(inp.get("sampleStride", 7))

    loaded, reason = _load_meshfix()
    if loaded is None:
        return {"status": "unknown", "reason": reason, "facts": []}
    detect, config = loaded

    # 只读围栏：仅包含性检查（文件不存在由 trimesh.load 分支按 unknown 降级）
    try:
        ctx.assert_in_scope(model_path)
    except PermissionError as err:
        return {
            "status": "failed",
            "error": {
                "code": "FS_FENCE_DENIED",
                "category": "policy",
                "retryable": False,
                "message": str(err),
            },
            "facts": [],
        }

    import numpy as np  # noqa: PLC0415 —— 依赖确认后才能导入
    import trimesh  # noqa: PLC0415

    ctx.report_progress(message=f"trimesh 加载 {model_path}")
    try:
        mesh = trimesh.load(model_path, force="mesh", process=False)
    except Exception as err:  # noqa: BLE001
        return {"status": "unknown", "reason": f"mesh_load_failed: {err}", "facts": []}
    if not isinstance(mesh, trimesh.Trimesh):
        return {"status": "unknown", "reason": "mesh_load_failed: not a triangle mesh", "facts": []}

    face_count = int(len(mesh.faces))
    ctx.report_progress(percent=10, message=f"加载完成：{face_count} 三角形，开始法线距离射线检测")
    cfg = config.DetectConfig(thin_threshold_mm=threshold_mm, sample_stride=sample_stride)
    try:
        field = detect.ray_thickness(mesh, cfg)
    except Exception as err:  # noqa: BLE001
        return {"status": "unknown", "reason": f"detection_failed: {err}", "facts": []}

    thickness = np.asarray(field.thickness_mm, dtype=float)
    finite = np.isfinite(thickness)
    thin = finite & (thickness < threshold_mm)
    flags = np.asarray(field.flags, dtype=int)
    arbitrations = int(((flags & int(detect.FLAG_ARBITRATED)) != 0).sum())
    no_hit = int((~finite).sum())
    sampled = int(finite.sum())
    if sampled == 0:
        ctx.report_progress(percent=100, message="薄壁检测未得出结论：无有效采样面（开放/非闭合网格？）")
        return {
            "status": "unknown",
            "reason": "no_sampled_faces: 0 finite thickness samples",
            "facts": [
                {
                    "subject": model_path,
                    "key": "thin_wall",
                    "value": {
                        "status": "unknown",
                        "thinFaces": 0,
                        "sampledFaces": 0,
                        "thresholdMm": threshold_mm,
                    },
                    "evidence": {
                        "method": "embreex-normal-distance-ray+voxel-arbitration",
                        "source": "meshfix.detect.ray_thickness (meshFIxer M1)",
                        "sampleStride": sample_stride,
                        "noHitFaces": no_hit,
                    },
                },
            ],
        }
    output = {
        "totalFaces": face_count,
        "sampledFaces": sampled,
        "thresholdMm": threshold_mm,
        "sampleStride": sample_stride,
        "thinFaces": int(thin.sum()),
        "thinRatio": float(thin.sum() / sampled),
        "minThicknessMm": float(np.nanmin(thickness)),
        "p50ThicknessMm": float(np.nanmedian(thickness)),
        "noHitFaces": no_hit,
        "arbitratedFaces": arbitrations,
    }
    ctx.report_progress(percent=100, message=f"薄壁检测完成：{output['thinFaces']}/{sampled} 采样面低于 {threshold_mm}mm")

    facts = [
        {
            "subject": model_path,
            "key": "thin_wall",
            "value": {
                "status": "exact",
                "thinFaces": output["thinFaces"],
                "sampledFaces": sampled,
                "thresholdMm": threshold_mm,
                "minThicknessMm": output["minThicknessMm"],
            },
            "evidence": {
                "method": "embreex-normal-distance-ray+voxel-arbitration",
                "source": "meshfix.detect.ray_thickness (meshFIxer M1)",
                "sampleStride": sample_stride,
                "noHitFaces": no_hit,
                "arbitratedFaces": arbitrations,
            },
        },
    ]
    ctx.emit("mesh.thinwall.inspected", {**output, "modelPath": model_path})
    return {"status": "succeeded", "output": output, "facts": facts}


CAPABILITIES: dict[str, Any] = {CAPABILITY_ID: execute}
