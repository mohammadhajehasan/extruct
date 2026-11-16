# -*- coding: utf-8 -*-
"""
core/extractor.py — المستخرج: استدعاء نموذج الرؤية + base64 + retry أسّي ×3
+ 15.10.5 فشل ذكي: ProviderError مصنّف يمنع المحاولات العبثية (حظر جغرافي/مفتاح
خاطئ يُرفعان فوراً بلا استكمال ×3) ويسمح بتسلسل تراجع واعٍ (/api/extract/failover).
المصدر: الخطة الحاكمة v7.1 — 7.4 + 15.10 + الملاحق (أ) + عقد API (/api/extract).

⚠ مبدأ "انقل ولا تصحّح" ملزم: هذه الوحدة تنقل ما يعيده النموذج حرفياً.
لا يوجد أي تصحيح صامت لقيمة مستخرجة في أي مسار هنا (CONF تُستخدم كاقتراح فقط).
"""
import asyncio
import base64
import csv
import io
import json
import re
import time
from collections import Counter
from typing import Any, List, Optional, Tuple
from urllib.parse import urlsplit

import openai

from core import modelimg, usage as token_usage
from core.providers import ProviderErrorType, classify_exception, normalize_base_url


def _looks_like_image_refusal(text: str) -> bool:
    """رد اعتذار بلا CSV: البوابة/النموذج تجاهل الصور المرفقة
    (صيغ شائعة إنجليزية وعربية — تم إرسال الصور فعلاً لكنها لم تُعالَج)."""
    low = (text or "").lower()
    return any(p in low for p in _IMAGE_REFUSAL_PATTERNS)


# أنماط ردود التجاهل — الإنجليزية تصل من gemini :free على البوابات،
# والعربية من نماذج عربية؛ نطابق النسخ الصغيرة (lower)
_IMAGE_REFUSAL_PATTERNS = (
    "cannot see any attached images",
    "no attached images",
    "cannot see the image",
    "i cannot see any",
    "don't see any attached",
    "no images attached",
    "please provide or upload",
    "please attach",
    "didn't attach",
    "forgot to attach",
    "no image was provided",
    "يرجى إرفاق",
    "يرجى تزويدي",
    "تزويدي بالجدول",
    "الرجاء إرفاق",
    "قم بإرفاق",
    "من فضلك قم بإرفاق",
    "أرفق الجدول",
    "أرفق الصور",
    "أرسل الجدول",
    "ارفع الجدول",
    "لم أستطع رؤية",
    "لا أرى أي",
    "لم تقم بإرفاق",
    "نسيت إرفاق",
    "لا توجد صورة مرفقة",
    "لم يتم تحميل",
    "لم أتمكن من العثور على أي صورة",
    "لم أتلقَّ",
    "لم أتلق",
)

# ═══ البرومبتات حرفياً كما في العقد/الخطة ═══

# tables — برومبت CSV حرفي (عقد API §/api/extract)
# اصطلاح التدقيق: UNCLEAR = خلية غير مقروءة، UNCERTAIN:value = قيمة مُرجَّحة تحتاج
# مراجعة بشرية. التطبيق يلوّنها بالأحمر ويسمح بتصحيحها قبل التصدير ثم يزيل البادئة.
TABLES_PROMPT = (
    "انسخ الجدول كما هو مكتوب تماماً بدون أي تصحيح، أعد CSV فقط بفواصل، "
    "الأعمدة بترتيبها المنطقي من اليمين إلى اليسار كما تُقرأ بالعربية (أول عمود في "
    "CSV هو أقصى يمين الجدول). "
    "الخلية الفارغة تبقى فارغة، غير المقروء = UNCLEAR، حافظ على النص العربي كما هو. "
    "إذا لم تكن متأكداً من قيمة خلية لكنك تستطيع ترجيحها، اكتبها بالشكل "
    "UNCERTAIN:القيمة-المرجّحة (كلمة UNCERTAIN ثم نقطتان ثم القيمة) ليعرف المستخدم "
    "أنها تحتاج تدقيقاً. "
    "إذا لم يكن في الصورة جدول حقيقي (شبكة صفوف وأعمدة) بل خطاب أو نص حر، فلا "
    "تخترع صفوفاً وأعد الكلمة NO_TABLE فقط بلا أي نص آخر. "
    "لا تكتب أي تعليق أو شرح خارج CSV."
)

# tables-part — نصف من صفحة طويلة قُسِّمت تلقائياً (خطة بديل عند فشل المزود
# على الصفحات الكبيرة): برومبت جزء يُلزم بإعادة كل الصفوف الظاهرة بالترتيب.
TABLES_PART_PROMPT = (
    "هذه صورة جزء مقطوع من جدول كبير واحد. انقل كل الصفوف الظاهرة كما هي "
    "بالكامل بلا أي تصحيح إلى CSV بفواصل، حافظ على الترتيب وعلى النص العربي كما هو. "
    "الأعمدة بترتيبها المنطقي من اليمين إلى اليسار كما تُقرأ بالعربية (أول عمود في "
    "CSV هو أقصى يمين الجدول). "
    "إن ظهرت ترويسة الجدول اكتبها سطراً أولاً، وإلا ابدأ بالصفوف مباشرة. "
    "الخلية الفارغة تبقى فارغة، غير المقروء = UNCLEAR، وغير المؤكد المُرجَّح = "
    "UNCERTAIN:القيمة. لا تكتب أي تعليق أو شرح أو أسوار خارج CSV."
)

# tables-merge — جميع الصور المرفقة هي محتويات الجدول نفسه (صفحات متتالية /
# جزء واحد من جدول كبير)، وليست جدولًا منفصلًا لكل صورة. نجمع جميع الصفوف في CSV واحد.
TABLES_MERGE_PROMPT = (
    "الصور المرفقة جميعها تمثل جدولًا واحدًا كبيرًا (صفحات متتالية أو أجزاء من نفس "
    "الجدول)، وليست جدولًا منفصلة لكل صورة. نسخ جميع ما هو مكتوب في الصور كما هو "
    "مكتوب تماماً بدون أي تصحيح، ونجمع النتيجة في CSV واحد فقط بفواصل، مع الحفاظ على "
    "ترتيب الصور (الصورة الأولى أولاً ثم الثانية إلخ). الأعمدة بترتيبها المنطقي من "
    "اليمين إلى اليسار كما تُقرأ بالعربية (أول عمود في CSV هو أقصى يمين الجدول). "
    "الخلية الفارغة تبقى فارغة، "
    "غير المقروء = UNCLEAR، حافظ على النص العربي كما هو. إذا لم تكن متأكداً من قيمة "
    "خلية لكنك تستطيع ترجيحها، اكتبها بالشكل UNCERTAIN:القيمة-المرجّحة (كلمة UNCERTAIN "
    "ثم نقطتان ثم القيمة) ليعرف المستخدم أنها تحتاج تدقيقاً. لا تكرر ترويسة الجدول في "
    "كل صورة — الترويسة تُكتب مرة واحدة في الأعلى فقط. "
    "إذا لم يكن في أي صورة جدول حقيقي (شبكة صفوف وأعمدة) بل خطابات أو نص حر، فلا "
    "تخترع صفوفاً وأعد الكلمة NO_TABLE فقط بلا أي نص آخر. "
    "أما إذا كانت بعض الصور خطاباً/نصاً حراً وبعضها جدولاً، فتجاهل صفحات الخطاب "
    "واستخرج الجدول من الصور التي تحتويه فقط (لا تُعد NO_TABLE في هذه الحالة). "
    "لا تكتب أي تعليق أو شرح خارج CSV."
)

# mechanic — برومبت 7.4 حرفياً (JSON ثابت المفاتيح)
MECHANIC_PROMPT = (
    "أنت خبير وثائق المركبات السورية. استخرج من الصورة/الصورتين الحقول كما هي "
    "مكتوبة تماماً وأعد JSON فقط بالمفاتيح:\n"
    "vehicle_symbol, chassis_no, engine_no, engine_capacity, manufacture_date,\n"
    "category, plate_no, maker, model, fuel, governorate, passengers, type\n"
    "قواعد: غير موجود=\"\" | غير مقروء=\"UNCLEAR\" | انقل ولا تصحّح | أرقام لاتينية."
)


def build_mechanic_prompt(fewshots: Optional[List[dict]] = None) -> str:
    """7.4 + 8.6 — حقن few-shot من KB (اقتراحات فقط، لا تُطبَّق تلقائياً على القيم)."""
    if not fewshots:
        return MECHANIC_PROMPT
    lines = [
        MECHANIC_PROMPT,
        "\n\nأمثلة تصحيحات بشرية سابقة (للتذكير فقط — انقل ما تراه بالصورة حرفياً):",
    ]
    for s in fewshots[:5]:
        field = s.get("field", "?")
        wrong = s.get("wrong", "")
        right = s.get("right", "")
        if wrong or right:
            lines.append(f'- {field}: كان يُستخرج أحياناً "{wrong}" والصواب "{right}"')
    return "\n".join(lines)

# classify — تصنيف الصورة (عقد API)
CLASSIFY_PROMPT = (
    "صنّف هذه الصورة إلى واحدة من الفئات فقط: mechanic_card_front | mechanic_card_back | "
    "private_driving_license_front | private_driving_license_back | "
    "registration_statement | temp_driving_license | transfer_deed | table_document | unknown. "
    'أعد JSON فقط بالشكل {"label": "...", "confidence": 0.0} دون أي نص آخر.'
)

# content — استخراج المحتوى الحر: نقل حرفي لكل النص الظاهر (بلا CSV ولا مفاتيح ثابتة).
# مبدأ "انقل ولا تصحّح" ملزم: غير المقروء يُكتب UNCLEAR ولا يُخمَّن. بلا مقدمات/أسوار.
CONTENT_PROMPT = (
    "انسخ كل المحتوى النصي الظاهر في الصورة حرفياً كما هو مكتوب تماماً بدون أي "
    "تصحيح أو إعادة صياغة. حافظ على ترتيب الأسطر والعناوين والأرقام كما هي. "
    "اشمل أيضاً النص المطبوع في الترويسة والتذييل (أسماء الجهات والشعارات النصية "
    "وأرقام الوثائق والتواريخ) — فهي جزء من المحتوى لا يُهمل. "
    "السطر أو الكلمة غير المقروءة اكتبها UNCLEAR. "
    "أعد النص فقط بلا أي مقدمة أو تعليق أو أسوار كود."
)

# content-merge — الصور المرفقة صفحات/أجزاء متتالية من نفس المستند: نُنقل محتواها
# كاملاً بترتيب الصور (الأولى أولاً) في نص واحد حرفي — لا ترويسات متكررة.
CONTENT_MERGE_PROMPT = (
    "الصور المرفقة تمثل صفحات أو أجزاء متتالية من نفس المستند. انسخ كل المحتوى "
    "النصي الظاهر فيها حرفياً كما هو مكتوب تماماً بدون أي تصحيح، مع الحفاظ على "
    "ترتيب الصور (الأولى أولاً ثم الثانية إلخ). اشمل النص المطبوع في الترويسة "
    "والتذييل (أسماء الجهات وأرقام الوثائق والتواريخ) عند ظهوره لأول مرة، ولا "
    "تكرّره إن تكرر في كل صفحة. السطر أو الكلمة غير المقروءة "
    "اكتبها UNCLEAR. أعد النص فقط بلا أي مقدمة أو تعليق أو أسوار كود."
)

# content-يدوي — المستند مكتوب بخط اليد: قراءة متأنية حرفاً حرفاً مع استثمار
# سياق السطر (نماذج الرؤية تتفوق هنا على OCR الأعمى)، وبنفس مبدأ "انقل ولا
# تصحّح": UNCLEAR = غير مقروء إطلاقاً، UNCERTAIN:القيمة = مرجَّح غير مؤكد.
CONTENT_HANDWRITING_PROMPT = (
    "المستند مكتوب بخط اليد. اقرأ كل المحتوى النصي متأني حرفاً حرفاً وكلمةً "
    "كلمة، وانقله حرفياً كما هو مكتوب تماماً بدون أي تصحيح أو إعادة صياغة. "
    "استعن بسياق السطر وما حوله لفهم الحرف الملتبس لا أكثر. احفظ ترتيب الأسطر "
    "كما هو، وانقل المحطات المشطوبة فقط إن كانت مقروءة. لا تهمل النص المطبوع في "
    "الترويسة والتذييل (اسم الجهة، رقم الوثيقة، التاريخ) — انقله كما هو أيضاً. "
    "الكلمة غير المقروءة "
    "إطلاقاً اكتبها UNCLEAR، والكلمة غير المؤكدة المرجَّحة اكتبها "
    "UNCERTAIN:القيمة. أعد النص فقط بلا أي مقدمة أو تعليق أو أسوار كود."
)

# content-merge-يدوي — نفس المحتوى-الدمج لكن لخط اليدوي (قراءة متأنية + تعليم غموض).
CONTENT_MERGE_HANDWRITING_PROMPT = (
    "المستند مكتوب بخط اليد، والصور المرفقة تمثل صفحات أو أجزاء متتالية من نفس "
    "المستند. اقرأ كل المحتوى النصي متأني حرفاً حرفاً وانقله حرفياً كما هو "
    "مكتوب تماماً بدون أي تصحيح، مع الحفاظ على ترتيب الصور (الأولى أولاً ثم "
    "الثانية إلخ). استعن بسياق السطر لفهم الحرف الملتبس لا أكثر. اشمل النص "
    "المطبوع في الترويسة والتذييل (اسم الجهة، رقم الوثيقة، التاريخ) عند ظهوره "
    "أول مرة. الكلمة غير "
    "المقروءة إطلاقاً اكتبها UNCLEAR، وغير المؤكدة المرجَّحة اكتبها "
    "UNCERTAIN:القيمة. أعد النص فقط بلا أي مقدمة أو تعليق أو أسوار كود."
)



# ═══ أدوات تحليل متسامحة ═══

def strip_data_prefix(b64: str) -> str:
    """قص بادئة data:image/...;base64, إن وُجدت (الصور تُنقل خاماً حسب العقد)."""
    s = (b64 or "").strip()
    if s.startswith("data:"):
        idx = s.find(",")
        if idx != -1:
            s = s[idx + 1:]
    return s


def parse_json_tolerant(text: str) -> Optional[Any]:
    """
    تحليل JSON متسامح: قص أسوار ```json، ثم أول { وآخر }.
    يعيد None عند الفشل (لا تخمين — الغموض يُعلَّم).
    """
    if not text:
        return None
    s = text.strip()
    s = re.sub(r"^```(?:json)?\s*", "", s)
    s = re.sub(r"\s*```$", "", s).strip()
    for candidate in (s,):
        try:
            return json.loads(candidate)
        except (json.JSONDecodeError, ValueError):
            pass
    start, end = s.find("{"), s.rfind("}")
    if start != -1 and end > start:
        try:
            return json.loads(s[start:end + 1])
        except (json.JSONDecodeError, ValueError):
            return None
    return None


def parse_csv_tolerant(text: str) -> List[List[str]]:
    """تحليل CSV متسامح من رد النموذج (يتجاهل أسوار الكود والأسطر الفارغة الطرفية)."""
    if not text:
        return []
    s = text.strip()
    s = re.sub(r"^```(?:csv)?\s*", "", s)
    s = re.sub(r"\s*```$", "", s).strip()
    rows = []
    for row in csv.reader(io.StringIO(s)):
        if any((c or "").strip() for c in row):
            rows.append([(_norm_unclear_cell(c) if c is not None else "") for c in row])
    # حذف سطور ترويسة/شرح شائعة من النماذج ("CSV", "Row 1" ...)
    while rows and len(rows[0]) == 1 and rows[0][0].lower().startswith(("csv", "row", "```")):
        rows.pop(0)
    return rows


_DASH_ONLY_RE = re.compile(r"^\s*[-–—_]{1,6}\s*$")


class NoTableFound(ValueError):
    """الصفحة لا تحوي جدولاً واضحاً (خطاب/نص حر) — تُرفع بدل تمرير نص كجدول."""

    error_type = "no_table"
    error_ar = (
        "لم يتعرّف النموذج على جدول في هذه الصفحة — قد تكون خطاباً أو نصاً حراً، "
        "أو أن الصورة غير واضحة/كبيرة على النموذج. جرّب «رفع الدقة» أو نموذج رؤية "
        "أقوى، وإن كانت الصفحة نصاً فاستخدم تبويب «استخراج المحتوى» لنسخه حرفياً. "
        "(لم تُعرض شبكة وهمية بدل الجدول.)"
    )


def is_no_table_signal(text: str) -> bool:
    """النموذج أعلن صراحةً أن الصورة ليست جدولاً (تعليمة NO_TABLE في البرومبت)."""
    s = (text or "").strip().strip("`*_ .،:؛").upper()
    return s == "NO_TABLE" or s.startswith("NO_TABLE")


def looks_like_table_rows(rows: List[List[str]]) -> bool:
    """حكم بنيوي: هل المخرجات شبكة جدول فعلاً أم نص حر مقسوم بفواصل؟

    الإشارات: عمودان+، أغلب الصفوف متعددة الخلايا، عمود نمطي (modal) ثابت،
    وخلايا قصيرة لا فقرات (صفحة خطاب تُقسَّم لصفوف طويلة متباينة العمود).
    """
    if not rows:
        return False
    counts = [len([c for c in r if (c or "").strip()]) for r in rows]
    max_cols = max(counts)
    if max_cols < 2:
        return False
    multi = sum(1 for c in counts if c >= 2)
    if multi < max(2, (len(rows) + 1) // 2):
        return False
    modal, freq = Counter(counts).most_common(1)[0]
    if modal < 2:
        return False
    # جدول حقيقي: عمود نمطي يغطي أغلب الصفوف (يُتسامح مع 4+ أعمدة في الجداول المدمجة)
    if freq / float(len(rows)) < 0.6 and max_cols < 4:
        return False
    cells = [c.strip() for r in rows for c in r if (c or "").strip()]
    if not cells:
        return False
    lens = sorted(len(c) for c in cells)
    median = lens[len(lens) // 2]
    # خلايا الجداول قصيرة؛ فقرة خطاب طويلة. الاستثناء: جداول كثيرة الأعمدة.
    return not (median > 70 and max_cols < 4)


def _norm_unclear_cell(cell: str) -> str:
    """تطبيع الغموض: الشرطة المنفردة (---- / —) التي تكتبها النماذج لخلية
    غير مقروءة → UNCLEAR (تعلّم الغموض — لا تخمين ولا تصحيح قيمة)."""
    t = (cell or "").strip()
    if t and _DASH_ONLY_RE.fullmatch(t):
        return "UNCLEAR"
    return t


# ═══ خطة بديل للصفحات الطويلة: تقسيم عمودي + دمج الأجزاء ═══
# المزودات المجانية تقطع التوليد الطويل (~280ث) فيفشل استخراج صفحة واحدة
# فيها 54+ صفاً كثيفاً. التقسيم لنصفين يقلّص حجم المخرجات تحت حد البوابة،
# والدمج يعيد ترتيب الصفوف كما هي — لا تصحيح ولا تخمين لأي قيمة.

def split_image_vertical(b64: str, split_ratio: float = 0.52,
                         overlap_ratio: float = 0.06) -> List[str]:
    """تقسيم صورة عمودياً إلى نصفين مع تداخل بسيط حتى لا يُقطع صف limitي.
    يعيد [النصف_العلوي، النصف_السفلي] بـ jpeg base64، أو [] إن لم يستحق التقسيم."""
    try:
        import cv2
        import numpy as np
    except ImportError:  # البيئة بلا cv2 — لا تقسيم (تُترك الخطة الأصلية)
        return []
    try:
        data = base64.b64decode(strip_data_prefix(b64))
        img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return []
        h = img.shape[0]
        if h < 400:  # جزء قصير جداً — التقسيم يزيد الكلفة بلا نفع
            return []
        mid = int(h * split_ratio)
        ov = max(20, int(h * overlap_ratio))
        halves = (img[: mid + ov], img[mid - ov:])
        out: List[str] = []
        for half in halves:
            ok, buf = cv2.imencode(".jpg", half,
                                   [int(cv2.IMWRITE_JPEG_QUALITY), 92])
            if ok and buf is not None:
                out.append(base64.b64encode(buf.tobytes()).decode())
        return out if len(out) == 2 else []
    except Exception:  # noqa: BLE001 — فشل التقسيم لا يفشل الطلب الأصلي
        return []


def split_image_bands(b64: str, n_parts: int = 3,
                      overlap_ratio: float = 0.05) -> List[str]:
    """تقسيم صورة عمودياً إلى n أجزاء متداخلة (تغطي الصفحة كاملة بلا فقد صفوف).
    يعيدها بالترتيب، أو [] إن كان التقسيم غير مستحق/فاشل."""
    try:
        import cv2
        import numpy as np
    except ImportError:
        return []
    try:
        data = base64.b64decode(strip_data_prefix(b64))
        img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return []
        h = img.shape[0]
        if h < 900:
            return []
        n = max(2, min(n_parts, 6))
        ov = max(20, int(h * overlap_ratio))
        step = h / n
        out: List[str] = []
        for i in range(n):
            y0 = max(0, int(i * step) - (0 if i == 0 else ov))
            y1 = int((i + 1) * step) + (0 if i == n - 1 else ov)
            part = img[y0:y1]
            ok, buf = cv2.imencode(".jpg", part,
                                   [int(cv2.IMWRITE_JPEG_QUALITY), 92])
            if not (ok and buf is not None):
                continue
            out.append(base64.b64encode(buf.tobytes()).decode())
        return out if len(out) == n else []
    except Exception:  # noqa: BLE001
        return []


def _csv_field(v: str) -> str:
    return '"' + v.replace('"', '""') + '"' if any(c in v for c in ',"\n\r') else v


def stitch_table_parts(texts: List[str]) -> str:
    """دمج أجزاء CSV لنفس الجدول بالترتيب: إزالة تكرار الترويسة من الأجزاء اللاحقة."""
    grids = [parse_csv_tolerant(t) for t in texts if (t or "").strip()]
    grids = [g for g in grids if g]
    if not grids:
        return ""
    header = grids[0][0]
    rows: List[List[str]] = list(grids[0])
    for g in grids[1:]:
        # تداخل التقسيم قد يعيد الصف الحدي مرتين — أزل التكرار الحدي أيضاً
        start = 0
        while start < len(g) and (g[start] == header or g[start] in rows):
            start += 1
        rows.extend(g[start:])
    if len(rows) <= 1:
        return ""
    return "\n".join(",".join(_csv_field(c) for c in row) for row in rows)


# ═══ استدعاء مزودات OpenAI-compatible (openai SDK) — كل المزودات بلا استثناء ═══

class ProviderError(RuntimeError):
    """خطأ مزود مصنف — يمنع إعادة المحاولات العبثية ويسمح بتسلسل تراجع واعٍ (15.10.5)."""
    def __init__(self, message, error_type):
        super().__init__(message)
        self.error_type = error_type  # ProviderErrorType


def _call_openai_compat(images_b64: List[str], prompt: str, model: str,
                        base_url: Optional[str], api_key: Optional[str],
                        timeout: float,
                        prepared_images: Optional[List[Tuple[str, str, dict]]] = None) -> str:
    """chat.completions مع عناصر نص + صور متعددة (يدعم الصورتين في رسالة واحدة).
    يُسوَّى الرابط أولاً: إن لصق المستخدم نقطة نهاية كاملة (مثل
    https://api.unorouter.com/v1/images/generations) نستخرج جذر الـ API (/v1)
    وإلا فسيُبنى POST /v1/images/generations/chat/completions → 404.
    الصور تُحضَّر عبر modelimg: صيغة حقيقية + اتجاه + RGB + تصغير + سقف حجم،
    لأن بوابات :free تتجاهل المرفقات الكبيرة/غير المتوقعة وترد «لا أرى الصور»."""
    client = openai.OpenAI(
        api_key=api_key or "ollama",
        base_url=normalize_base_url(base_url) or "http://localhost:11434/v1",
        timeout=timeout,
    )
    prepared = prepared_images if prepared_images is not None else \
        modelimg.prepare_images(images_b64)
    content: List[dict] = [{"type": "text", "text": prompt}]
    for b64, mime, _meta in prepared:
        content.append({
            "type": "image_url",
            "image_url": {"url": f"data:{mime or 'image/jpeg'};base64,{strip_data_prefix(b64)}"},
        })
    resp = client.chat.completions.create(
        model=model,
        messages=[{"role": "user", "content": content}],
    )
    # عدّاد التوكنز المحلي: البوابات (new-api) لا تعرض توكنز كل نموذج عبر API،
    # لكن كل استجابة تحمل usage — نسجّله ونلخّصه في فحص الرصيد.
    try:
        host = urlsplit(normalize_base_url(base_url)).netloc
        u = getattr(resp, "usage", None)
        pt = int(getattr(u, "prompt_tokens", 0) or 0) if u is not None else 0
        ct = int(getattr(u, "completion_tokens", 0) or 0) if u is not None else 0
        tt = getattr(u, "total_tokens", None) if u is not None else None
        text_out = ""
        choices0 = getattr(resp, "choices", None) or []
        if choices0:
            msg0 = getattr(choices0[0], "message", None)
            text_out = getattr(msg0, "content", "") or ""
        if pt or ct:
            token_usage.record(host, model, pt, ct, tt)
        elif text_out:
            # بعض القنوات تحذف usage — تقدير من طول النص (معلَّم estimated)
            token_usage.record(host, model, 0, max(1, len(text_out) // 4),
                               estimated=True)
    except Exception:  # noqa: BLE001 — العدّاد لا يُسقط الطلب
        pass
    choices = getattr(resp, "choices", None) or []
    if not choices:
        return ""
    message = getattr(choices[0], "message", None)
    return getattr(message, "content", "") or ""


# ═══ نقطة الدخول الموحدة مع retry أسّي ×3 (1s, 2s, 4s) ═══

def call_vl(images_b64: List[str], provider: str, model: str,
            base_url: Optional[str] = None, api_key: Optional[str] = None,
            prompt: str = "", timeout: float = 120.0,
            max_attempts: int = 3) -> Tuple[str, int]:
    """
    استدعاء VL عبر مزودات OpenAI-compatible (كل المزودات بما فيها Z.ai — مزود عادي
    مثل غيره: base_url + api_key) مع إعادة المحاولة الأسية ×3 (1s, 2s, 4s).
    يدعم عناصر صور متعددة في رسالة واحدة (openai SDK)؛ دمج وجهي كرت الميكانيك
    يتم في Python عند الحاجة (انظر merge_faces).
    يعيد (text, attempts). يرفع ProviderError (مصنّفاً بـ error_type) عند فشل
    المحاولات، وفوراً بلا ×3 إن كان النوع GEO_BLOCKED/AUTH_INVALID (لا فائدة من إعادة المحاولة).
    """
    images_b64 = [strip_data_prefix(b) for b in (images_b64 or []) if (b or "").strip()]
    if not images_b64:
        raise ValueError("لا توجد صورة صالحة في images_b64")
    if not prompt:
        raise ValueError("البرومبت مطلوب")

    last_err: Optional[Exception] = None
    for attempt in range(1, max_attempts + 1):
        try:
            text = _call_openai_compat(images_b64, prompt, model,
                                       base_url, api_key, timeout)
            if (text or "").strip():
                # ردّ اعتذار «لا أرى المرفقات»: بعض بوابات :free تتجاهل الصور.
                # المحاولة الأولى: نُعيد الترميز بصورة أصغر/أبسط (1280px، جودة 72)
                # ثم نعيد الإرسال مرة واحدة — كثيراً ما يُحلّ الرفض بتقليل الحمولة.
                if _looks_like_image_refusal(text):
                    # سلّم تصغير تدريجي: البوابات قد تُسقط المرفقات الكبيرة على بعض
                    # النسخ العلوية وتقبلها على غيرها — نعيد الإرسال بحجمين أصغر
                    # قبل إعلان الفشل (بلا تغيير النموذج).
                    for edge, q in ((1100, 78), (850, 74)):
                        compact = modelimg.prepare_images(
                            images_b64, max_edge=edge, quality=q, total_mb=0.9)
                        retry_text = _call_openai_compat(
                            images_b64, prompt, model, base_url, api_key, timeout,
                            prepared_images=compact)
                        if not (retry_text or "").strip():
                            continue
                        if _looks_like_image_refusal(retry_text) or \
                                is_no_table_signal(retry_text):
                            # لم يرَ الصورة فعلاً (أو تجاهلها فادّعى عدم وجود جدول)
                            continue
                        return retry_text, attempt
                    raise ProviderError(
                        "لم يستقبل النموذج الصور المرفقة حتى بعد إعادة إرسالها "
                        "بأحجام أصغر (1100px و850px) وصيغة JPEG سليمة — البوابة "
                        "تُسقط المرفقات على النموذج الحالي. جرّب نموذج رؤية آخر "
                        "(مثل gemini-3-flash:free) أو أعد المحاولة بعد قليل.",
                        ProviderErrorType.IMAGE_NOT_RECEIVED)
                return text, attempt
            raise ValueError("استجابة فارغة من النموذج")
        except ProviderError:
            raise  # مُصنَّف نهائياً — لا يُعاد استدعاء نفس النموذج بلا فائدة
        except (TimeoutError, RuntimeError, ValueError,
                openai.APIConnectionError, openai.RateLimitError,
                openai.InternalServerError) as e:
            last_err = e
        except Exception as e:  # noqa: BLE001 — أي خطأ آخر يدخل حلقة إعادة المحاولة
            last_err = e
        # 15.10.5: صنّف الخطأ — الحظر الجغرافي/المفتاح الخاطئ بلا فائدة من إعادة
        # المحاولة على نفس المزود، يُرفع فوراً (بلا استكمال ×3 وبلا نوم).
        et = classify_exception(last_err)
        if et in (ProviderErrorType.GEO_BLOCKED, ProviderErrorType.AUTH_INVALID,
                  ProviderErrorType.CONSENT_REQUIRED,
                  ProviderErrorType.MODEL_UNSUPPORTED):
            raise ProviderError(
                f"فشل استدعاء النموذج (المحاولة {attempt}/{max_attempts}) — "
                f"[{et.value}]: {last_err}", et)
        if attempt < max_attempts:
            time.sleep(2 ** (attempt - 1))  # 1s, 2s, 4s
    raise ProviderError(
        f"فشل استدعاء النموذج بعد {max_attempts} محاولات: {last_err}",
        classify_exception(last_err))


# ═══ تحليل نتائج الحقول للميكانيك (وجهين أو أكثر) ═══

def normalize_fields(obj: Any) -> dict:
    """تطبيع رد JSON إلى {13 مفتاح: string} — نقل حرفي بلا تصحيح."""
    fields = {k: "" for k in [
        "vehicle_symbol", "chassis_no", "engine_no", "engine_capacity",
        "manufacture_date", "category", "plate_no", "maker", "model",
        "fuel", "governorate", "passengers", "type"]}
    if isinstance(obj, dict):
        for k in fields:
            v = obj.get(k, "")
            if v is None:
                v = ""
            fields[k] = str(v)
    return fields


def merge_faces(face_fields: List[dict]) -> dict:
    """
    دمج وجهي كرت الميكانيك: اتحاد الحقول؛ تعارض بين وجهين ← علم تعارض (7.4).
    يُختار أول قيمة غير فارغة — لا تصحيح ولا تخمين أبداً.
    """
    merged = {k: "" for k in [
        "vehicle_symbol", "chassis_no", "engine_no", "engine_capacity",
        "manufacture_date", "category", "plate_no", "maker", "model",
        "fuel", "governorate", "passengers", "type"]}
    conflicts: List[str] = []
    for k in merged:
        vals = []
        for f in face_fields:
            v = (f.get(k, "") or "").strip()
            if v and v not in vals:
                vals.append(v)
        if len(vals) == 1:
            merged[k] = vals[0]
        elif len(vals) > 1:
            merged[k] = vals[0]
            conflicts.append(k)
    return {"fields": merged, "conflicts": conflicts}


def async_retry_sleep(attempt: int) -> None:
    """نوم غير حاجب بين المحاولات (للاستخدام المستقبلي داخل asyncio)."""
    asyncio.sleep(2 ** (attempt - 1))
