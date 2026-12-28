# -*- coding: utf-8 -*-
"""
core/pdfio.py — معالج PDF: PDF نصي (find_tables → دقة 100% بلا نموذج) أم مسح (render dpi).
المصدر: الخطة الحاكمة v7.1 — الجزء 4 + عقد API (/api/pdf/parse).
تحسين الأداء: معالجة الصفحات بالتوازي عبر thread pool.
"""
import base64
import io
import os
import re

from concurrent.futures import ThreadPoolExecutor
from typing import List, Optional

import cv2
import fitz  # PyMuPDF
import numpy as np

DEFAULT_DPI = 300
DETECT_DPI = int(os.environ.get("PDF_DETECT_DPI", "150"))
# A4: 8.27 × 11.69 بوصة — تُستخدم لتقدير dpi من عرض الصورة
A4_WIDTH_INCH = 8.27

# عدد العمال المتوازية — توازن سرعة/ذاكرة:
# - كل عامل يُنتج صورة صفحة كاملة في الذاكرة ثم يحررها فور الترميز (del img,pix).
# - 2 هو التوازن الآمن على Render free (512MB): تسريع ~2x عن التسلسلي بذروة مقبولة.
# - 1 تسلسلي (الأكثر أماناً، PyMuPDF غير مضمون الخيوط) — اضبط PDF_PARSE_WORKERS=1 عند OOM.
_PARALLEL_WORKERS = max(1, int(os.environ.get("PDF_PARSE_WORKERS", "2")))

# دقة render الصفحات الممسوحة — يختارها المستخدم من الواجهة (dpi الطلب).
# الباك يحترم اختيار المستخدم فعلياً ضمن سقف الأمان PDF_RENDER_MAX (افتراضي 300).
# تقدير الذاكرة المسبق (سطر ~150) يرفض الطلب برسالة عربية قبل OOM إن تجاوزت
# الدقة المختارة × عدد الصفحات سعة الحاوية — لا قصّ صامت لاختيار المستخدم.
RENDER_DPI_DEFAULT = int(os.environ.get("PDF_RENDER_DPI", "200"))
RENDER_DPI_MAX = max(150, int(os.environ.get("PDF_RENDER_MAX", "300")))
# ذروة خام مسموحة لطلب واحد (بايت): صفحات × عرض × طول × 3 قنوات.
# A4@300dpi ≈ 26MB/صفحة — السقف 400MB يترك هامشاً على حاوية 512MB.
MAX_RENDER_BYTES = int(float(os.environ.get("PDF_MAX_RENDER_MB", "400")) * 1024 * 1024)
# أبعاد A4 بالبوصة — لتقدير البكسلات قبل الـrender (العرض 8.27 × الطول 11.69).
A4_HEIGHT_INCH = 11.69

# سقف عدد الصفحات المُصيَّرة في الطلب الواحد (حماية من نفاد الذاكرة). 0 = بلا سقف.
MAX_PAGES = max(0, int(os.environ.get("PDF_MAX_PAGES", "60")))

# جودة JPEG لصفحات المسح — PNG يضخّم الحمولة والذاكرة ~10 مرات.
JPEG_QUALITY = int(os.environ.get("PDF_JPEG_QUALITY", "88"))

# نسبة تغطية الصفحة بصور المسح لاعتبارها صفحة مسح رغم وجود طبقة نص OCR.
# صفحات جداول Word/المتجهة لها رسومات متجهة كثيرة فلا تدخل في هذا الفحص.
SCAN_IMAGE_COVER_MIN = 0.6


def _is_raster_scan(pg, drawings_count: int) -> bool:
    """هل الصفحة صورة مسح تغطي معظم مساحتها بلا رسومات متجهة (مثلاً مسح + OCR)؟"""
    if drawings_count >= 4:
        return False
    try:
        page_rect = pg.rect
        page_area = abs(page_rect)
        if page_area <= 0:
            return False
        covered = 0.0
        for info in pg.get_image_info(xrefs=False):
            r = fitz.Rect(info["bbox"]) & page_rect
            if not r.is_empty:
                covered += abs(r)
        return (covered / page_area) >= SCAN_IMAGE_COVER_MIN
    except Exception:
        return False


# ——— استخراج خلايا الجداول النصية (native) ———
# find_tables().extract() يعيد نص الخلايا العربية بترتيب بصري معكوس (الحروف
# مقلوبة) ويُبقي الأسطر الجديدة داخل الخلية. نقرأ المحارف من rawdict بترتيب
# المحتوى (منطقي للعربية) ثم ننظّف المسافات والأقواس.
_ARABIC_RANGE = "\u0600-\u06FF"


def _clean_native_cell(raw: str) -> str:
    """تنظيف خلية جدول PDF نصي: مسافات موحّدة، بلا أسطر جديدة، ترتيب عربي سليم."""
    t = (raw or "").replace("\u00a0", " ")
    t = t.replace("\u200e", "").replace("\u200f", "")
    t = re.sub(r"\s+", " ", t).strip()
    if not t:
        return ""
    # بعض خطوط Word تفصل آخر ياء بمسافة داخل الكلمة: "تكس ي" → "تكسي".
    t = re.sub(rf"([{_ARABIC_RANGE}]{{2,}}) ي(?=$|\s)", r"\1ي", t)
    # تدفّق Word يضع ")" قبل الكلمة العربية الأخيرة داخل الأقواس:
    # "(24 ) راكب" → "(24 راكب)".
    t = re.sub(
        rf"\(\s*([^()]{{1,30}}?)\s*\)\s*([{_ARABIC_RANGE}]+)(?=\s|$)",
        r"(\1 \2)",
        t,
    )
    # مسافة بين العربية واللاتينية/الأرقام لتنسيق أنظف.
    t = re.sub(rf"(?<=[{_ARABIC_RANGE}])(?=[A-Za-z0-9])", " ", t)
    t = re.sub(rf"(?<=[A-Za-z0-9])(?=[{_ARABIC_RANGE}])", " ", t)
    # شرطة بين كلمتين عربيتين: "سلة-سد" → "سلة - سد".
    t = re.sub(rf"(?<=[{_ARABIC_RANGE}])\s*-\s*(?=[{_ARABIC_RANGE}])", " - ", t)
    # خلل شائع في خط Tahoma بـ Word: "االلية" بدل "الالية".
    t = t.replace("االلية", "الالية")
    return re.sub(r"\s+", " ", t).strip()


def _native_cell_text(pg, rect) -> str:
    """نص خلية جدول متجه من rawdict بترتيب المحتوى (تصحيح عكس العربية)."""
    if rect is None:
        return ""
    try:
        d = pg.get_text("rawdict", clip=fitz.Rect(rect), sort=False)
    except Exception:
        return ""
    pieces: List[str] = []
    cur: List[str] = []
    last_y = None
    for block in d.get("blocks", []):
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                for ch in span.get("chars", []):
                    c = ch.get("c")
                    if not c:
                        continue
                    bbox = ch.get("bbox") or (0, 0, 0, 0)
                    y = (bbox[1] + bbox[3]) / 2.0
                    if last_y is not None and abs(y - last_y) > 4.0:
                        if cur:
                            pieces.append("".join(cur))
                            cur = []
                    cur.append(c)
                    last_y = y
    if cur:
        pieces.append("".join(cur))
    return _clean_native_cell(" ".join(pieces))


def _extract_native_grid(pg, table) -> list:
    """شبكة جدول PDF نصي بخلايا نظيفة صالحة للعرض والتصدير."""
    try:
        rows = []
        for row in table.rows:
            rows.append([
                _native_cell_text(pg, rect) if rect is not None else ""
                for rect in row.cells
            ])
        if rows and any(any(c for c in r) for r in rows):
            return rows
    except Exception:
        pass
    # احتياط: حالة خاصة أو واجهة PyMuPDF مختلفة — extract() مع التنظيف.
    try:
        return [
            [_clean_native_cell("" if c is None else str(c)) for c in row]
            for row in table.extract()
        ]
    except Exception:
        return []


# ملاحظة: أُزيل تخزين _PAGE_CACHE المؤقت — كان dict عالميًا غير محدود يحتفظ بمصفوفات
# كل صفحات كل ملف PDF مرفوع مدى حياة العملية (تسريب ذاكرة مؤكد → OOM/503).


def _parse_single_page(args: tuple) -> dict:
    """حلل صفحة PDF واحدة (تُستدعى من thread pool)
    detect_dpi للكشف (نص/رسومات) — رخيص.
    render_dpi هو دقة الـ pixmap للصفحات الممسوحة."""
    i, pg, detect_dpi, render_dpi = args
    text = pg.get_text().strip()
    # مسار سريع أول: صفحة بلا نص إطلاقاً = مسح يقيناً — تخطَّ get_drawings/find_tables
    # (استدعاءان مكلفان بلا فائدة هنا) وانتقل للـrender مباشرة.
    if not text:
        return _render_scan_page(i, pg, render_dpi)
    # 15.9.1 — مرشّح رخيص قبل find_tables() المكلف: جدول PDF حقيقي يحتاج
    # رسومات متجهة كافية؛ صفحة مسح + OCR نصي تُستبعد فوراً.
    tables = []
    has_enough_drawings = len(pg.get_drawings()) >= 4
    if has_enough_drawings:
        try:
            tables = pg.find_tables().tables
        except Exception:
            tables = []
    if has_enough_drawings and tables:
        native = []
        for t in tables:
            grid = _extract_native_grid(pg, t)
            if grid:
                native.append(grid)
        return {"index": i, "kind": "native", "tables": native,
                "text": text, "image_b64": None, "needs_render": False}
    # صفحة نصية بلا جداول متجهة لكنها صورة مسح تغطي الصفحة (طبقة OCR):
    # تُصيَّر كصورة لاستخراج الجداول منها بالنموذج بدل تجاهلها.
    if _is_raster_scan(pg, len(pg.get_drawings())):
        return _render_scan_page(i, pg, render_dpi, text=text)
    return {"index": i, "kind": "text", "tables": [],
            "text": text, "image_b64": None, "needs_render": False}


def _classify_page(pg) -> tuple:
    """كشف مباشر رخيص (يُنفَّذ في المرحلة الأولى قبل أي render):
    يعيد (kind, data):
      "image"  → صفحة مسح (بلا نص، أو صورة تغطي الصفحة مع طبقة OCR) — تُصيَّر لاحقاً
      "native" → جدول(ات) متجه(ة) — تُستخرج فوراً بدقة 100% (data = قائمة جداول)
      "text"   → نص بلا جداول متجهة ولا صورة مسح — يُعاد نصه كما هو (دقة 100%، لا render)
    التجزئة هنا تسمح بتقدير ذاكرة الوصول العشوائي على الصفحات المُصيَّرة فقط."""
    text = pg.get_text().strip()
    if not text:
        return ("image", None)
    try:
        drawings_count = len(pg.get_drawings())
    except Exception:
        drawings_count = 0
    if drawings_count >= 4:
        try:
            tables = pg.find_tables().tables
        except Exception:
            tables = []
        if tables:
            native = []
            for t in tables:
                grid = _extract_native_grid(pg, t)
                if grid:
                    native.append(grid)
            if native:
                return ("native", native)
    # مسح + طبقة نص OCR: الصورة تغطي الصفحة بلا رسومات متجهة — تُعامَل كصورة
    if _is_raster_scan(pg, drawings_count):
        return ("image", None)
    return ("text", text)


def _render_single_page(args: tuple) -> dict:
    """render صفحة مسح واحدة داخل thread pool — بلا كشف (وكُشف مسبقاً)."""
    i, pg, render_dpi = args
    return _render_scan_page(i, pg, render_dpi)


def _render_scan_page(i: int, pg, render_dpi: int, text: str = "") -> dict:
    """render صفحة مسح + ترميز JPEG داخل العامل — تُحرَّر المصفوفة فوراً."""
    zoom = max(render_dpi, 72) / 72.0
    try:
        pix = pg.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        img = _pix_to_bgr(pix)
    except Exception:
        pix = pg.get_pixmap(alpha=False)
        img = _pix_to_bgr(pix)
    b64 = encode_bgr_to_b64_jpeg(img)
    del img, pix
    return {"index": i, "kind": "image", "tables": [],
            "text": text, "image_b64": b64, "mime": "image/jpeg",
            "needs_render": True}


def estimate_render_bytes(page_count: int, render_dpi: int) -> int:
    """تقدير ذروة الذاكرة الخام لطلب واحد قبل أي render (بايت).
    A4: عرض × طول × 3 قنوات × عدد الصفحات — تقدير متحفظ (صفحة حقيقية ≤ A4 غالباً)."""
    w = int(A4_WIDTH_INCH * render_dpi)
    h = int(A4_HEIGHT_INCH * render_dpi)
    return page_count * w * h * 3


def resolve_render_dpi(requested_dpi: int) -> tuple:
    """دقة المستخدم ضمن سقف الأمان: (render_dpi, capped).
    capped=True تعني طُلب أعلى من السقف فثُبّت — تُذكر في warning (لا قصّ صامت)."""
    try:
        req = int(requested_dpi or RENDER_DPI_DEFAULT)
    except (TypeError, ValueError):
        req = RENDER_DPI_DEFAULT
    if req > RENDER_DPI_MAX:
        return RENDER_DPI_MAX, True
    return max(72, req), False


def pdf_pages_from_bytes(data: bytes, dpi: int = DEFAULT_DPI,
                         render_text: bool = False) -> tuple:
    """
    لكل صفحة PDF:
      - دقة المستخدم (dpi) تُستخدم فعلياً للـrender ضمن سقف RENDER_MAX —
        لا تجاهل صامت: التجاوز يُثبَّت ويُذكر في warning.
      - تقدير ذاكرة مسبق على الصفحات التي ستُصيَّر فقط (كشف نص/جداول رخيص
        أولاً) — لا رفض لملفات مشروعة كانت تُرفض لأن التقدير القديم افترض
        أن كل الصفحات تُصيَّر.
      - الصفحات الممسوحة فقط تُrender وتُرمَّز JPEG فوراً داخل العامل.
    يعيد: (pages, warning, render_dpi). الصفحات الممسوحة تحمل image_b64 + mime
    (لا مصفوفات BGR محتجزة).
    """
    warning: Optional[str] = None
    out = []
    # دقة المستخدم الفعلية ضمن سقف الأمان — القصّ يُعلَّن في warning.
    render_dpi, capped = resolve_render_dpi(dpi)
    if capped:
        warning = (f"طُلبت دقة {dpi} فثُبّتت على سقف الأمان {RENDER_DPI_MAX} "
                   f"لحماية الخدمة من نفاد الذاكرة.")
    with fitz.open(stream=data, filetype="pdf") as doc:
        total = doc.page_count
        limit = total if MAX_PAGES <= 0 else min(total, MAX_PAGES)
        if limit < total:
            cap_msg = (f"الملف يحتوي {total} صفحة — عُولجت أول {limit} صفحة فقط "
                       f"لحماية الخدمة من نفاد الذاكرة (يمكن رفع الحد عبر PDF_MAX_PAGES).")
            warning = f"{warning} {cap_msg}" if warning else cap_msg
        # كشف مباشر رخيص لكل صفحة (نص/رسومات/جداول متجهة) — يحدد الصفحات
        # التي ستُصيَّر فعلاً ليُحسب تقدير الذاكرة عليها فقط، لا على كل الصفحات.
        doc_pages = [doc.load_page(i) for i in range(limit)]
        decisions: List[tuple] = []
        for i in range(limit):
            kind, payload = _classify_page(doc_pages[i])
            # وضع الجداول: الصفحات النصية بلا جداول متجهة تُصيَّر صوراً لينظر
            # إليها النموذج (جداول نصية بلا حدود/نص محض) بدل تجاهلها.
            if render_text and kind == "text":
                kind, payload = "image", None
            decisions.append((kind, payload))
        render_count = sum(1 for k, _ in decisions if k == "image")
        # تقدير مسبق على الصفحات المُصيَّرة فقط مقابل السقف.
        est = estimate_render_bytes(render_count, render_dpi)
        if est > MAX_RENDER_BYTES:
            raise MemoryError(
                f"الدقة {render_dpi} مع {render_count} صفحة ممسوحة تحتاج "
                f"~{est / 1024 / 1024:.0f}MB تتجاوز سقف "
                f"{MAX_RENDER_BYTES / 1024 / 1024:.0f}MB — "
                f"اختر دقة أقل (150) أو قسّم الملف")
        args = [(i, doc_pages[i], render_dpi) for i in range(limit)
                if decisions[i][0] == "image"]
        results = []
        with ThreadPoolExecutor(max_workers=_PARALLEL_WORKERS) as ex:
            for r in ex.map(_render_single_page, args):
                results.append(r)
        # تجميع النواتج بترتيب الفهرس: صور المسح + الجداول المدمجة + صفحات النص
        rendered: dict = {r["index"]: r for r in results}
        for i in range(limit):
            kind, payload = decisions[i]
            if kind == "image":
                r = rendered[i]
                out.append({"kind": "image", "index": i,
                            "image_b64": r["image_b64"],
                            "mime": r.get("mime", "image/jpeg")})
            elif kind == "native":
                out.append({"kind": "native", "index": i,
                            "tables": payload,
                            "text": doc_pages[i].get_text().strip()})
            else:  # text — نص PDF كما هو، لا نموذج ولا render (دقة 100%)
                out.append({"kind": "text", "index": i,
                            "text": payload, "tables": [],
                            "needs_render": False})
    return out, warning, render_dpi


def decode_b64_to_bgr(image_b64: str) -> np.ndarray:
    """فك تشفير base64 إلى مصفوفة BGR مفتوحة بـ OpenCV."""
    try:
        data = base64.b64decode(image_b64)
    except Exception as e:
        raise ValueError(f"تنسيق الصورة غير صالح: {e}")
    if len(data) < 10:
        raise ValueError("الصورة فارغة")
    arr = np.frombuffer(data, np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        # محاولة عبر Pillow لدعم صيغ إضافية
        try:
            from PIL import Image
            pil = Image.open(io.BytesIO(data)).convert("RGB")
            img = cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
        except Exception as e:
            raise ValueError(f"فك الصورة فشل: {e}")
    return img


def encode_bgr_to_b64(img: np.ndarray) -> str:
    """تحويل مصفوفة BGR مفتوحة إلى base64 (PNG بلا فقد)."""
    _, buf = cv2.imencode(".png", img)
    return base64.b64encode(buf.tobytes()).decode()


def encode_bgr_to_b64_jpeg(img: np.ndarray, quality: int = JPEG_QUALITY) -> str:
    """base64 لصورة JPEG — أصغر من PNG بنحو 10 مرات لصفحات المسح."""
    ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
    if not ok:  # احتياط نادر
        _, buf = cv2.imencode(".png", img)
    return base64.b64encode(buf.tobytes()).decode()


def _pix_to_bgr(pix) -> np.ndarray:
    """تحويل PyMuPDF Pixmap إلى numpy.ndarray BGR."""
    # PyMuPDF pixmap RGBA → تحويل إلى RGB ثم BGR
    s = pix.samples
    if pix.alpha:
        # has alpha channel
        w, h = pix.width, pix.height
        rgba = np.frombuffer(s, dtype=np.uint8).reshape(h, w, 4)
        rgb = rgba[..., :3]
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    else:
        # no alpha
        w, h = pix.width, pix.height
        rgb = np.frombuffer(s, dtype=np.uint8).reshape(h, w, 3)
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    return bgr


def image_page_from_bytes(data: bytes) -> dict:
    """ملف صورة غير PDF → صفحة واحدة kind=image."""
    arr = np.frombuffer(data, np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        # محاولة عبر Pillow لدعم صيغ إضافية
        from PIL import Image
        pil = Image.open(io.BytesIO(data)).convert("RGB")
        img = cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
    b64 = encode_bgr_to_b64_jpeg(img)
    return {"kind": "image", "index": 0, "image_b64": b64, "mime": "image/jpeg"}


def parse_file(data: bytes, filename: str = "", dpi: int = DEFAULT_DPI,
               render_text: bool = False) -> dict:
    """
    نقطة الدخول الموحدة لـ /api/pdf/parse.
    يعيد: {is_pdf, pages:[{kind, index, tables?|image_b64?, mime?}], warning?, render_dpi?}
    (الصفحات الممسوحة تأتي مُرمَّزة JPEG بالدقة التي اختارها المستخدم — لا مصفوفات محتجزة)
    """
    warning: Optional[str] = None
    render_dpi: Optional[int] = None
    name = (filename or "").lower()
    is_pdf = data[:5] == b"%PDF-" or name.endswith(".pdf")
    if is_pdf:
        pages, cap_warning, render_dpi = pdf_pages_from_bytes(
            data, dpi=dpi, render_text=render_text)
        warning = cap_warning
    else:
        pages = [image_page_from_bytes(data)]
    if isinstance(render_dpi, int) and render_dpi < 200:
        dpi_warning = (f"الدقة المختارة {render_dpi} — سريعة لكن جودة الصفحات الممسوحة "
                       f"قد تكون ضعيفة (200 متوازنة، 300 عالية الدقة)")
        warning = f"{warning} {dpi_warning}" if warning else dpi_warning
    out: dict = {"is_pdf": is_pdf, "pages": pages, "warning": warning}
    if render_dpi is not None:
        out["render_dpi"] = render_dpi
    return out
