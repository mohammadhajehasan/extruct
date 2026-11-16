# -*- coding: utf-8 -*-
"""
core/usage.py — عدّاد التوكنز المحلي لكل مزود/نموذج.

لماذا محلي؟ بوابات new-api / one-api (مثل unorouter) تعرض الرصيد المالي عبر
/v1/dashboard/billing/* لكنها لا تعرض استهلاك التوكنز لكل نموذج عبر مفتاح الـAPI
(نقاط /api/user/self و/api/log/self ترجع 401). في المقابل كل استجابة
chat.completions تحمل usage (prompt/completion/total) — فنسجّلها هنا ونلخّصها
عند فحص الرصيد: المستهلك لكل نموذج وللإجمالي.

مبادئ:
- لا تُسجَّل مفاتيح ولا نصوص مُستخرجة ولا صور — أرقام ومُعرّفات فقط.
- الإلحاق بملف JSONL (سطر لكل استدعاء) مع قفل خيطي؛ آمن مع الاستدعاءات المتوازية.
- إن حذفت البوابة حقل usage نُسجّل تقديراً من طول النص ونعلّمه estimated.
"""
from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

_DATA_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
PATH = os.environ.get("TOKEN_USAGE_PATH") or os.path.join(_DATA_DIR, "token_usage.jsonl")

_LOCK = threading.Lock()
# سقف حجم السجل: عند تجاوزه يُقصّ إلى النصف الأخير (يحفظ الاتجاه العام بلا تضخم)
_MAX_LINES = int(os.environ.get("TOKEN_USAGE_MAX_LINES", "20000"))

_EMPTY = {
    "since": None,
    "calls": 0,
    "prompt_tokens": 0,
    "completion_tokens": 0,
    "total_tokens": 0,
    "estimated_calls": 0,
    "models": [],
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _trim_if_needed() -> None:
    """يقصّ الملف إلى النصف الأخير عند تجاوز السقف (يُستدعى تحت القفل)."""
    try:
        with open(PATH, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
        if size < 4 * 1024 * 1024:
            return
        with open(PATH, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
        if len(lines) <= _MAX_LINES:
            return
        with open(PATH, "w", encoding="utf-8") as f:
            f.writelines(lines[-_MAX_LINES // 2:])
    except OSError:
        pass


def record(host: str, model: str, prompt_tokens: int = 0,
           completion_tokens: int = 0, total_tokens: Optional[int] = None,
           estimated: bool = False) -> None:
    """يسجّل استدعاءً واحداً (أرقام فقط) — يفشل بصمت حتى لا يُعطّل الاستخراج."""
    try:
        pt = max(0, int(prompt_tokens or 0))
        ct = max(0, int(completion_tokens or 0))
        tt = int(total_tokens) if total_tokens is not None else pt + ct
        if pt == 0 and ct == 0:
            return
        entry = {
            "ts": _now_iso(),
            "host": (host or "").lower()[:120],
            "model": (model or "")[:120],
            "prompt": pt,
            "completion": ct,
            "total": max(tt, pt + ct),
        }
        if estimated:
            entry["estimated"] = True
        os.makedirs(os.path.dirname(PATH), exist_ok=True)
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with _LOCK:
            with open(PATH, "a", encoding="utf-8") as f:
                f.write(line)
            _trim_if_needed()
    except Exception:  # noqa: BLE001 — العدّاد لا يُسقط الطلب أبداً
        return


def summary(host: Optional[str] = None) -> Dict[str, Any]:
    """ملخّص الاستهلاك (الإجمالي + لكل نموذج) لمضيف معيّن أو للكل."""
    if not os.path.exists(PATH):
        return dict(_EMPTY, models=[])
    wanted = (host or "").lower().strip()
    models: Dict[str, Dict[str, Any]] = {}
    total = dict(_EMPTY, models=[])
    try:
        with open(PATH, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip().lstrip("\ufeff")
                if not line:
                    continue
                try:
                    e = json.loads(line)
                except (json.JSONDecodeError, ValueError):
                    continue
                if not isinstance(e, dict):
                    continue
                if wanted and (e.get("host") or "").lower() != wanted:
                    continue
                try:
                    pt = int(e.get("prompt") or 0)
                    ct = int(e.get("completion") or 0)
                    tt = int(e.get("total") or (pt + ct))
                except (TypeError, ValueError):
                    continue
                name = e.get("model") or "?"
                m = models.get(name)
                if m is None:
                    m = models[name] = {
                        "model": name, "calls": 0, "prompt_tokens": 0,
                        "completion_tokens": 0, "total_tokens": 0,
                        "estimated_calls": 0, "last_used": e.get("ts"),
                    }
                m["calls"] += 1
                m["prompt_tokens"] += pt
                m["completion_tokens"] += ct
                m["total_tokens"] += max(tt, pt + ct)
                if e.get("estimated"):
                    m["estimated_calls"] += 1
                    total["estimated_calls"] += 1
                ts = e.get("ts")
                if ts and (not m["last_used"] or ts > m["last_used"]):
                    m["last_used"] = ts
                total["calls"] += 1
                total["prompt_tokens"] += pt
                total["completion_tokens"] += ct
                total["total_tokens"] += max(tt, pt + ct)
                if not total["since"] or (ts and ts < total["since"]):
                    total["since"] = ts
    except OSError:
        return dict(_EMPTY, models=[])
    total["models"] = sorted(
        models.values(), key=lambda m: m["total_tokens"], reverse=True)
    return total
