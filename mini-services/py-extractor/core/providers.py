# -*- coding: utf-8 -*-
"""
core/providers.py — جلب ديناميكي للنماذج بالمفتاح + فرز مجاني-أولاً + Fallback مدمج
+ 15.10 المرونة الإقليمية: تصنيف أخطاء المزودين (حظر جغرافي/مفتاح/حد معدل/شبكة)
وفحص توفر خفيف (ping) وترتيب واعٍ بالتوفر الإقليمي.
المصدر: الخطة الحاكمة v7.1 — 3.1 + 15.10 + عقد API (/api/providers/models, /api/providers/health).
"""
from enum import Enum
import re
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx
import openai

from core import usage as token_usage

# روابط المجانية الدائمة (الخطة 3.1)
ALWAYS_FREE_URLS = ("http://localhost:11434/v1", "https://api.groq.com/openai/v1")

# لواحق نقاط النهاية الشائعة — تُزال لاستخراج جذر الـ API قبل /models أو /chat/completions
# (مثال خطأ شائع: لصق https://api.unorouter.com/v1/images/generations كـ base_url
#  فيُبنى GET /v1/images/generations/models عند client.models.list() → 404)
ENDPOINT_SUFFIXES = (
    "/images/generations", "/images/edits", "/images/variations",
    "/chat/completions", "/completions", "/embeddings", "/responses",
    "/moderations", "/models",
    "/audio/speech", "/audio/transcriptions", "/audio/translations",
)

# إشارات الرؤيوية في اسم النموذج (تشمل عائلة GLM الرؤيوية: glm-4.5v/glm-4v/…)
# claude: كل عائلات Claude الحديثة ترى الصور (claude-3/opus/sonnet/haiku بأي إصدار)
VISION_HINTS = ("vl", "vision", "gemini", "gpt-4o", "gpt-4.1", "pixtral",
                "llava", "minicpm", "internvl", "molmo",
                "claude-3", "claude-opus", "claude-sonnet", "claude-haiku",
                "glm-4.5v", "glm-4v", "glm-4.1v", "glm-4.6v")

# نماذج ليست محادثة/رؤية رغم مطابقتها لإشارة رؤيوية (مثل gemini-embedding-001)
# — تُستبعد من قوائم الرؤية ومن الاقتراح التلقائي لأنها لا تقبل /chat/completions.
NON_CHAT_HINTS = (
    "embedding", "embed-", "-embed", "tts", "whisper", "transcribe",
    "audio", "speech", "rerank", "moderation", "dall-e", "stable-diffusion",
    "flux", "midjourney", "veo-", "sora", "image", "imagen",
)

# القائمة الاحتياطية المدمجة عند فشل الجلب (عقد API — source:"fallback")
FALLBACK_MODELS = [
    {"name": "qwen2.5-vl-7b-instruct:free (openrouter)", "free": True, "vision": True},
    {"name": "llama-3.2-90b-vision-instruct (groq)", "free": True, "vision": True},
    {"name": "gpt-4o-mini", "free": False, "vision": True},
    {"name": "gemini-2.0-flash", "free": False, "vision": True},
]

# قوائم احتياطية موجهة حسب المزود — تُختار بمطابقة المضيف في base_url
# (بعض المزودات مثل Z.ai قد لا تعيد قائمة /models فتُعرض نماذجها الحقيقية المعروفة)
_GLM_FALLBACK = [
    {"name": "glm-4.5v", "free": False, "vision": True},
    {"name": "glm-4v-plus", "free": False, "vision": True},
    {"name": "glm-4v-flash", "free": True, "vision": True},
    {"name": "glm-4.6", "free": False, "vision": False},
]
FALLBACK_BY_HOST = (
    ("api.z.ai", _GLM_FALLBACK),
    ("open.bigmodel.cn", _GLM_FALLBACK),
)


def normalize_base_url(base_url: Optional[str]) -> str:
    """
    تسوية base_url: إزالة الفراغات والشرطات الطرفية ولواحق نقاط النهاية الكاملة
    للوصول إلى جذر الـ API الصحيح الذي تُبنى عليه /models و /chat/completions.
    مثال: https://api.unorouter.com/v1/images/generations → https://api.unorouter.com/v1
    """
    u = (base_url or "").strip().rstrip("/")
    changed = True
    while changed:
        changed = False
        low = u.lower()
        for suf in ENDPOINT_SUFFIXES:
            if low.endswith(suf) and len(u) > len(suf):
                u = u[: -len(suf)].rstrip("/")
                changed = True
                break
    return u


def host_from_base_url(base_url: Optional[str]) -> str:
    """اسم المضيف الفعلي بعد تسوية الرابط — مفتاح عدّاد التوكنز والحصص."""
    try:
        return urlsplit(normalize_base_url(base_url)).netloc.lower()
    except ValueError:
        return ""


def _is_free(name: str, meta, url: str):
    """تصنيف التسعير — ثلاث حالات بدل «مدفوع افتراضياً»:

    True  → مجاني مؤكد: رابط دائم المجانية، أو «free» في الاسم/المزود/اسم العرض
            (‎:free‎، ‎free-router‎، بوابات مثل freellmapi)، أو تسعير معلن صفر
            (OpenRouter)، أو نقطة نهاية محلية (موردك أنت بلا كلفة استخدام).
    False → مدفوع مؤكد: التسعير المعلن أكبر من صفر فقط.
    None  → غير معلن: الكتالوج لا يفصح عن أي تسعير — لا نصفّي النموذج «مدفوع»
            بغير دليل (كان سبب خطأ «💳 مدفوع» على بوابات مجانية بلا حقول تسعير).

    «مجاني» هنا = لا يحتاج مفتاحاً مدفوعاً (يصلح لـ freeFirst).
    """
    try:
        n = (name or "").lower()
        meta = meta or {}
        owner = str(meta.get("owned_by") or "").lower()
        display = str(meta.get("name") or "").lower()
        # 1) إشارة صريحة للمجانية في الاسم أو المزود أو اسم العرض
        if "free" in n or "free" in owner or "free" in display:
            return True
        if any(url.startswith(u) for u in ALWAYS_FREE_URLS):
            return True
        # 2) تسعير معلن (OpenRouter وغيره): صفر/صفر = مجاني، وإلا مدفوع مؤكد
        pr = meta.get("pricing")
        if isinstance(pr, dict) and pr:
            p = float(pr.get("prompt", 0) or 0)
            c = float(pr.get("completion", 0) or 0)
            return p == 0 and c == 0
        # 3) نقطة نهاية محلية — موردك أنت: بلا كلفة استخدام لكل توكن
        host = urlsplit(url).hostname or ""
        if host in ("localhost", "127.0.0.1", "0.0.0.0", "::1") or host.endswith(".local"):
            return True
        # 4) لا يُعلن أي تسعير → غير معلن (لا ادّعاء «مدفوع» بلا دليل)
        return None
    except (TypeError, ValueError):
        return None


def _is_non_chat(name: str) -> bool:
    """نموذج غير محادثة (تضمين/صوت/توليد صور) لا يصلح للاستخراج."""
    n = (name or "").lower()
    return any(h in n for h in NON_CHAT_HINTS)


def _is_vision(name: str) -> bool:
    n = (name or "").lower()
    if _is_non_chat(n):
        return False
    return any(h in n for h in VISION_HINTS)


def fetch_models(base_url: str, api_key: Optional[str] = None,
                 timeout: int = 20) -> list:
    """جلب كل النماذج المتاحة للمفتاح عبر openai SDK (live) — بعد تسوية الرابط."""
    root = normalize_base_url(base_url)
    client = openai.OpenAI(api_key=api_key or "ollama", base_url=root,
                           timeout=timeout)
    models = []
    for m in getattr(client.models.list(), "data", []):
        meta = dict(getattr(m, "model_extra", None) or {})
        # owned_by حقل معروف في SDK فلا يدخل model_extra — يُمرَّر لحكم المجانية
        if not meta.get("owned_by"):
            owner = getattr(m, "owned_by", None)
            if owner:
                meta["owned_by"] = owner
        models.append({
            "name": m.id,
            "free": _is_free(m.id, meta, root),
            "vision": _is_vision(m.id),
            "available": True,
        })
    return models


def _free_rank(m: dict) -> int:
    """0 = مجاني مؤكد، 1 = غير معلن، 2 = مدفوع مؤكد —
    «مجاني أولاً» لا يُقصي الغامض خلف المدفوع بلا دليل."""
    f = m.get("free")
    return 0 if f is True else (2 if f is False else 1)


def sort_models(models: list) -> list:
    """★ مجاني رؤيوي أولاً دائماً ثم رؤيوي ثم الاسم (الخطة 3.1)."""
    return sorted(models, key=lambda m: (_free_rank(m),
                                         not m.get("vision", False),
                                         m.get("name", "")))


# ═══ 15.10 المرونة الإقليمية: تصنيف الأخطاء + فحص التوفر + الترتيب الواعي ═══

class ProviderErrorType(Enum):
    """تصنيفات أخطاء المزودين (15.10.2) — لا رسالة عامة "فشل الاتصال"."""
    GEO_BLOCKED  = "geo_blocked"    # 403/451 أو "unsupported_country_region_territory"
    AUTH_INVALID = "auth_invalid"   # 401 مفتاح خاطئ/منتهي
    RATE_LIMITED = "rate_limited"   # 429
    NETWORK_DOWN = "network_down"   # timeout/DNS/اتصال مقطوع
    # 403 مع consent_required: المزود يطلب موافقة إقليمية لمرة واحدة (Unorouter وغيره)
    CONSENT_REQUIRED = "consent_required"
    # 404/400: اسم نموذج غير محادثة (تضمين/صور) أو غير مدعوم على /chat/completions
    MODEL_UNSUPPORTED = "model_unsupported"
    # الرد نص اعتذار «لا أرى مرفقات» — بوابة/نموذج تجاهل الصور المرفقة
    IMAGE_NOT_RECEIVED = "image_not_received"
    # 503 من بوابة تجميع: مفتاحك سليم لكن البوابة لا تملك مفتاحاً للمنصة/النموذج
    # (no_providers_configured) — ليس خطأ مصادقة ولا حد معدل، بل نموذج غير مخدوم
    NO_PROVIDER_KEY = "no_provider_key"
    UNKNOWN      = "unknown"


# رسائل الواجهة العربية الملزمة — تُعرض كما هي حرفياً (تعتمد عليها الواجهة 10-b)
ERROR_TYPE_AR = {
    ProviderErrorType.GEO_BLOCKED:
        "هذا المزود غير متاح بمنطقتك حالياً — جرّب مزوداً آخر أو نموذجاً محلياً",
    ProviderErrorType.AUTH_INVALID:
        "مفتاح API غير صحيح أو منتهٍ — تحقق من الإعدادات",
    ProviderErrorType.RATE_LIMITED:
        "🟠 تجاوزت حد معدل الطلبات أو الحصة المتاحة لدى المزود (429/402) — انتظر قليلاً، أو غيّر النموذج، أو أضف رصيداً ثم أعد المحاولة",
    ProviderErrorType.NETWORK_DOWN:
        "تعذر الوصول إلى المزود (مهلة أو اتصال مقطوع) — تحقق من الشبكة أو الرابط",
    ProviderErrorType.CONSENT_REQUIRED:
        "🟡 يطلب المزود موافقة إقليمية لمرة واحدة على هذا النموذج — افتح رابط الموافقة من التفاصيل ووافق، ثم أعد المحاولة",
    ProviderErrorType.MODEL_UNSUPPORTED:
        "النموذج المحدد لا يدعم المحادثة/الرؤية (قد يكون نموذج تضمين أو صور) — اختر نموذج رؤية من القائمة",
    ProviderErrorType.IMAGE_NOT_RECEIVED:
        "🟠 لم يتلقَّ النموذج الصور المرفقة (ردّ اعتذاراً بلا CSV) — بعض نماذج :free تجاهل المرفقات؛ اختر نموذج رؤية موثوق مثل qwen2.5-vl-72b-instruct:free",
    ProviderErrorType.NO_PROVIDER_KEY:
        "🔑 المزود لا يملك مفتاحاً صالحاً لهذا النموذج (مفتاحك مقبول لكن النموذج غير مخدوم حالياً) — اختر نموذجاً آخر من القائمة أو أعد المحاولة لاحقاً",
    ProviderErrorType.UNKNOWN:
        "فشل غير متوقع لدى المزود",
}

# أنماط نصية للحظر الجغرافي — إضافة إلى 403/451 حرفية الخطة (15.10.2)
# تكمل نية 15.10.1: Google Gemini المحجوب جغرافياً يرجع 400
# "User location is not supported" وليس 403/451.
_GEO_TEXT_PATTERNS = (
    "unsupported_country",                 # صيغة OpenAI الرسمية
    "user location is not supported",      # صيغة Gemini الفعلية
    "location is not supported",
)
# 16: أنماط نصية لحد المعدل/الحصة — OpenRouter وغيره يرجعون 429/402 بنصوص
# متغيرة (free-models-per-day، insufficient credits، quota) قد تصل بلا status_code
_RATE_TEXT_PATTERNS = (
    "rate limit",
    "ratelimit",
    "too many requests",
    "quota",
    "free-models-per-day",
    "insufficient credits",
    "monthly limit",
)
# موافقة إقليمية لمرة واحدة — ترجع 403 مع consent_required (Unorouter)
# يجب فحصها قبل قاعدة 403 → GEO_BLOCKED وإلا ظهرت رسالة حظر جغرافي مضللة.
_CONSENT_TEXT_PATTERNS = ("consent_required", "needs your consent")
# نموذج لا يقبل /chat/completions (تضمين/صور/صوت) — 404 أو 400 بنص صريح
_UNSUPPORTED_TEXT_PATTERNS = (
    "cannot be called from the chat completions endpoint",
    "not a chat model",
    "does not support chat",
    "unsupported model",
    "model_not_found",
    "no such model",
)
# بوابة تجميع تقبل مفتاحك لكن لا تملك مفتاحاً مخدوماً للنموذج المطلوب (503)
# — يجب فحصها قبل أنماط حد المعدل لأن النص قد يذكر rate limits في سياق آخر
_NO_KEY_TEXT_PATTERNS = (
    "no_providers_configured",
    "no candidate model has a configured",
    "no key configured for their platform",
    "add provider api keys",
)


def error_message(et: ProviderErrorType, text: str = "") -> str:
    """رسالة عربية مصنّفة + تفصيل مفيد (رابط الموافقة لنوع CONSENT_REQUIRED)."""
    base = ERROR_TYPE_AR.get(et, ERROR_TYPE_AR[ProviderErrorType.UNKNOWN])
    if et == ProviderErrorType.CONSENT_REQUIRED:
        m = re.search(r"https?://[^\s\"'<>)]+", text or "")
        if m:
            return f"{base}\nرابط الموافقة: {m.group(0).rstrip('.,;')}"
    return base


def classify_provider_error(status_code, text: str = "") -> ProviderErrorType:
    """تصنيف من (رمز HTTP، نص الاستجابة) حسب 15.10.2 حرفياً.
    إضافة موثقة لنية 15.10.1 (التي تذكر Gemini صراحة ضمن المحظورين جغرافياً):
    Google ترجع 400 "User location is not supported" بدل 403 — نفس الحظر الجغرافي.
    """
    low = (text or "").lower()
    # 1) الموافقة الإقليمية قبل قاعدة 403 (وإلا صُنِّفت حظراً جغرافياً خطأً)
    if any(p in low for p in _CONSENT_TEXT_PATTERNS):
        return ProviderErrorType.CONSENT_REQUIRED
    # 2) نموذج غير مدعوم على /chat/completions (تضمين/صور) — قبل 403/404
    if any(p in low for p in _UNSUPPORTED_TEXT_PATTERNS):
        return ProviderErrorType.MODEL_UNSUPPORTED
    # 2.5) بوابة تقبل مفتاحك لكن بلا مفتاح مخدوم للنموذج (503) — قبل حد المعدل
    # لأن نصها قد يذكر "wait for rate limits to reset" فيسجّلها خطأً كحدًّا
    if any(p in low for p in _NO_KEY_TEXT_PATTERNS):
        return ProviderErrorType.NO_PROVIDER_KEY
    if status_code in (403, 451) or any(p in low for p in _GEO_TEXT_PATTERNS):
        return ProviderErrorType.GEO_BLOCKED
    if status_code == 401:
        return ProviderErrorType.AUTH_INVALID
    if status_code in (429, 402):  # 402 = رصيد/حصة مستنزفة — نفس عائلة الحد
        return ProviderErrorType.RATE_LIMITED
    if status_code is None:
        return ProviderErrorType.NETWORK_DOWN
    return ProviderErrorType.UNKNOWN


def classify_exception(e: BaseException) -> ProviderErrorType:
    """تصنيف استثناء فعلي (استثناءات openai غالباً — e.status_code + نصها).
    النص يُفحص أولاً بحثاً عن أنماط الحظر الجغرافي (قد تأتي مع 403/400)،
    ثم أخطاء الشبكة، ثم رمز الحالة إن وُجد، وإلا UNKNOWN."""
    text = str(e) or ""
    low = text.lower()
    if any(p in low for p in _CONSENT_TEXT_PATTERNS):
        return ProviderErrorType.CONSENT_REQUIRED
    if any(p in low for p in _UNSUPPORTED_TEXT_PATTERNS):
        return ProviderErrorType.MODEL_UNSUPPORTED
    if any(p in low for p in _NO_KEY_TEXT_PATTERNS):
        return ProviderErrorType.NO_PROVIDER_KEY
    if any(p in low for p in _GEO_TEXT_PATTERNS):
        return ProviderErrorType.GEO_BLOCKED
    if any(p in low for p in _RATE_TEXT_PATTERNS):
        return ProviderErrorType.RATE_LIMITED
    if isinstance(e, (openai.APITimeoutError, openai.APIConnectionError,
                      TimeoutError, ConnectionError,
                      httpx.TimeoutException, httpx.NetworkError)):
        return ProviderErrorType.NETWORK_DOWN
    status = getattr(e, "status_code", None)
    if status is not None:
        return classify_provider_error(status, text)
    return ProviderErrorType.UNKNOWN


def _host_of(root: str) -> str:
    """مضيف جذر الـ API بعد التسوية (مثل api.z.ai أو localhost:11434)."""
    try:
        return urlsplit(root).netloc or root
    except ValueError:
        return root


def ping_provider(base_url: str, api_key: Optional[str] = None,
                  timeout: float = 8.0) -> dict:
    """فحص توفر خفيف جداً (15.10.3): GET واحد على {root}/models عبر httpx
    مع ترويسة Authorization Bearer عند وجود مفتاح (بدون مفتاح لـ ollama).
    يعيد {available, status, error_type, error_ar, host, suggested_model}.
    لا يُخزَّن أي شيء على القرص ولا يُسجَّل المفتاح إطلاقاً."""
    root = normalize_base_url(base_url)
    out = {"available": False, "status": None, "error_type": None,
           "error_ar": None, "host": _host_of(root), "suggested_model": None}
    if not root:
        et = ProviderErrorType.UNKNOWN
        out["error_type"] = et.value
        out["error_ar"] = "رابط المزود فارغ أو غير صالح"
        return out
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    try:
        resp = httpx.get(root + "/models", headers=headers, timeout=timeout)
        out["status"] = resp.status_code
        if resp.status_code == 200:
            out["available"] = True
            try:  # استخراج أول نموذج رؤيوي — best-effort لا يفشل الفحص كله
                data = resp.json()
                items = None
                if isinstance(data, dict):
                    items = data.get("data")
                    if not isinstance(items, list):
                        items = data.get("models")
                ids = []
                if isinstance(items, list):
                    for it in items:
                        if isinstance(it, dict) and it.get("id"):
                            ids.append(str(it["id"]))
                        elif isinstance(it, str) and it.strip():
                            ids.append(it.strip())
                if ids:
                    vision = [i for i in ids if _is_vision(i)]
                    out["suggested_model"] = vision[0] if vision else ids[0]
            except Exception:  # noqa: BLE001 — تحليل best-effort
                pass
        else:
            et = classify_provider_error(resp.status_code, resp.text)
            out["error_type"] = et.value
            out["error_ar"] = error_message(et, resp.text)
        return out
    except (httpx.TimeoutException, httpx.NetworkError):
        et = ProviderErrorType.NETWORK_DOWN
        out["error_type"] = et.value
        out["error_ar"] = ERROR_TYPE_AR[et]
        return out
    except Exception as e:  # noqa: BLE001 — أي فحص فاشل يبقى استجابة لا رمياً
        et = ProviderErrorType.UNKNOWN
        out["error_type"] = et.value
        out["error_ar"] = f"{ERROR_TYPE_AR[et]} ({type(e).__name__}: {str(e)[:120]})"
        return out


def sort_models_regional(models: list, provider_status: dict) -> list:
    """ترتيب 15.10.4: المتاح فعلياً بمنطقتك أولاً ثم المجاني ثم الأرخص.
    (تُطبق فعلياً على مستوى المزود في الواجهة — جاهزة للعقد.)"""
    return sorted(models, key=lambda m: (
        not provider_status.get(m.get("provider", ""), {}).get("available", True),
        _free_rank(m),
        m.get("cost", 0)))


def models_payload(base_url: str, api_key: Optional[str] = None,
                   timeout: int = 20) -> dict:
    """حمولة POST /api/providers/models — live أو fallback.
    الخطأ العربي مُصنَّف وواضح (يجيب «لماذا هذا الخطأ؟»):
    - بلا مفتاح + 401/400 → «لا يوجد مفتاح محفوظ — الصق مفتاحك واضغط حفظ المفتاح»
    - بمفتاح + 401       → «المفتاح المحفوظ مرفوض — غير صحيح أو منتهٍ»
    - حظر جغرافي (403/451/unsupported_country) → «محظور بمنطقة الخادم — استخدم مزوداً آخر أو وسيطاً»
    """
    try:
        models = sort_models(fetch_models(base_url, api_key, timeout))
        if not models:
            raise ValueError("لم يُرجع المزود أي نموذج")
        return {"ok": True, "models": models, "source": "live"}
    except Exception as e:  # noqa: BLE001 — أي فشل → fallback واضح
        root = normalize_base_url(base_url)
        hint = ""
        if root != (base_url or "").strip().rstrip("/"):
            hint = f" (جُرِّب جذر الـ API المُسوَّى: {root})"
        low = root.lower()
        fallback = FALLBACK_MODELS
        for host, host_models in FALLBACK_BY_HOST:
            if host in low:
                fallback = host_models
                break
        # ---- رسالة عربية مُصنَّفة حسب السبب الفعلي (بدل الخطأ الخام المخل) ----
        et = classify_exception(e)
        has_key = bool((api_key or "").strip())
        status = getattr(e, "status_code", None)
        raw = str(e)[:180]
        if et == ProviderErrorType.GEO_BLOCKED:
            error = ("🔴 هذا المزود محظور جغرافياً في منطقة الخادم — لا يمكن جلب نماذجه من هنا. "
                     "اختر مزوداً 🟢 متاحاً أو أدخل رابط خادم وسيط عبر مزود «مخصص».")
        elif not has_key and status in (400, 401):
            error = ("🔑 لا يوجد مفتاح API محفوظ لهذا المزود — الصق مفتاحك في حقل api_key "
                     "ثم اضغط «حفظ المفتاح» لجلب النماذج الحقيقية. (عُرضت قائمة احتياطية)")
        elif et == ProviderErrorType.AUTH_INVALID:
            error = ("🟡 المفتاح المحفوظ مرفوض من المزود — غير صحيح أو منتهٍ. "
                     "تأكد من نسخه كاملاً ثم احفظه من جديد. (عُرضت قائمة احتياطية)")
        elif et == ProviderErrorType.RATE_LIMITED:
            error = "🟠 تجاوزت حد معدل الطلبات لدى المزود — انتظر قليلاً ثم أعد «جلب النماذج»."
        elif et == ProviderErrorType.NETWORK_DOWN:
            error = f"⚫ تعذر الوصول إلى المزود (مهلة أو شبكة) — تحقق من base_url والاتصال{hint}."
        else:
            error = f"فشل جلب النماذج من {base_url}{hint}: {raw}"
        return {
            "ok": False,
            "error": error,
            "detail": raw,
            "models": fallback,
            "source": "fallback",
        }


# ═══ 16: فحص الرصيد/الحصة لكل مزود ═══

def check_provider_quota(base_url: str, api_key: Optional[str] = None,
                         timeout: float = 8.0) -> dict:
    """فحص الرصيد/الحصة للمزود — يرجع بنية موحدة ولا يُسجّل المفتاح.
    - OpenRouter: GET /api/v1/auth/key → remaining/limit/used
    - Groq / Z.ai: لا نقطة نهاية عامة للحصة → unsupported
    - Ollama: مزود محلي بلا حصة → unlimited
    """
    root = normalize_base_url(base_url)
    low = root.lower()
    host = host_from_base_url(base_url)
    # عدّاد التوكنز المحلي (لا تكشفه بوابات new-api عبر مفتاح API): يُرفَق
    # دائماً حتى لو كان فحص الرصيد المالي غير مدعوم — يبقى المستخدم عارفاً استهلاكه.
    def _tokens_block(token_remaining: Optional[Any] = None,
                      used_tokens: Optional[Any] = None) -> dict:
        s = token_usage.summary(host)
        s["host"] = host
        s["remaining"] = token_remaining
        s["provider_used_tokens"] = used_tokens
        if token_remaining is None:
            s["remaining_note_ar"] = (
                "البوابة لا تعلن سقف توكنز — المستهلك محسوب من عدّاد التطبيق "
                "من استجابات النموذج. حدّد «الحصة» لنموذج ليُحسب المتبقي بدقة."
            )
        else:
            s["remaining_note_ar"] = "التوكنز المتبقية كما تعلنها البوابة"
        return s

    out = {
        "ok": False,
        "remaining": None,
        "limit": None,
        "used": None,
        "exhausted": False,
        "status": "unknown",
        "currency": "USD",
        "host": host,
        "note_ar": None,
        "tokens": _tokens_block(),
        "error_type": None,
        "error_ar": None,
    }

    # مزود محلي: لا توجد حصة محدودة
    if any(host in low for host in ("localhost:11434", "127.0.0.1:11434", "ollama")):
        out.update({
            "ok": True,
            "status": "unlimited",
            "error_ar": "مزود محلي — لا توجد حصة محدودة",
        })
        return out

    # OpenRouter: نقطة نهاية الرصيد الرسمية
    if "openrouter" in low or "openrouter.ai" in low:
        url = root + "/auth/key"
        try:
            headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
            resp = httpx.get(url, headers=headers, timeout=timeout)
            if resp.status_code == 200:
                data = resp.json()
                limits = (data.get("data") or {}).get("limits") or {}
                remaining = limits.get("remaining", limits.get("remaining_tokens"))
                limit = limits.get("limit", limits.get("total_tokens"))
                used = limits.get("used")
                if used is None and remaining is not None and limit is not None:
                    try:
                        used = float(limit) - float(remaining)
                    except (TypeError, ValueError):
                        used = None
                # OpenRouter قد يعلن سقف توكنز صريحاً (remaining_tokens/total_tokens)
                tok_rem = limits.get("remaining_tokens")
                tok_total = limits.get("total_tokens")
                used_tok = None
                if tok_rem is not None and tok_total is not None:
                    try:
                        used_tok = max(0.0, float(tok_total) - float(tok_rem))
                    except (TypeError, ValueError):
                        used_tok = None
                if tok_rem is not None:
                    out["tokens"] = _tokens_block(token_remaining=tok_rem,
                                                  used_tokens=used_tok)
                out.update({
                    "ok": True,
                    "remaining": remaining,
                    "limit": limit,
                    "used": used,
                    "host": urlsplit(root).netloc,
                    "exhausted": bool(remaining is not None and float(remaining) <= 0),
                    "status": "exhausted" if remaining is not None and float(remaining) <= 0 else "active",
                })
                return out
            et = classify_provider_error(resp.status_code, resp.text)
            out.update({
                "error_type": et.value,
                "error_ar": ERROR_TYPE_AR[et],
                "status": "error",
            })
            return out
        except Exception as e:  # noqa: BLE001
            et = classify_exception(e)
            out.update({
                "error_type": et.value,
                "error_ar": ERROR_TYPE_AR[et],
                "status": "error",
            })
            return out

    # بوابات new-api / one-api (مثل unorouter): تعرض الرصيد عبر مساري
    # /v1/dashboard/billing/subscription (السقف بالدولار) و
    # /v1/dashboard/billing/usage (المستهلك بالسنت). المفتاح نفسه يعمل هنا.
    parts = urlsplit(root)
    origin = f"{parts.scheme}://{parts.netloc}" if parts.scheme else ""
    api_root = (root if root.rstrip("/").endswith("/v1") else origin + "/v1") if origin else ""
    if api_key and api_root:
        try:
            sub = httpx.get(
                api_root + "/dashboard/billing/subscription",
                headers={"Authorization": f"Bearer {api_key}"}, timeout=timeout)
        except Exception:  # noqa: BLE001 — ليست بوابة new-api أو الشبكة مقطوعة
            sub = None
        if sub is not None and sub.status_code == 200:
            try:
                sub_json = sub.json() or {}
            except Exception:  # noqa: BLE001
                sub_json = {}
            if isinstance(sub_json, dict) and any(
                    k in sub_json for k in ("hard_limit_usd", "soft_limit_usd")):
                hard = sub_json.get("hard_limit_usd")
                soft = sub_json.get("soft_limit_usd")
                declared = hard if hard is not None else soft
                # بعض البوابات تضع سقفاً رمزياً ضخماً (1e8) = «بلا سقف فعلي»
                has_real_limit = declared is not None and float(declared) < 1_000_000
                used_usd = None
                try:
                    from datetime import date, timedelta
                    start = (date.today() - timedelta(days=100)).isoformat()
                    end = (date.today() + timedelta(days=1)).isoformat()
                    usage = httpx.get(
                        api_root + "/dashboard/billing/usage",
                        params={"start_date": start, "end_date": end},
                        headers={"Authorization": f"Bearer {api_key}"}, timeout=timeout)
                    if usage.status_code == 200:
                        uj = usage.json() or {}
                        if isinstance(uj, dict) and uj.get("total_usage") is not None:
                            used_usd = round(float(uj["total_usage"]) / 100.0, 6)
                except Exception:  # noqa: BLE001 — السقف معروف والمستهلك غير متاح
                    used_usd = None
                limit_usd = round(float(declared), 6) if has_real_limit else None
                remaining = None
                if has_real_limit and used_usd is not None:
                    remaining = round(max(0.0, float(declared) - used_usd), 6)
                exhausted = bool(has_real_limit and remaining is not None
                                 and remaining <= 0)
                if has_real_limit:
                    note = "الرصيد من البوابة (دولار)"
                elif used_usd is not None:
                    note = "البوابة لا تعلن سقفاً فنياً — المستهلك معروض بالدولار"
                else:
                    note = "البوابة تعلن سقفاً رمزياً بلا عدّاد استهلاك متاح"
                out.update({
                    "ok": used_usd is not None or has_real_limit,
                    "remaining": remaining,
                    "limit": limit_usd,
                    "used": used_usd,
                    "exhausted": exhausted,
                    "status": "exhausted" if exhausted else "active",
                    "currency": "USD",
                    "host": parts.netloc,
                    "note_ar": note,
                    "error_ar": None if exhausted is False else
                    "الرصيد مستنزف — أضف رصيداً في لوحة المزود ثم أعد المحاولة",
                })
                return out

    # مزودات لا تعرض حصة عبر API عام
    if any(host in low for host in ("groq", "z.ai", "bigmodel")):
        out.update({
            "ok": False,
            "status": "unsupported",
            "host": urlsplit(root).netloc,
            "error_type": "unsupported",
            "error_ar": "هذا المزود لا يعرض رصيد/حصة عبر API عام — افحص لوحة التحكم",
        })
        return out

    # مخصص: غير مدعوم افتراضياً
    out.update({
        "ok": False,
        "status": "unsupported",
        "host": urlsplit(root).netloc,
        "error_type": "unsupported",
        "error_ar": "فحص الرصيد غير مدعوم لهذا المزود (لا نقطة نهاية رصيد عامة)",
    })
    return out
