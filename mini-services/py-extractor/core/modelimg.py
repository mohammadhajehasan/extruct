# -*- coding: utf-8 -*-
"""
core/modelimg.py — تحضير الصور لتصبح «صديقة للنموذج» قبل إرسالها عبر
OpenAI-compatible (chat.completions).

المشكلة المعالَجة: صفحات PDF الممسوحة تصل من الواجهة كصور كبيرة/متنوعة الصيغة
(JPEG/PNG/WebP، أحياناً RGBA أو EXIF مائل، وأحياناً 3 صفحات في رسالة واحدة
≈ 3MB base64). بعض بوابات :free تتجاهل المرفقات أو تقطع الطلب فترد «لا أرى
المرفقات». هنا نُطبّع كل صورة:

  1. كشف الصيغة الحقيقية من البايتات (لا نفترض JPEG دائماً).
  2. تصحيح اتجاه EXIF ثم إزالة بياناته.
  3. تسطيح الشفافية على خلفية بيضاء + RGB (بعض النماذج ترفض RGBA/P).
  4. تحسين تباين لطيف فقط عند اكتشاف مسح باهت (لا تغيير في الصور السليمة).
  5. تصغير الضلع الأطول إلى حد آمن + إعادة ترميز JPEG بجودة مناسبة للحجم.
  6. سقف لكل صورة وسقف إجمالي للرسالة (يُوزَّع على الصور) بلا تجاوز.

مبدأ «انقل ولا تصحّح» لا يُمسّ: هذه معالجة عرض لا تعدّل قيماً مستخرجة.
"""
from __future__ import annotations

import base64
import io
import os
from typing import Iterable, List, Optional, Tuple

from PIL import Image, ImageOps, ImageStat

# القيم الافتراضية — قابلة للضبط بالبيئة بلا تعديل كود.
# ملاحظة ميدانية: بعض بوابات :free تُسقط المرفقات الكبيرة بصمت (يردّ النموذج
# «لا أرى صورة») — لذا الافتراضي متحفظ نسبياً، والصور المتعددة تُصغَّر أكثر.
MAX_EDGE = int(os.environ.get("MODEL_IMAGE_MAX_EDGE", "1800"))
QUALITY = int(os.environ.get("MODEL_IMAGE_QUALITY", "84"))
TOTAL_MB = float(os.environ.get("MODEL_IMAGE_TOTAL_MB", "1.6"))
PER_IMAGE_MB = float(os.environ.get("MODEL_IMAGE_MAX_MB", "0.6"))

# حد أدنى للحفاظ على قراءة النص الصغير (أرقام الهيكل/اللوحات)
_MIN_EDGE = 900
_MIN_QUALITY = 55


def sniff_mime(raw: bytes) -> str:
    """كشف نوع الصورة من بايتاتها (بدل افتراض JPEG دائماً)."""
    head = raw[:16]
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return "image/webp"
    if head.startswith(b"BM"):
        return "image/bmp"
    if head.startswith((b"II*\x00", b"MM\x00*")):
        return "image/tiff"
    return "image/jpeg"


def _decode(b64: str) -> Optional[bytes]:
    s = (b64 or "").strip()
    if s.startswith("data:"):
        comma = s.find(",")
        if comma != -1:
            s = s[comma + 1:]
    s = "".join(s.split())
    if not s:
        return None
    try:
        return base64.b64decode(s + "=" * (-len(s) % 4))
    except Exception:  # noqa: BLE001 — صورة تالفة ⇒ نمرّرها كما هي
        return None


def _flatten(im: Image.Image) -> Image.Image:
    """إزالة الشفافية على خلفية بيضاء + RGB (يرفضه بعض النماذج بصيغته)."""
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[-1])
        return bg
    return im.convert("RGB")


def _needs_contrast(im: Image.Image) -> bool:
    """مسح باهت/رمادي منخفض التباين فقط — لا نلمس صورة سليمة."""
    try:
        gray = im.convert("L")
        # عيّنة سريعة: صورة مصغّرة تكفي لتقدير التباين
        small = gray.resize((min(400, gray.width), min(400, gray.height)))
        stat = ImageStat.Stat(small)
        return float(stat.stddev[0]) < 42.0
    except Exception:  # noqa: BLE001
        return False


def _encode(im: Image.Image, quality: int) -> bytes:
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=max(_MIN_QUALITY, min(95, int(quality))),
            optimize=True, progressive=True)
    return buf.getvalue()


def prepare_image(b64: str, max_edge: Optional[int] = None,
                  quality: Optional[int] = None,
                  max_bytes: Optional[int] = None) -> Tuple[str, str, dict]:
    """يُعيد (b64_jpeg, mime, meta). عند تعذّر فك الصورة يمرّر الأصل كما هو."""
    raw = _decode(b64)
    if not raw:
        return (b64 or "").strip(), "image/jpeg", {"ok": False, "reason": "decode"}

    src_mime = sniff_mime(raw)
    edge = int(max_edge or MAX_EDGE)
    q = int(quality or QUALITY)
    budget = int(max_bytes) if max_bytes else int(PER_IMAGE_MB * 1024 * 1024)
    meta = {"ok": True, "src_mime": src_mime, "in_bytes": len(raw),
            "reencoded": False, "resized": False, "rotated": False,
            "contrast": False, "w": None, "h": None, "out_bytes": len(raw)}

    # صورة سليمة أصلاً وصغيرة: لا نعيد ترميزها (نتفادى فقدان جودة بلا داعٍ)
    if (src_mime == "image/jpeg" and len(raw) <= budget
            and edge >= _MIN_EDGE):
        try:
            with Image.open(io.BytesIO(raw)) as im0:
                exif_orient = im0.getexif().get(0x0112, 1)
                if (im0.mode == "RGB" and exif_orient in (0, 1)
                        and max(im0.size) <= edge and not _needs_contrast(im0)):
                    meta.update({"w": im0.width, "h": im0.height})
                    return (base64.b64encode(raw).decode(), "image/jpeg", meta)
        except Exception:  # noqa: BLE001 — نكمل للمسار الكامل
            pass

    try:
        with Image.open(io.BytesIO(raw)) as im:
            im.load()
            fixed = ImageOps.exif_transpose(im)
            if fixed is not im and fixed.size != im.size:
                meta["rotated"] = True
            img = _flatten(fixed)

            if _needs_contrast(img):
                img = ImageOps.autocontrast(img, cutoff=1)
                meta["contrast"] = True

            if max(img.size) > edge:
                w, h = img.size
                scale = edge / float(max(w, h))
                img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))),
                                 Image.LANCZOS)
                meta["resized"] = True

            out = _encode(img, q)
            # لا تتجاوز السقف: أنزل الجودة ثم الأبعاد تدريجياً
            cur_q, cur_edge = q, edge
            while len(out) > budget and cur_q > _MIN_QUALITY:
                cur_q -= 7
                out = _encode(img, cur_q)
            while len(out) > budget and cur_edge > _MIN_EDGE:
                cur_edge = max(_MIN_EDGE, int(cur_edge * 0.85))
                w, h = img.size
                scale = cur_edge / float(max(w, h))
                if scale >= 1:
                    break
                img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))),
                                 Image.LANCZOS)
                out = _encode(img, cur_q)
                meta["resized"] = True

            meta.update({
                "reencoded": True,
                "w": img.width, "h": img.height,
                "out_bytes": len(out), "quality": cur_q,
            })
            return base64.b64encode(out).decode(), "image/jpeg", meta
    except Exception:  # noqa: BLE001 — صورة غير قابلة للفتح (مثلاً DNG) ⇒ أرسلها خاماً
        return (b64 or "").strip(), src_mime, {**meta, "ok": False, "reason": "open"}


def prepare_images(images_b64: Iterable[str], max_edge: Optional[int] = None,
                   quality: Optional[int] = None,
                   total_mb: Optional[float] = None) -> List[Tuple[str, str, dict]]:
    """تحضير كل الصور مع سقف إجمالي للرسالة: يُوزَّع السقف على عدد الصور.

    يُعيد قائمة (b64, mime, meta) بنفس الترتيب.
    """
    items = [b for b in (images_b64 or []) if (b or "").strip()]
    if not items:
        return []
    # طلب متعدد الصور = حمولة أكبر ⇒ سقف أشد (البوابات تُسقط الرسائل الثقيلة).
    # لكن التصغير الزائد يقتل قراءة أرقام الجداول: تجربة 26K0185 أثبتت أن 1200px
    # تُنتج NO_TABLE بينما 1600px تقرأ 14 صفاً بدقة. فالسقف المتعدد 1600/q86.
    if len(items) > 1:
        max_edge = min(int(max_edge or MAX_EDGE), 1600)
        quality = min(int(quality or QUALITY), 86)
    total_budget = int((total_mb if total_mb is not None else TOTAL_MB) * 1024 * 1024)
    per_budget = max(160 * 1024,
                     min(int(PER_IMAGE_MB * 1024 * 1024), total_budget // len(items)))

    prepared = [prepare_image(b, max_edge=max_edge, quality=quality,
                              max_bytes=per_budget) for b in items]

    # لو تجاوز الإجمالي (صور كثيرة/قاسية) نصغّر الأكبر تدريجياً
    for _ in range(4):
        sizes = [len(p[0]) * 3 // 4 for p in prepared]
        if sum(sizes) <= total_budget:
            break
        largest = max(range(len(prepared)), key=lambda i: sizes[i])
        squeezed = prepare_image(
            prepared[largest][0],
            max_edge=max(_MIN_EDGE, int((max_edge or MAX_EDGE) * 0.75)),
            quality=max(_MIN_QUALITY, int((quality or QUALITY) - 12)),
            max_bytes=max(120 * 1024, per_budget // 2),
        )
        prepared[largest] = squeezed
    return prepared


def total_bytes(prepared: List[Tuple[str, str, dict]]) -> int:
    """حجم الحمولة الخام التقديري (للتشخيص/السجل — بلا مفاتيح)."""
    return sum(len(p[0]) * 3 // 4 for p in prepared)
