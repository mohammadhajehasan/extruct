# -*- coding: utf-8 -*-
"""
core/security.py — حماية الخدمة العامة:
1) حد معدل الطلبات لكل عنوان (نافذة منزلقة) — قابل للضبط عبر EXTRACTOR_RATE_LIMIT_PER_MIN.
2) سقف حجم جسم الطلب عبر Content-Length — EXTRACTOR_MAX_BODY_MB (افتراضي 64MB).
3) توكن API اختياري عبر EXTRACTOR_API_TOKEN (إذا ضُبط يُشترط ترويسة X-API-Token).
4) فحص base_url ضد SSRF: يمنع عناوين metadata السحابية والشبكات الخاصة
   (مع السماح بـ loopback لمزودات Ollama المحلية)، ويمكن السماح بالشبكة الخاصة
   عبر EXTRACTOR_ALLOW_PRIVATE_URLS=1.
"""
import ipaddress
import os
import socket
import threading
import time
from collections import defaultdict, deque
from typing import Deque, Dict, Optional
from urllib.parse import urlsplit

MAX_BODY_BYTES = int(float(os.environ.get("EXTRACTOR_MAX_BODY_MB", "64")) * 1024 * 1024)
RATE_LIMIT_PER_MIN = int(os.environ.get("EXTRACTOR_RATE_LIMIT_PER_MIN", "120"))
API_TOKEN = os.environ.get("EXTRACTOR_API_TOKEN", "").strip()
ALLOW_PRIVATE = os.environ.get("EXTRACTOR_ALLOW_PRIVATE_URLS", "") == "1"

# مسارات مستثناة من حد المعدل: الفحص الصحي فقط (كي لا تتعطل المراقبة)
_RATE_LIMIT_EXEMPT = ("/api/health",)


class SlidingWindowLimiter:
    """عداد بسيط لكل مفتاح (IP): لا يسمح بأكثر من limit طلباً خلال window ثانية."""

    def __init__(self, limit: int, window: float = 60.0):
        self.limit = max(1, int(limit))
        self.window = float(window)
        self._hits: Dict[str, Deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            q = self._hits[key]
            while q and now - q[0] > self.window:
                q.popleft()
            if len(q) >= self.limit:
                return False
            q.append(now)
            return True


_limiter = SlidingWindowLimiter(RATE_LIMIT_PER_MIN)


def client_ip(request) -> str:
    """عنوان العميل: أول عنصر في X-Forwarded-For (خلف وكيل مثل Render) وإلا عنوان الاتصال."""
    fwd = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    if fwd:
        return fwd
    client = getattr(request, "client", None)
    return (getattr(client, "host", None) or "unknown").strip()


def rate_limit_ok(request) -> bool:
    """هل يُسمح بهذا الطلب ضمن حد المعدل؟ (OPTIONS والفحص الصحي مستثناة)."""
    if request.method == "OPTIONS":
        return True
    path = request.url.path or ""
    if path in _RATE_LIMIT_EXEMPT:
        return True
    return _limiter.allow(client_ip(request))


def validate_base_url(url: Optional[str]) -> Optional[str]:
    """يعيد رسالة عربية إن كان الرابط مرفوضاً، أو None إن كان مقبولاً.

    - يسمح فقط بـ http/https.
    - loopback (localhost / 127.0.0.1 / ::1) مسموح دائماً (Ollama ومزودات محلية).
    - الشبكات الخاصة/link-local/metadata ممنوعة افتراضياً إلا مع
      EXTRACTOR_ALLOW_PRIVATE_URLS=1.
    """
    if url is None:
        return None
    raw = str(url).strip()
    if not raw:
        return None
    try:
        parts = urlsplit(raw)
    except ValueError:
        return "base_url غير صالح"
    if parts.scheme.lower() not in ("http", "https"):
        return "base_url يجب أن يبدأ بـ http:// أو https://"
    host = (parts.hostname or "").strip().lower()
    if not host:
        return "base_url بلا اسم مضيف"

    def _allowed(ip) -> bool:
        if ip.is_loopback:
            return True
        if ALLOW_PRIVATE:
            return True
        return not (
            ip.is_private
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or ip.is_unspecified
        )

    # عنوان IP حرفي
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        return None if _allowed(ip) else "base_url يشير إلى عنوان شبكة خاصة/محلية غير مسموح"
    except ValueError:
        pass
    if host == "localhost" or host.endswith(".localhost"):
        return None
    # اسم نطاق: نحلّه ونتحقق من كل العناوين (1)metadata) قبل السماح
    port = parts.port or (443 if parts.scheme.lower() == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except Exception:
        return None  # تعذّر الحل — يفشل الاتصال لاحقاً برسالته الطبيعية
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except (ValueError, IndexError):
            continue
        if not _allowed(ip):
            return "base_url يشير إلى عنوان شبكة خاصة/محلية غير مسموح"
    return None
