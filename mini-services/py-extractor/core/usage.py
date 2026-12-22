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

_DATA_DIR = os.environ.get("EXTRACTOR_DATA_DIR") or os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
PATH = os.environ.get("TOKEN_USAGE_PATH") or os.path.join(_DATA_DIR, "token_usage.jsonl")
# حصص التوكنز التي يحدّدها المستخدم لكل نموذج (البوابات لا تعلنها): ملف صغير مستقل
LIMITS_PATH = os.environ.get("TOKEN_LIMITS_PATH") or os.path.join(_DATA_DIR, "token_limits.json")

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
    # الحصة الكاملة (مجموع الحصص المحدَّدة) والمتبقي المحسوب منها
    "limit_tokens": None,
    "remaining_tokens": None,
    "models_with_limit": 0,
    "models": [],
}


def load_limits(host: Optional[str] = None) -> Dict[str, int]:
    """حصص التوكنز المحدَّدة يدوياً: {model: limit} لمضيف، أو كل المضيفين."""
    try:
        with open(LIMITS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    if host is not None:
        row = data.get((host or "").lower()) or {}
        out: Dict[str, int] = {}
        if isinstance(row, dict):
            for k, v in row.items():
                try:
                    iv = int(v)
                except (TypeError, ValueError):
                    continue
                if iv > 0:
                    out[str(k)] = iv
        return out
    return {str(k): v for k, v in data.items() if isinstance(v, dict)}


def set_limit(host: str, model: str, limit_tokens: Optional[int]) -> Dict[str, int]:
    """يضبط/يحذف حصة نموذج (0 أو None = حذف). يعيد حصص المضيف بعد التعديل."""
    h = (host or "").lower().strip()
    m = (model or "").strip()
    try:
        with _LOCK:
            try:
                with open(LIMITS_PATH, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if not isinstance(data, dict):
                    data = {}
            except (OSError, ValueError):
                data = {}
            row = data.get(h)
            if not isinstance(row, dict):
                row = {}
            try:
                val = int(limit_tokens or 0)
            except (TypeError, ValueError):
                val = 0
            if val > 0 and m:
                row[m] = val
            else:
                row.pop(m, None)
            if row:
                data[h] = row
            else:
                data.pop(h, None)
            os.makedirs(os.path.dirname(LIMITS_PATH), exist_ok=True)
            tmp = LIMITS_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
            os.replace(tmp, LIMITS_PATH)
    except Exception:  # noqa: BLE001 — لا يُسقط الفحص
        return {}
    return load_limits(h)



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


def _finalize(total: Dict[str, Any], host: str) -> Dict[str, Any]:
    """يضيف الحصص المحدَّدة يدوياً (الحصة الكاملة/المتبقي) ويرتّب النماذج."""
    rows = list(total.get("models") or [])
    models: Dict[str, Dict[str, Any]] = {m["model"]: m for m in rows}
    limits = load_limits(host) if host else {}
    for name in limits:
        if name not in models:
            models[name] = {
                "model": name, "calls": 0, "prompt_tokens": 0,
                "completion_tokens": 0, "total_tokens": 0,
                "estimated_calls": 0, "last_used": None,
            }
    defined = 0
    remaining_sum = 0
    for name, m in models.items():
        lim = limits.get(name)
        if lim and lim > 0:
            m["limit_tokens"] = lim
            m["remaining_tokens"] = max(0, lim - int(m.get("total_tokens") or 0))
            defined += 1
            remaining_sum += m["remaining_tokens"]
        else:
            m["limit_tokens"] = None
            m["remaining_tokens"] = None
    if defined:
        total["limit_tokens"] = sum(limits[n] for n in models if limits.get(n))
        total["remaining_tokens"] = remaining_sum
        total["models_with_limit"] = defined
    total["models"] = sorted(
        models.values(),
        key=lambda m: (m["total_tokens"], m.get("limit_tokens") or 0),
        reverse=True)
    return total


def summary(host: Optional[str] = None) -> Dict[str, Any]:
    """ملخّص الاستهلاك (الإجمالي + لكل نموذج) لمضيف معيّن أو للكل."""
    wanted = (host or "").lower().strip()
    if not os.path.exists(PATH):
        return _finalize(dict(_EMPTY, models=[]), wanted)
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
        return _finalize(dict(_EMPTY, models=[]), wanted)
    total["models"] = list(models.values())
    return _finalize(total, wanted)
