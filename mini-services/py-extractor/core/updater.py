# -*- coding: utf-8 -*-
"""
core/updater.py — التحقق من التحديثات وتنزيل أحدث إصدار.

المصدر الافتراضي: GitHub Releases للمستودع الرسمي (أحدث إصدار منشور).
- check_update()   ← GET  /api/update/check
- download_update() ← POST /api/update/apply

متغيرات البيئة:
- EXTRACTOR_UPDATE_API_URL: رابط بديل لنقطة «أحدث إصدار» (للاختبار/المرايا).
- EXTRACTOR_UPDATE_ALLOW_PRERELEASE=1: يقبل الإصدارات التجريبية.
- EXTRACTOR_DESKTOP=1: الخدمة تعمل داخل تطبيق سطح المكتب (يضبطه Rust).
- EXTRACTOR_UPDATE_DRY_RUN=1: ينزّل التحديث بلا تشغيل المثبّت (للاختبار).
- EXTRACTOR_UPDATE_DOWNLOAD_DIR: مجلد حفظ ملف التحديث.
"""
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import httpx

from core.version import VERSION

DEFAULT_API_URL = "https://api.github.com/repos/mohammadhajehasan/extruct/releases/latest"
RELEASES_PAGE = "https://github.com/mohammadhajehasan/extruct/releases"
USER_AGENT = f"al-mustakhrij-desktop/{VERSION}"


def _api_url() -> str:
    return os.environ.get("EXTRACTOR_UPDATE_API_URL", "").strip() or DEFAULT_API_URL


def _is_desktop() -> bool:
    return os.environ.get("EXTRACTOR_DESKTOP", "") == "1"


def parse_version(text: Any) -> Optional[Tuple[int, int, int]]:
    """يستخرج (major, minor, patch) من نصوص مثل v7.2.0-desktop أو 7.2."""
    if not text:
        return None
    m = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", str(text))
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))


def _fmt(ver: Tuple[int, int, int]) -> str:
    return f"{ver[0]}.{ver[1]}.{ver[2]}"


def is_newer(latest: str, current: str) -> bool:
    a, b = parse_version(latest), parse_version(current)
    if not a or not b:
        return False
    return a > b


def _pick_asset(assets: Any) -> Optional[dict]:
    """اختيار ملف التحديث المناسب: مثبّت Windows (.exe) مع تفضيل x64/setup."""
    if not isinstance(assets, list):
        return None
    exes = [
        a for a in assets
        if isinstance(a, dict) and str(a.get("name", "")).lower().endswith(".exe")
    ]
    if not exes:
        return None
    for a in exes:
        n = str(a.get("name", "")).lower()
        if "x64" in n or "setup" in n:
            return a
    return exes[0]


def _fail(message: str, error_type: str, **extra: Any) -> Dict[str, Any]:
    return {
        "ok": False,
        "current": VERSION,
        "latest": None,
        "update_available": False,
        "error_type": error_type,
        "error_ar": message,
        **extra,
    }


def check_update(timeout: float = 12.0) -> Dict[str, Any]:
    """يجلب أحدث إصدار منشور ويقارنه بالإصدار الحالي."""
    url = _api_url()
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            res = client.get(
                url,
                headers={
                    "Accept": "application/vnd.github+json",
                    "User-Agent": USER_AGENT,
                },
            )
            res.raise_for_status()
            data = res.json()
    except Exception as e:  # noqa: BLE001 — أي فشل شبكة/صيغة = رسالة عربية واضحة
        return _fail(
            f"تعذر التحقق من وجود تحديث — تحقق من الاتصال بالإنترنت ({type(e).__name__})",
            "update_check_failed",
        )

    # دعم استجابة قائمة إصدارات أيضاً (وليس /latest فقط)
    if isinstance(data, list):
        allow_pre = os.environ.get("EXTRACTOR_UPDATE_ALLOW_PRERELEASE", "") == "1"
        releases = [
            r for r in data
            if isinstance(r, dict) and not r.get("draft") and (allow_pre or not r.get("prerelease"))
        ]
        if not releases:
            return _fail("لا توجد إصدارات منشورة بعد", "no_release")
        data = releases[0]
    if not isinstance(data, dict):
        return _fail("استجابة مصدر التحديث غير صالحة", "bad_update_source")

    tag = str(data.get("tag_name") or "")
    name = str(data.get("name") or "")
    latest_ver = parse_version(tag) or parse_version(name) or parse_version(data.get("version"))
    if not latest_ver:
        return _fail("تعذر قراءة رقم الإصدار الأحدث", "bad_update_source")

    latest = _fmt(latest_ver)
    asset = _pick_asset(data.get("assets"))
    release_url = str(data.get("html_url") or RELEASES_PAGE)
    download_url = str(
        (asset or {}).get("browser_download_url")
        or (asset or {}).get("url")
        or data.get("download_url")
        or release_url
    )
    desktop = _is_desktop()
    update_available = is_newer(latest, VERSION)
    can_auto_update = bool(
        update_available and desktop and sys.platform == "win32" and asset is not None
    )
    return {
        "ok": True,
        "current": VERSION,
        "latest": latest,
        "update_available": update_available,
        "tag": tag,
        "release_name": name,
        "release_url": release_url,
        "published_at": data.get("published_at"),
        "notes": str(data.get("body") or "")[:2000],
        "desktop": desktop,
        "can_auto_update": can_auto_update,
        "asset": (
            {
                "name": str(asset.get("name") or ""),
                "size": int(asset.get("size") or 0),
                "url": download_url,
            }
            if asset
            else None
        ),
        "download_url": download_url,
    }


def download_update(timeout: float = 900.0) -> Dict[str, Any]:
    """ينزّل ملف التحديث الخاص بنسخة سطح المكتب (Windows) إلى مجلد مؤقت.

    لا يشغّل المثبّت هنا — الواجهة تستدعي أمر Rust «install_update» لتشغيله
    ثم إغلاق التطبيق. على الويب يعيد desktop_only مع روابط التنزيل.
    """
    info = check_update(timeout=15.0)
    if not info.get("ok"):
        return info
    if not info.get("update_available"):
        return {
            **info,
            "ok": False,
            "error_type": "already_latest",
            "error_ar": f"لديك أحدث إصدار بالفعل (v{info['current']})",
        }
    base_extra = {"current": info["current"], "latest": info["latest"]}
    if not _is_desktop():
        return {
            **base_extra,
            "ok": False,
            "error_type": "desktop_only",
            "error_ar": "التحديث التلقائي متاح لنسخة سطح المكتب — على الويب نزّل أحدث نسخة من صفحة الإصدارات",
            "release_url": info.get("release_url"),
            "download_url": info.get("download_url"),
        }
    if sys.platform != "win32":
        return {
            **base_extra,
            "ok": False,
            "error_type": "unsupported_platform",
            "error_ar": "التحديث التلقائي مدعوم حالياً على Windows فقط",
            "release_url": info.get("release_url"),
            "download_url": info.get("download_url"),
        }
    asset = info.get("asset")
    if not asset or not asset.get("url"):
        return {
            **base_extra,
            "ok": False,
            "error_type": "no_asset",
            "error_ar": "لا يوجد ملف تثبيت في الإصدار الأحدث — افتح صفحة الإصدارات",
            "release_url": info.get("release_url"),
            "download_url": info.get("download_url"),
        }

    name = re.sub(r"[^A-Za-z0-9._-]", "_", str(asset.get("name") or "update-setup.exe"))
    base_dir = Path(os.environ.get("EXTRACTOR_UPDATE_DOWNLOAD_DIR") or tempfile.gettempdir())
    dest_dir = base_dir / "al-mustakhrij-update"
    dest = dest_dir / name
    try:
        dest_dir.mkdir(parents=True, exist_ok=True)
        part = dest.with_name(dest.name + ".part")
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            with client.stream(
                "GET",
                str(asset["url"]),
                headers={"User-Agent": USER_AGENT, "Accept": "application/octet-stream"},
            ) as res:
                res.raise_for_status()
                with open(part, "wb") as f:
                    for chunk in res.iter_bytes(256 * 1024):
                        if chunk:
                            f.write(chunk)
        size = part.stat().st_size
        expected = int(asset.get("size") or 0)
        if expected > 0 and size != expected:
            try:
                part.unlink()
            except OSError:
                pass
            return {
                **base_extra,
                "ok": False,
                "error_type": "download_incomplete",
                "error_ar": f"تنزيل التحديث غير مكتمل ({size} من {expected} بايت) — أعد المحاولة",
            }
        if size <= 0:
            try:
                part.unlink()
            except OSError:
                pass
            return {
                **base_extra,
                "ok": False,
                "error_type": "download_failed",
                "error_ar": "ملف التحديث فارغ — أعد المحاولة أو نزّله من صفحة الإصدارات",
            }
        part.replace(dest)
    except Exception as e:  # noqa: BLE001
        return {
            **base_extra,
            "ok": False,
            "error_type": "download_failed",
            "error_ar": f"فشل تنزيل التحديث ({type(e).__name__}) — تحقق من الاتصال وأعد المحاولة",
            "release_url": info.get("release_url"),
            "download_url": info.get("download_url"),
        }

    return {
        **base_extra,
        "ok": True,
        "downloaded": True,
        "dry_run": os.environ.get("EXTRACTOR_UPDATE_DRY_RUN", "") == "1",
        "installer_path": str(dest),
        "asset_name": name,
        "size": dest.stat().st_size,
        "release_url": info.get("release_url"),
        "message_ar": "تم تنزيل التحديث — جارٍ التثبيت",
    }
