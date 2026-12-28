# -*- coding: utf-8 -*-
"""
main.py — خدمة "المستخرج الأسطوري" v7.2.5 (FastAPI على المنفذ 8000).
تجمع كل وحدات core/ وتنفذ عقد API الملزم: /home/z/my-project/docs/api-contract.md

مبادئ ملزمة مطبقة هنا:
- "انقل ولا تصحّح": لا تصحيح صامت لأي قيمة مستخرجة في أي endpoint.
- "الغموض يُعلَّم": كل قيمة غير واثقة → REVIEW/LOW ولا تُخمَّن.
- مفاتيح API تُستخدم في الذاكرة للطلب فقط — لا تُحفظ في أي ملف (15.6).
- 15.10 المرونة الإقليمية: تصنيف أخطاء المزودين (error_type/error_ar عربي ملزم)
  + فحص توفر health/health_batch + سلسلة تراجع /api/extract/failover.
"""
import asyncio
import os
import re
import time
from contextlib import asynccontextmanager
from typing import List, Optional

from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from core import analyzer, audit, benchmark, consensus, enhancer, evaluator
from core import exporter, extractor, glossary, kb, mechanic, merger, modelimg
from core import pdfio, planner, providers, security, tuner, updater
from core import usage as token_usage, verifier
from core.version import VERSION

SERVICE = "py-extractor"

MODULES = ["pdfio", "providers", "extractor", "enhancer", "analyzer",
           "planner", "evaluator", "tuner", "consensus", "verifier",
           "glossary", "mechanic", "kb", "merger", "exporter", "audit",
           "benchmark", "updater"]

app = FastAPI(title="المستخرج الأسطوري — py-extractor", version=VERSION)


# ═══════════════ الحماية: توكن اختياري + حد معدل + سقف جسم ═══════════════
# تُسجَّل قبل CORSMiddleware كي يكون CORS هو الغلاف الخارجي فتصل ترويساته
# مع ردود 401/413/429 أيضاً.
@app.middleware("http")
async def security_middleware(request: Request, call_next):
    path = request.url.path or ""
    if path.startswith("/api/") and security.API_TOKEN and path != "/api/health":
        if request.headers.get("x-api-token", "") != security.API_TOKEN:
            return JSONResponse(status_code=401, content={
                "ok": False, "error": "invalid api token",
                "error_ar": "توكن API غير صالح — تحقق من إعداد EXTRACTOR_API_TOKEN",
                "error_type": "auth_invalid"})
    if not security.rate_limit_ok(request):
        return JSONResponse(status_code=429, content={
            "ok": False, "error": "rate limit exceeded",
            "error_ar": "طلبات كثيرة جداً — انتظر دقيقة ثم أعد المحاولة",
            "error_type": "rate_limited"})
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > security.MAX_BODY_BYTES:
                mb = max(1, security.MAX_BODY_BYTES // (1024 * 1024))
                return JSONResponse(status_code=413, content={
                    "ok": False, "error": "file_too_large",
                    "error_ar": f"حجم الطلب يتجاوز الحد المسموح ({mb} ميغابايت) — قسّم الملف ثم أعد المحاولة",
                    "error_type": "file_too_large"})
        except ValueError:
            pass
    return await call_next(request)


# سقف عام لعدد عمليات الاستخراج المتزامنة (حماية الذاكرة والمزودات)
_EXTRACT_SEM = asyncio.Semaphore(
    max(1, int(os.environ.get("EXTRACTOR_MAX_CONCURRENT_EXTRACT", "4"))))


def _reject_urls(*urls: Optional[str]) -> Optional[dict]:
    """يرفض base_url غير الآمن (SSRF/عنوان شبكة خاصة) برد عربي مصنّف."""
    for u in urls:
        msg = security.validate_base_url(u)
        if msg:
            return {"ok": False, "error": msg, "error_ar": msg,
                    "error_type": "invalid_base_url"}
    return None


# CORS للواجهة الأمامية على Render (frontend + backend على Render)
# نطاقات مسموحة: محلي + نطاقات Render الإنتاجية.
# يمكن إضافة نطاقات مخصّصة بلا تعديل الكود عبر متغيّر البيئة CORS_ORIGINS
# (قائمة مفصولة بفواصل، مثال: "https://app.example.com,https://www.example.com").
_DEFAULT_ORIGINS = [
    "http://localhost:3000",
    "http://localhost:3001",
    "https://extruct-web.onrender.com",  # الواجهة على Render
    "https://extruct.onrender.com",      # الباك نفسه (تشخيص من المتصفح)
]
_EXTRA_ORIGINS = [o.strip() for o in os.environ.get("CORS_ORIGINS", "").split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=_DEFAULT_ORIGINS + _EXTRA_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # كشف ترويسة اسم الملف للواجهة عبر النطاق — وإلا لا يمكن لـ fetch قراءتها
    # (Content-Disposition ترويسة غير آمنة افتراضياً في CORS).
    expose_headers=["Content-Disposition"],
)

_caps_cache = None


def capabilities() -> dict:
    """كشف قدرات بيئة التشغيل مرة واحدة: باركود (pyzbar) و OCR (tesseract)."""
    global _caps_cache
    if _caps_cache is not None:
        return _caps_cache
    caps = {"barcode": False, "ocr": False}
    try:
        from pyzbar.pyzbar import decode  # noqa: F401
        caps["barcode"] = True
    except Exception:
        caps["barcode"] = False
    try:
        import pytesseract
        pytesseract.get_tesseract_version()
        caps["ocr"] = True
    except Exception:
        caps["ocr"] = False
    _caps_cache = caps
    return caps


def ok(**data) -> dict:
    return {"ok": True, **data}


def err(message: str) -> dict:
    return {"ok": False, "error": str(message)}


_SECRET_RE = re.compile(
    r"(sk-[A-Za-z0-9_\-]{8,}|gsk_[A-Za-z0-9_\-]{8,}|AIza[A-Za-z0-9_\-]{10,}"
    r"|Bearer\s+[A-Za-z0-9._\-]{8,}|[?&]key=[A-Za-z0-9_\-]{8,})", re.IGNORECASE)


def safe_detail(e: BaseException, limit: int = 600) -> str:
    """رسالة الخطأ الخام لأغراض التشخيص — مع حجب أي مفتاح عابر."""
    text = str(e) or type(e).__name__
    return _SECRET_RE.sub("***", text)[:limit]


# ═══════════════ نماذج الطلبات ═══════════════

class ModelsReq(BaseModel):
    base_url: str
    api_key: Optional[str] = None
    timeout: float = 20


class HealthCheckReq(BaseModel):
    base_url: str
    api_key: Optional[str] = None
    timeout: float = 8


class HealthProviderSpec(BaseModel):
    id: str
    base_url: str
    api_key: Optional[str] = None


class HealthBatchReq(BaseModel):
    providers: List[HealthProviderSpec]
    timeout: float = 8


class FailoverLink(BaseModel):
    provider: str
    model: str = ""
    base_url: Optional[str] = None
    api_key: Optional[str] = None


class FailoverReq(BaseModel):
    mode: str  # tables | mechanic | classify | verify | content
    images_b64: List[str]
    chain: List[FailoverLink]
    timeout: float = 120
    consensus: bool = False
    concurrency: int = 3
    merge: bool = False
    # content: برومبت متأني للخط اليدوي (قراءة حرفاً حرفاً + UNCERTAIN للمرجَّح)
    handwriting: bool = False
    # تحويل الأرقام العربية/الشرقية إلى لاتينية بعد الاستخراج (اختياري)
    convert_digits: bool = False


class EnhanceReq(BaseModel):
    image_b64: str
    profile: str = "darken_clarity"
    # دقة الإخراج المستهدفة لصفحة «رفع الدقة» (150/200/300/400) — اختياري.
    # عند تحديده يُحسب معامل upscale للوصول للدقة المستهدفة من الدقة المقدَّرة
    # للأصل (عرض البكسل ÷ 8.27 بوصة A4)، ثم تُطبَّق سلسلة البروفايل للتنقية.
    # بلا target_dpi: السلوك القديم (سلسلة البروفايل كما هي).
    target_dpi: Optional[int] = None


class ExtractReq(BaseModel):
    mode: str  # tables | mechanic | classify | verify
    images_b64: List[str]
    provider: str = "zai"
    model: str = ""
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    extra: Optional[dict] = None
    merge: bool = False  # tables: true → جميع الصور جدول واحد (TABLES_MERGE_PROMPT)
    # تحويل الأرقام العربية/الشرقية (٠-٩/۰-۹) إلى لاتينية بعد الاستخراج —
    # مفتاح صريح يفعّله المستخدم (لا يُطبَّق صامتاً حفاظاً على «انقل كما هو»).
    convert_digits: bool = False


class GroupReq(BaseModel):
    items: List[dict]  # [{label, image_b64}]


class ValidateReq(BaseModel):
    record: dict


class OcrCrossReq(BaseModel):
    field: str
    image_b64: str
    vl_value: str = ""


class ConsensusReq(BaseModel):
    results: List[dict]  # [{source, fields}]


class BenchmarkReq(BaseModel):
    image_b64: str
    models: List[str]
    provider: str = "zai"
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    timeout: float = 120


class ExportReq(BaseModel):
    kind: str = "tables"       # tables | mechanic | content
    format: str = "csv"        # csv | xlsx | docx | pdf
    headers: List[str] = []
    rows: List[List[str]] = []


class MergeReq(BaseModel):
    rows: List[List[str]]
    headers: Optional[List[str]] = None
    mode: str = "boundary"     # boundary | global


class LearnReq(BaseModel):
    scope: str                 # tables | mechanic
    field: str
    wrong: str
    right: str
    context: Optional[str] = None


class FewshotReq(BaseModel):
    field: str
    wrong: Optional[str] = None


@app.exception_handler(RequestValidationError)
async def validation_exception(request, exc: RequestValidationError):
    """أخطاء التحقق 422 بالشكل الموحّد {ok,...} بدل {"detail":[...]} —
    تُنسَّم عربياً ليقرأها المستخدم والواجهة مباشرة."""
    parts: List[str] = []
    for item in (exc.errors() or [])[:5]:
        loc = ".".join(str(x) for x in item.get("loc", []) if x != "body")
        parts.append(f"«{loc}»: {item.get('msg', 'غير صالح')}")
    return JSONResponse(status_code=422, content={
        "ok": False, "error": f"بيانات الطلب غير صالحة ({', '.join(parts)})",
        "error_ar": f"بيانات الطلب غير صالحة — راجع الحقول: {', '.join(parts) or 'النموذج'}",
        "error_type": "validation"})


@app.exception_handler(Exception)
async def unhandled_exception(request, exc: Exception):
    # لا تسريب استثناء خام: safe_detail يحجب الأسرار ويقصّ التفاصيل
    import uuid
    rid = uuid.uuid4().hex[:8]
    print(f"[{rid}] unhandled: {type(exc).__name__}: {safe_detail(exc)}", flush=True)
    return JSONResponse(status_code=500,
                        content=err(f"خطأ غير متوقع (مرجع {rid}) — "
                                    f"{safe_detail(exc, 300)}"))


# ═══════════════ GET /api/health ═══════════════

@app.get("/api/health")
async def health():
    return ok(service=SERVICE, version=VERSION, modules=MODULES,
              capabilities=capabilities())


# ═══════════════ التحديث: GET /api/update/check + POST /api/update/apply ═══════════════

@app.get("/api/update/check")
async def update_check():
    """يقارن الإصدار الحالي بأحدث إصدار منشور على GitHub Releases."""
    return await asyncio.to_thread(updater.check_update)


@app.post("/api/update/apply")
async def update_apply():
    """ينزّل ملف التحديث (نسخة سطح المكتب) ويعيد مساره لتشغيل المثبّت."""
    return await asyncio.to_thread(updater.download_update)


# ═══════════════ POST /api/providers/models ═══════════════

@app.post("/api/providers/models")
async def providers_models(req: ModelsReq):
    bad = _reject_urls(req.base_url)
    if bad:
        return bad
    payload = await asyncio.to_thread(
        providers.models_payload, req.base_url, req.api_key, int(req.timeout))
    # لا نسجل المفتاح إطلاقاً — فقط المصدر وعدد النماذج
    audit.log("providers.models", target=req.base_url,
              details={"source": payload.get("source"),
                       "count": len(payload.get("models", []))})
    return payload


# ═══════════════ 15.10: POST /api/providers/health + health_batch ═══════════════

@app.post("/api/providers/health")
async def providers_health(req: HealthCheckReq):
    """فحص توفر خفيف لمزود واحد (ping /models) — لا يُخزَّن شيء على القرص."""
    bad = _reject_urls(req.base_url)
    if bad:
        return bad
    ping = await asyncio.to_thread(
        providers.ping_provider, req.base_url, req.api_key, float(req.timeout))
    # لا يُسجَّل أي مفتاح — فقط المضيف ونتيجة الفحص
    audit.log("provider.health", target=ping.get("host") or "",
              details={"available": ping.get("available"),
                       "error_type": ping.get("error_type")})
    return {"ok": True, **ping}


@app.post("/api/providers/health_batch")
async def providers_health_batch(req: HealthBatchReq):
    """فحص متوازٍ لكل المزودات — فشل عنصر لا يُسقط البقية."""
    specs = list(req.providers or [])
    bad = _reject_urls(*(s.base_url for s in specs))
    if bad:
        return bad

    async def _one(spec: HealthProviderSpec):
        try:
            return spec.id, await asyncio.to_thread(
                providers.ping_provider, spec.base_url, spec.api_key,
                float(req.timeout))
        except Exception as e:  # noqa: BLE001 — فشل عنصر يظهر داخل النتيجة لا يُسقط الدفعة
            return spec.id, {"available": False, "status": None,
                             "error_type": "unknown",
                             "error_ar": f"فشل الفحص: {e}"[:200],
                             "host": "", "suggested_model": None}

    pairs = await asyncio.gather(*[_one(s) for s in specs])
    results = {pid: ping for pid, ping in pairs}
    available = sum(1 for p in results.values() if p.get("available"))
    audit.log("provider.health_batch", target=f"{len(specs)} مزود",
              details={"available": available, "unavailable": len(results) - available})
    return {"ok": True, "results": results}


# ═══ 16: فحص الرصيد/الحصة ═══

class QuotaReq(BaseModel):
    base_url: str
    api_key: Optional[str] = None
    timeout: float = 8


@app.post("/api/providers/quota")
async def providers_quota(req: QuotaReq):
    """فحص الرصيد/الحصة المتاحة للمزود الواحد."""
    bad = _reject_urls(req.base_url)
    if bad:
        return bad
    ping = await asyncio.to_thread(
        providers.check_provider_quota, req.base_url, req.api_key, float(req.timeout))
    audit.log("provider.quota", target=ping.get("host") or "",
              details={"status": ping.get("status"), "exhausted": ping.get("exhausted")})
    # ok=True تعني أن الفحص نفسه نجح؛ نتيجة الفحص (unsupported/error/active) في status
    return {**ping, "ok": True}


class TokenLimitReq(BaseModel):
    base_url: str
    model: str
    # الحصة الكاملة بالتوكنز لهذا النموذج؛ null أو 0 = حذف الحصة
    limit_tokens: Optional[int] = None


@app.post("/api/providers/token_limit")
async def providers_token_limit(req: TokenLimitReq):
    """ضبط «الحصة الكاملة» بالتوكنز لنموذج — لأن البوابات لا تعلن سقفاً.

    تُحفظ محلياً (data/token_limits.json) ويُحسب المتبقي من عدّاد الاستهلاك،
    فيصبح لكل نموذج: الحصة الكاملة / المستهلك / المتبقي.
    """
    host = providers.host_from_base_url(req.base_url)
    limits = token_usage.set_limit(host, req.model, req.limit_tokens)
    summary = token_usage.summary(host)
    audit.log("provider.token_limit", target=host, model=req.model,
              details={"limit": req.limit_tokens, "models": len(limits)})
    return {"ok": True, "host": host, "limits": limits, "tokens": summary}


# ═══════════════ GET /api/enhance/profiles ═══════════════

@app.get("/api/enhance/profiles")
async def enhance_profiles():
    return ok(profiles=planner.profiles_payload())


# ═══════════════ POST /api/enhance ═══════════════

@app.post("/api/enhance")
async def enhance(req: EnhanceReq):
    t0 = time.time()
    try:
        img = pdfio.decode_b64_to_bgr(req.image_b64)
    except ValueError as e:
        return err(e)
    analysis = await asyncio.to_thread(analyzer.analyze, img)
    profile = req.profile if req.profile in planner.PROFILES else "darken_clarity"

    # صفحة «رفع الدقة»: upscale محسوب للدقة المستهدفة قبل سلسلة التنقية.
    # الدقة المقدَّرة للأصل = عرض البكسل ÷ عرض A4 (8.27") — المعامل = المستهدفة ÷ المقدَّرة
    # (1.0-4.0، يُتجاهل إن ≤1.05 أي الأصل أعلى أصلاً). سقف الضلع 6000px حمايةً للذاكرة.
    upscale_info: Optional[dict] = None
    if req.target_dpi:
        try:
            import cv2 as _cv2
            h0, w0 = img.shape[:2]
            est_dpi = w0 / pdfio.A4_WIDTH_INCH
            factor = float(req.target_dpi) / max(1.0, est_dpi)
            if factor > 4.0:
                factor = 4.0
            if factor > 1.05 and max(h0, w0) * factor <= 6000:
                new_size = (int(w0 * factor), int(h0 * factor))
                img = await asyncio.to_thread(_cv2.resize, img, new_size,
                                              None, 0, 0, _cv2.INTER_CUBIC)
                upscale_info = {"from_dpi": round(est_dpi, 1), "to_dpi": int(req.target_dpi),
                                "factor": round(factor, 2)}
                analysis = await asyncio.to_thread(analyzer.analyze, img)
        except Exception:
            upscale_info = None

    def _run():
        if profile == "none":
            # العقد: profile=none يطبق stretch الختام فقط (بلا tuner)
            plan = planner.build_plan(analysis, "none")
            out = enhancer.apply(img, plan, analysis)
            after = analyzer.analyze(out)
            return {"image": out, "profile_used": "none", "plan": plan,
                    "analysis_after": after, "tuned": False, "tried": []}
        return tuner.tune(img, profile, analysis, target="tables")

    res = await asyncio.to_thread(_run)
    out_b64 = await asyncio.to_thread(pdfio.encode_bgr_to_b64, res["image"])
    elapsed = int((time.time() - t0) * 1000)
    audit.log("enhance", target=f"profile={res['profile_used']}",
              details={"elapsed_ms": elapsed, "tuned": res.get("tuned", False),
                       "tried": res.get("tried", []),
                       "flags_before": analysis.get("flags"),
                       "upscale": upscale_info})
    return ok(image_b64=out_b64, analysis=analysis,
              plan=res["plan"], profile_used=res["profile_used"],
              elapsed_ms=elapsed, tuned=res.get("tuned", False),
              tried=res.get("tried", []),
              analysis_after=res.get("analysis_after"),
              upscale=upscale_info)


# ═══════════════ POST /api/pdf/parse ═══════════════

@app.post("/api/pdf/parse")
async def pdf_parse(file: UploadFile = File(...),
                    dpi: Optional[int] = Form(None),
                    render_text: Optional[str] = Form(None)):
    t0 = time.time()
    data = await file.read()
    if not data:
        return err("الملف فارغ")
    # سقف حجم الرفع قبل فتح fitz: ملف ضخم ⇒ OOM مؤكد على 512MB.
    # يُقرأ من البيئة (PDF_MAX_UPLOAD_MB، افتراضي 15) ويُرد 413 عربي بدل 503 صامت.
    max_mb = float(os.environ.get("PDF_MAX_UPLOAD_MB", "15"))
    if len(data) > max_mb * 1024 * 1024:
        return {"ok": False, "error": f"الملف كبير ({len(data) / 1024 / 1024:.1f}MB يتجاوز {max_mb:g}MB) — قسّمه أو ارفعه بدقة أقل",
                "error_type": "file_too_large", "error_ar": "الملف كبير — قسّمه لأجزاء أصغر أو اختر دقة أقل ثم أعد المحاولة"}
    # الافتراضي من البيئة PDF_RENDER_DPI (وتحترم العقد: 200 متوازنة) —
    # تمرير الحقل صراحةً يتجاوز بيئة الإنتاج كما في نقطة الطلب.
    requested_dpi: Optional[int] = None
    try:
        if dpi is not None:
            requested_dpi = max(150, min(int(dpi), 400))
    except (TypeError, ValueError):
        requested_dpi = None
    # وضع الجداول يطلب render_text=true لتحويل الصفحات النصية إلى صور للنموذج
    want_render_text = (render_text or "").strip().lower() in ("1", "true", "yes", "on")
    try:
        parsed = await asyncio.to_thread(pdfio.parse_file, data,
                                         file.filename or "", requested_dpi,
                                         want_render_text)
    except MemoryError as e:  # تقدير الذاكرة المسبق: الدقة × الصفحات > السقف
        return {"ok": False, "error": str(e),
                "error_type": "file_too_large",
                "error_ar": f"{e} — اختر دقة أقل من الإعدادات ثم أعد الرفع"}
    except Exception as e:  # noqa: BLE001
        return err(f"فشل تحليل الملف: {e}")
    del data  # حرّر بايتات الملف بعد التحليل — لا حاجة لها في الرد

    # الصفحات تصل مُرمَّزة مسبقًا من pdfio (image_b64/mime) — لا مصفوفات صور
    # تُحتجز هنا ولا تمريرة ترميز ثانية تُضاعف الذاكرة. صفحات kind "native"
    # تُرجع جداولها + نصها (ليقرأ تبويب المحتوى نص الصفحة أيضاً).
    pages = parsed["pages"]
    audit.log("pdf.parse", target=(file.filename or "")[:80],
              details={"is_pdf": parsed["is_pdf"], "pages": len(pages),
                       "kinds": {k: sum(1 for p in pages if p.get("kind") == k)
                                 for k in ("image", "native", "text")},
                       "requested_dpi": requested_dpi, "render_dpi": parsed.get("render_dpi"),
                       "render_text": want_render_text,
                       "elapsed_ms": int((time.time() - t0) * 1000)})
    out = {"ok": True, "is_pdf": parsed["is_pdf"], "pages": pages}
    if parsed.get("render_dpi") is not None:
        out["render_dpi"] = parsed["render_dpi"]
    if parsed.get("warning"):
        out["warning"] = parsed["warning"]
    return out


def _do_extract(req: ExtractReq) -> dict:
    """مزامنة داخل thread — كل مسارات mode (tables/mechanic/classify/verify/content).
    يتحكم في: Timeout (ms), Parallelism (concurrency عبر asyncio.Semaphore)،
    والإجماع (consensus) — دمج نتائج مصدرين بالبروتوكول (consensus_fields)."""
    mode = req.mode
    images = [b for b in (req.images_b64 or []) if (b or "").strip()]
    if not images:
        raise ValueError("images_b64 مطلوبة")
    extra = req.extra or {}
    timeout = float(extra.get("timeout", 120))
    concurrency = min(max(1, int(extra.get("concurrency", 3))), 6)
    consensus_enabled = bool(extra.get("consensus", False))
    model = req.model or ""

    if mode == "tables":
        # دمج: جميع الصور المرفقة هي محتويات الجدول نفسه (ليست جدولًا منفصلًا لكل صورة)
        if req.merge:
            prompt = extractor.TABLES_MERGE_PROMPT
            imgs = images
        else:
            prompt = extractor.TABLES_PROMPT
            imgs = images[:1]
        try:
            text, attempts = extractor.call_vl(
                imgs, req.provider, model, req.base_url, req.api_key,
                prompt, timeout)
        except extractor.ProviderError as e:
            # خطة بديل للصفحات الطويلة (مثال: 96 سجلاً في صورة واحدة): المزود
            # يقطع التوليد فيفشل الطلب كله. الترتيب المُجرَّب:
            # كامل الصفحة صنف الخطأ؛ لا بأس بالخطة البديلة هذه الأنواع:
            _et_val = getattr(e, "error_type", "")
            _et_val = getattr(_et_val, "value", None) or str(_et_val)
            if req.merge or len(imgs) != 1 or _et_val not in (
                    "unknown", "network_down", "rate_limited"):
                raise
            def _extract_part(p_b64: str) -> str:
                # جزء واحد؛ إن فشل: قسّمه لنصين وأخرج كل نص ثم ادمجه محلياً
                try:
                    ptext, _pa = extractor.call_vl(
                        [p_b64], req.provider, model, req.base_url, req.api_key,
                        extractor.TABLES_PART_PROMPT, max(timeout, 240.0))
                    return ptext
                except extractor.ProviderError:
                    subs = extractor.split_image_vertical(p_b64)
                    if not subs:
                        raise
                    sub_parts = []
                    for sp in subs:
                        sptext, _ = extractor.call_vl(
                            [sp], req.provider, model, req.base_url, req.api_key,
                            extractor.TABLES_PART_PROMPT, max(timeout, 240.0))
                        sub_parts.append(sptext)
                    merged = extractor.stitch_table_parts(sub_parts)
                    if not (merged or "").strip():
                        raise
                    return merged
            band_parts: List[str] = []
            bands = extractor.split_image_bands(imgs[0], 3)
            if bands:
                for band in bands:
                    band_parts.append(_extract_part(band))
            stitched = extractor.stitch_table_parts(band_parts)
            if not (stitched or "").strip():
                # 3 أجزاء لم تعطِ شيئاً — جرّب نصفين (مسار قديم) قبل الاستسلام
                halves = extractor.split_image_vertical(imgs[0])
                if not halves:
                    raise
                halved_parts = []
                for half in halves:
                    halved_parts.append(_extract_part(half))
                stitched = extractor.stitch_table_parts(halved_parts)
                if not (stitched or "").strip():
                    raise  # فشلت الخطة البديلة — يظل الخطأ الأصلي هو الجواب
            text = stitched
            attempts += 1
        # إعلان النموذج الصريح «لا جدول في هذه الصورة» (تعليمة NO_TABLE).
        # قد يكون السبب أن البوابة أسقطت المرفق (سلوك شائع في نماذج :free) أو أن
        # الصورة صُغِّرت أكثر من اللازم (الأرقام الصغيرة تختفي) — لا أن الصفحة بلا
        # جدول. نتحقق بإعادة الإرسال: أولاً بدقة أعلى، ثم بنسخة صغيرة (فحص الإسقاط)
        # قبل إعلان النتيجة النهائية.
        if extractor.is_no_table_signal(text):
            # multi-image merge: التحقق بإعادة الإرسال لا يُفيد (المشكلة في وجود
            # صفحة خطاب أو إسقاط مرفق) — ننتقل مباشرة للبديل الصفحي أدناه.
            verify_variants = (
                ("high", 1600, 86, 1.6),
                ("small", 900, 74, 0.9),
            ) if len(imgs) == 1 else ()
            resolved = False
            for label, v_edge, v_q, v_total in verify_variants:
                trial = [b for b, _m, _meta in modelimg.prepare_images(
                    imgs, max_edge=v_edge, quality=v_q, total_mb=v_total)]
                verify_text, verify_attempts = extractor.call_vl(
                    trial, req.provider, model, req.base_url, req.api_key,
                    prompt, timeout)
                attempts += verify_attempts
                if (verify_text or "").strip() and not extractor.is_no_table_signal(
                        verify_text):
                    text = verify_text
                    resolved = True
                    break
                audit.log("extract.verify", target=label, model=model,
                          details={"result": "no_table"})
            if not resolved:
                # صفحة خطاب داخل طابور الدمج تُقنع النموذج بالرد NO_TABLE للمجموعة
                # كلها (مُجرَّب: جدول+خطاب ⇒ NO_TABLE بكل الدقات). البديل الأمين:
                # استخراج كل صفحة على حدة ببرومبت «جزء من جدول» ثم خياطة محلية
                # (بلا اختراع صفوف) — صفحة الخطاب تُسقط نفسها بـ NO_TABLE.
                if req.merge and len(imgs) > 1:
                    parts: List[str] = []
                    for one in imgs[:8]:
                        try:
                            ptext, pa = extractor.call_vl(
                                [one], req.provider, model, req.base_url,
                                req.api_key, extractor.TABLES_PART_PROMPT,
                                max(timeout, 240.0))
                        except extractor.ProviderError:
                            continue
                        attempts += pa
                        if extractor.is_no_table_signal(ptext):
                            continue
                        if extractor.looks_like_table_rows(
                                extractor.parse_csv_tolerant(ptext)):
                            parts.append(ptext)
                    stitched = extractor.stitch_table_parts(parts)
                    if (stitched or "").strip():
                        text = stitched
                        resolved = True
                        audit.log("extract.merge_fallback",
                                  target="per_page", model=model,
                                  details={"pages_used": len(parts)})
            if not resolved:
                raise extractor.NoTableFound(extractor.NoTableFound.error_ar)
        rows = extractor.parse_csv_tolerant(text)
        # تحويل الأرقام العربية/الشرقية إلى لاتينية — عند تفعيل المستخدم فقط.
        # نص CSV أيضاً: الواجهة تعيد تحليل res.text محلياً للعرض/التصدير.
        if req.convert_digits:
            text = merger.digits_to_latin(text)
            rows = [[merger.digits_to_latin(c) for c in r] for r in rows]
        # 15.10.3 — فحص أدنى للمخرجات: نص بلا أي صف CSV (اعتذار/شرح) ليس نجاحاً.
        if not rows:
            raise ValueError("لم يُعد النموذج جدولاً بصيغة CSV — استخدم نموذج رؤية أو صورة أوضح")
        # حكم بنيوي: صفحة خطاب/نص حر تُنتج «صفوفاً» بعمود واحد أو عمودين متفرقين —
        # تُرفض برسالة صريحة بدل عرض شبكة وهمية تُربك المستخدم.
        if not extractor.looks_like_table_rows(rows):
            raise extractor.NoTableFound(extractor.NoTableFound.error_ar)
        return {"text": text, "attempts": attempts, "parsed": rows,
                "model": model, "audit_details": {"rows": len(rows)}}

    if mode == "mechanic":
        # 8.6 — few-shot من KB (حقن بالبرومبت فقط — لا تعديل على القيم المستخرجة)
        fewshots: List[dict] = []
        for fk in glossary.MECHANIC_KEYS:
            fewshots.extend(kb.fewshot(fk, limit=1))
        fewshots.sort(key=lambda s: int(s.get("count", 1)), reverse=True)
        prompt = extractor.build_mechanic_prompt(fewshots[:5])
        # مسار موحد لكل المزودات (بما فيها Z.ai — مزود عادي): كل الصور في رسالة واحدة
        # عبر openai-compatible، ودمج/كشف تعارض الوجهين في Python عند الحاجة.
        text, attempts = extractor.call_vl(
            images, req.provider, model, req.base_url, req.api_key,
            prompt, timeout)
        obj = extractor.parse_json_tolerant(text)
        fields = extractor.normalize_fields(
            obj if isinstance(obj, dict) else {})
        # تحويل الأرقام العربية/الشرقية إلى لاتينية — عند تفعيل المستخدم فقط.
        if req.convert_digits:
            fields = {k: merger.digits_to_latin(v) for k, v in fields.items()}
        # 15.10.3 — فحص أدنى: نموذج أعاد شحناً فارغاً بحقول الـ13 فارغة ليست
        # نجاحاً تُعرض للمستخدم — رفض واضح أوضح من سجل فارغ «ناجح».
        if not any(str(v).strip() for v in fields.values() if v):
            raise ValueError("لم يُعُد أي حقل مركبات — استخدم نموذج رؤية (VL) أو صورة أوضح")
        raw_conf = obj.get("conflicts") if isinstance(obj, dict) else None
        conflicts = [str(c) for c in raw_conf] if isinstance(raw_conf, list) else []
        face_values = [{"face_index": 0, "fields": fields}]
        audit_extra = {"faces": len(images), "conflicts": conflicts}
        parsed = {"fields": fields, "conflicts": conflicts,
                  "face_values": face_values}
        return {"text": text, "attempts": attempts, "parsed": parsed,
                "model": model, "audit_details": audit_extra}

    if mode == "classify":
        prompt = extractor.CLASSIFY_PROMPT
        text, attempts = extractor.call_vl(
            images[:1], req.provider, model, req.base_url, req.api_key,
            prompt, timeout)
        obj = extractor.parse_json_tolerant(text)
        parsed = None
        if isinstance(obj, dict) and obj.get("label"):
            parsed = {"label": str(obj["label"]),
                      "confidence": obj.get("confidence", 0)}
            if parsed["label"] not in glossary.CLASSIFY_LABELS:
                parsed["label"] = "unknown"
        return {"text": text, "attempts": attempts, "parsed": parsed,
                "model": model, "audit_details":
                    {"label": (parsed or {}).get("label")}}

    if mode == "verify":
        prompt = verifier.build_verify_prompt(
            extra.get("current_fields"), extra.get("current_text"))
        text, attempts = extractor.call_vl(
            images[:1], req.provider, model, req.base_url, req.api_key,
            prompt, timeout)
        parsed = verifier.parse_verify_response(text)
        # 15.10.3 — JSON غير صالح من النموذج لا يمر كنجاح.
        if parsed is None:
            raise ValueError("لم يُحلَّل رد النموذج للتحقق (JSON غير صالح) — أعد المحاولة")
        return {"text": text, "attempts": attempts, "parsed": parsed,
                "model": model,
                "audit_details": {"corrections":
                    len((parsed or {}).get("corrections", {}))}}

    if mode == "content":
        # استخراج المحتوى الحر: نص حرفي كما هو (لا CSV ولا مفاتيح ثابتة).
        # merge: كل الصور صفحات/أجزاء من نفس المستند → رسالة واحدة بترتيب الصور.
        # handwriting: برومبت متأني للخط اليدوي — قراءة حرفاً حرفاً + تعليم
        # الغموض بشقّه (UNCLEAR / UNCERTAIN:القيمة) بدل UNCLEAR فقط.
        handwriting = bool((req.extra or {}).get("handwriting"))
        if req.merge:
            prompt = (extractor.CONTENT_MERGE_HANDWRITING_PROMPT if handwriting
                      else extractor.CONTENT_MERGE_PROMPT)
            imgs = images
        else:
            prompt = (extractor.CONTENT_HANDWRITING_PROMPT if handwriting
                      else extractor.CONTENT_PROMPT)
            imgs = images[:1]
        text, attempts = extractor.call_vl(
            imgs, req.provider, model, req.base_url, req.api_key,
            prompt, timeout)
        if not (text or "").strip():
            raise ValueError("نتيجة فارغة من النموذج — أعد المحاولة أو جرّب صورة أوضح")
        return {"text": text, "attempts": attempts, "parsed": None,
                "model": model, "audit_details": {"chars": len(text)}}

    raise ValueError(f"mode غير معروف: {mode} "
                     "(المسموح: tables | mechanic | classify | verify | content)")


@app.post("/api/extract")
async def extract(req: ExtractReq):
    bad = _reject_urls(req.base_url)
    if bad:
        return bad
    t0 = time.time()
    try:
        async with _EXTRACT_SEM:
            res = await asyncio.to_thread(_do_extract, req)
    except extractor.ProviderError as e:  # قبل RuntimeError (فئة فرعية منها) — 15.10
        return {"ok": False, "error": str(e),
                "detail": safe_detail(e),
                "error_type": e.error_type.value,
                "error_ar": providers.error_message(e.error_type, str(e))}
    except extractor.NoTableFound as e:  # صفحة خطاب/نص حر — ليست جدولاً
        return {"ok": False, "error": str(e), "detail": safe_detail(e),
                "error_type": e.error_type, "error_ar": e.error_ar}
    except ValueError as e:
        return err(str(e))
    except RuntimeError as e:
        return err(str(e))
    except Exception as e:  # noqa: BLE001 — صنّف وأرفق error_type/error_ar (15.10.2)
        et = providers.classify_exception(e)
        return {"ok": False, "error": f"فشل الاستخراج: {e}",
                "detail": safe_detail(e),
                "error_type": et.value,
                "error_ar": providers.error_message(et, str(e))}
    elapsed = int((time.time() - t0) * 1000)
    # لا يُسجَّل أي مفتاح — فقط النموذج والمحاولات والزمن
    audit.log("extract", target=req.mode, model=res["model"],
              details={"provider": req.provider, "attempts": res["attempts"],
                       "elapsed_ms": elapsed, **res["audit_details"]})
    return ok(text=res["text"], parsed=res.get("parsed"),
              attempts=res["attempts"], model=res["model"],
              elapsed_ms=elapsed)


# ═══════════════ 15.10.5: POST /api/extract/failover — سلسلة التراجع ═══════════════
# يدعم: consensus=true → التصويت على النتائج من جميع المزودات المتاحة,
#         concurrency=N → عدد المزودات المتوازية (حد N تقييد للأمان)

@app.post("/api/extract/failover")
async def extract_failover(req: FailoverReq):
    """سلسلة تراجع واعية: تجربة المزودات بالترتيب، الحظر الجغرافي/الشبكة → التالي
    فوراً، حد المعدل → انتظار 2s ثم التالي، المفتاح الخاطئ → توقف فوراً بلا
    انتقال صامت. لا رسالة عامة أبداً — تفصيل لكل مزود.
    لا يُسجَّل أي مفتاح في audit إطلاقاً."""
    t0 = time.time()
    images = [b for b in (req.images_b64 or []) if (b or "").strip()]
    if not images:
        return err("images_b64 مطلوبة")
    chain = list(req.chain or [])
    if not chain:
        return err("chain مطلوبة (سلسلة مزودين بالترتيب)")
    bad = _reject_urls(*(link.base_url for link in chain))
    if bad:
        return bad

    # === الإعداد للمثيلات الفرعية ===
    # (وفق العقد: تنفيذ متسلسل حقيقي، لا متوازٍ — تراجع من مصدر إلى التالي)
    sub_reqs: List[tuple[ExtractReq, int]] = []  # (req, link_index)
    for i, link in enumerate(chain):
        sub = ExtractReq(mode=req.mode, images_b64=images,
                         provider=link.provider, model=link.model or "",
                         base_url=link.base_url, api_key=link.api_key,
                         extra={"timeout": req.timeout,
                                "concurrency": 1,
                                "consensus": False,
                                "handwriting": req.handwriting},
                         merge=req.merge,
                         convert_digits=req.convert_digits)
        sub_reqs.append((sub, i))

    if not sub_reqs:
        return err("لا توجد مزودات صالحة في السلسلة (missing API keys)")

    deadline = time.monotonic() + max(30.0, float(req.timeout))

    # === التنفيذ المتسلسل: أول نجاح يرجع فوراً ===
    # ge/network → التالي فوراً، حد المعدل → انتظار 2s ثم التالي،
    # مفتاح خاطئ → توقف فوراً. مع إجماع: نجمع النجاحات حتى نكمل السلسلة.
    failover_log: List[dict] = []
    success_results: List[tuple[int, dict]] = []  # (link_index, result)

    for sub, link_idx in sub_reqs:
        link = chain[link_idx]
        if not req.consensus and success_results:
            break  # أول نجاح في الوضع العادي يغني عن بقية السلسلة
        if time.monotonic() >= deadline:
            failover_log.append({"provider": link.provider,
                                 "error_type": "deadline",
                                 "error_ar": "انتهت المهلة الإجمالية للطلب قبل الوصول إلى هذا المزود",
                                 "detail": "",
                                 "elapsed_ms": 0})
            continue
        lt0 = time.time()
        try:
            async with _EXTRACT_SEM:
                res = await asyncio.to_thread(_do_extract, sub)
        except Exception as e:  # noqa: BLE001 — كل مزود معزول بخطئه
            et = getattr(e, "error_type", None) or providers.classify_exception(e)
            et_val = getattr(et, "value", None) or (et if isinstance(et, str) else "unknown")
            failover_log.append({"provider": link.provider,
                                 "error_type": et_val,
                                 "error_ar": providers.error_message(et, str(e)) if et else safe_detail(e),
                                 "detail": safe_detail(e),
                                 "elapsed_ms": int((time.time() - lt0) * 1000)})
            if et_val == "auth_invalid":
                break  # توقف فوري بلا انتقال صامت — المفتاح الخاطئ لا يُجرب مكانه بقية السلسلة
            if et_val == "rate_limited":
                await asyncio.sleep(2)
            continue
        # النتيجة ناجحة — احفظها بفهرس حِلقتها الحقيقي (F-01/F-02)
        success_results.append((link_idx, res))

    # === النجاح الأول (بلا إجماع) ===
    if success_results and not (req.consensus and req.mode != "tables"):
        link_idx, res = success_results[0]
        link = chain[link_idx]
        audit.log("extract.failover", target=f"{req.mode} single",
                  details={"used_provider": link.provider, "participants": 1})
        return {"ok": True, "text": res["text"], "parsed": res.get("parsed"),
                "attempts": res["attempts"], "model": link.model or res.get("model", ""),
                "used_provider": link.provider, "used_model": link.model or res.get("model", ""),
                "failover_log": failover_log, "attempts_detail": failover_log,
                "elapsed_ms": int((time.time() - t0) * 1000)}

    # === التصويت (consensus): كل صوت منسوب لمزوّده الحقيقي ===
    if req.consensus and len(success_results) >= 2 and req.mode != "tables":
        consensus_inputs: List[dict] = []
        for link_idx, r in success_results:
            parsed = r.get("parsed") or {}
            if isinstance(parsed, dict) and parsed.get("fields"):
                consensus_inputs.append({"source": chain[link_idx].provider,
                                         "fields": parsed.get("fields", {})})
            elif isinstance(parsed, dict) and parsed.get("label"):
                consensus_inputs.append({"source": chain[link_idx].provider,
                                         "fields": {"label": str(parsed.get("label", "")),
                                                    "confidence": parsed.get("confidence", 0)}})
            else:
                consensus_inputs.append({"source": chain[link_idx].provider,
                                         "fields": {}})

        voted = consensus.consensus_fields(consensus_inputs)
        audits = [chain[i].provider for i, _ in success_results]
        audit.log("extract.failover", target=f"{req.mode} consensus",
                  details={"review_count": voted.get("review_count", 0),
                           "participants": len(success_results)})
        return {"ok": True, "text": voted["fields"] if isinstance(voted["fields"], str) else str(voted["fields"]),
                "parsed": voted["fields"], "review_count": voted.get("review_count", 0),
                "attempts": sum(_res.get("attempts", 1) for _, _res in success_results),
                "model": success_results[0][1].get("model", ""),
                "used_provider": ", ".join(audits), "used_model": success_results[0][1].get("model", ""),
                "failover_log": failover_log, "attempts_detail": failover_log,
                "elapsed_ms": int((time.time() - t0) * 1000)}

    # نجاح واحد فقط مع إجماع مطلوب (لا يوجد صوتان)
    if success_results:
        link_idx, res = success_results[0]
        link = chain[link_idx]
        audit.log("extract.failover", target=f"{req.mode} single",
                  details={"used_provider": link.provider, "participants": 1})
        return {"ok": True, "text": res["text"], "parsed": res.get("parsed"),
                "attempts": res["attempts"], "model": link.model or res.get("model", ""),
                "used_provider": link.provider, "used_model": link.model or res.get("model", ""),
                "failover_log": failover_log, "attempts_detail": failover_log,
                "elapsed_ms": int((time.time() - t0) * 1000)}

    # === جميع المزودات فشلت ===
    n_failed = len(failover_log)
    audit.log("extract.failover", target=f"{req.mode} all_failed",
              details={"failed_count": n_failed})
    return {"ok": False, "error_type": "all_failed",
            "error": f"فشلت جميع مزودات السلسلة ({n_failed})",
            "error_ar": f"فشلت جميع مزودات السلسلة ({n_failed})",
            "failover_log": failover_log,
            "attempts_detail": failover_log}


# ═══════════════ POST /api/mechanic/group ═══════════════

@app.post("/api/mechanic/group")
async def mechanic_group(req: GroupReq):
    t0 = time.time()
    try:
        groups, matched_by_barcode = await asyncio.to_thread(
            mechanic.group_faces_v2, req.items)
    except Exception as e:  # noqa: BLE001
        return err(f"فشل تجميع الوجوه: {e}")
    audit.log("mechanic.group", target=f"{len(req.items)} وجه",
              details={"groups": len(groups),
                       "matched_by_barcode": matched_by_barcode,
                       "elapsed_ms": int((time.time() - t0) * 1000)})
    return ok(groups=groups)


# ═══════════════ POST /api/mechanic/validate ═══════════════

@app.post("/api/mechanic/validate")
async def mechanic_validate(req: ValidateReq):
    # ملاحظة 15.1 الصريحة: chassis_no يُعاد كما هو حرفياً؛ نتيجة VIN عمود جانبي فقط
    result = mechanic.validate_record(req.record)
    audit.log("mechanic.validate", target="record",
              details={"vin_valid": result.get("chassis_no_vin_valid")})
    out = {"ok": True, "fields": result["fields"]}
    if result.get("chassis_no_vin_valid") is not None:
        out["chassis_no_vin_valid"] = result["chassis_no_vin_valid"]
    return out


# ═══════════════ POST /api/mechanic/ocr_cross ═══════════════

@app.post("/api/mechanic/ocr_cross")
async def mechanic_ocr_cross(req: OcrCrossReq):
    if not capabilities().get("ocr"):
        return err("tesseract غير متوفر في هذه البيئة")
    try:
        result = await asyncio.to_thread(
            mechanic.cross_verify_numeric, req.field,
            req.image_b64, req.vl_value)
    except Exception as e:  # noqa: BLE001
        return err(f"فشل التحقق المتقاطع: {e}")
    audit.log("mechanic.ocr_cross", target=req.field,
              details={"status": result.get("status")})
    return {"ok": True, **result}


# ═══════════════ POST /api/consensus ═══════════════

@app.post("/api/consensus")
async def consensus_vote(req: ConsensusReq):
    result = consensus.consensus_fields(req.results)
    audit.log("consensus", target=f"{len(req.results)} مصادر",
              details={"review_count": result["review_count"]})
    return ok(fields=result["fields"], review_count=result["review_count"])


# ═══════════════ POST /api/benchmark ═══════════════

@app.post("/api/benchmark")
async def benchmark_run(req: BenchmarkReq):
    bad = _reject_urls(req.base_url)
    if bad:
        return bad
    t0 = time.time()
    try:
        async with _EXTRACT_SEM:
            result = await asyncio.to_thread(
                benchmark.run_benchmark, req.image_b64, req.models, req.provider,
                req.base_url, req.api_key, float(req.timeout))
    except Exception as e:  # noqa: BLE001
        return err(f"فشل سباق النماذج: {e}")
    audit.log("benchmark", target=f"{len(req.models)} نماذج",
              model=result.get("winner"),
              details={"elapsed_ms": int((time.time() - t0) * 1000),
                       "results": [{"model": r["model"], "score": r["score"],
                                    "error": r["error"]} for r in result["results"]]})
    return ok(**result)


# ═══════════════ POST /api/export ═══════════════

@app.post("/api/export")
async def export_data(req: ExportReq):
    try:
        filename, content, media_type = await asyncio.to_thread(
            exporter.export, req.kind, req.format, req.headers, req.rows)
    except Exception as e:  # noqa: BLE001
        return err(f"فشل التصدير: {e}")
    audit.log("export", target=filename,
              details={"kind": req.kind, "format": req.format,
                       "rows": len(req.rows), "bytes": len(content)})
    return Response(content=content, media_type=media_type,
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


# ═══════════════ POST /api/merge ═══════════════

@app.post("/api/merge")
async def merge_data(req: MergeReq):
    rows, removed = merger.merge_rows(req.rows, req.mode)
    audit.log("merge", target=f"mode={req.mode}",
              details={"removed": removed, "rows_after": len(rows)})
    return ok(rows=rows, removed=removed)


# ═══════════════ KB: stats / learn / fewshot ═══════════════

@app.get("/api/kb/stats")
async def kb_stats():
    return ok(**kb.stats())


@app.post("/api/kb/learn")
async def kb_learn(req: LearnReq):
    count = kb.learn(req.scope, req.field, req.wrong, req.right, req.context)
    audit.log("learn", target=f"{req.scope}/{req.field}",
              details={"wrong": req.wrong, "right": req.right})
    return ok(entry_count=count)


@app.post("/api/kb/fewshot")
async def kb_fewshot(req: FewshotReq):
    return ok(shots=kb.fewshot(req.field, req.wrong))


# ═══════════════ GET /api/audit ═══════════════

@app.get("/api/audit")
async def audit_read(limit: int = 50):
    return ok(entries=audit.read(limit))


# ═══════════════ GET /api/glossary ═══════════════

@app.get("/api/glossary")
async def glossary_get():
    return {"ok": True, **glossary.glossary_payload()}


# ═══════════════ جذر الخدمة ═══════════════

@app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
async def root():
    return ok(service=SERVICE, version=VERSION,
              hint="كل النقاط تحت /api — انظر docs/api-contract.md")


if __name__ == "__main__":
    import uvicorn
    _host = os.environ.get("EXTRACTOR_HOST", "0.0.0.0")
    _port = int(os.environ.get("EXTRACTOR_PORT") or os.environ.get("PORT") or "8000")
    uvicorn.run(app, host=_host, port=_port)
