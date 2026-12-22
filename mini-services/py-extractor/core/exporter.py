# -*- coding: utf-8 -*-
"""
core/exporter.py — المصدّر: CSV utf-8-sig + Excel RTL منسق (openpyxl)
+ Word RTL منسق (python-docx) + PDF عربي RTL (reportlab + Amiri).

المصدر: الخطة الحاكمة v7.1 — الجزء 9 + عقد API (/api/export).
XLSX: RTL، ترويسة fill 1F4E78 بخط أبيض عريض، حدود، عرض أعمدة تلقائي، تجميد A2.
DOCX: جدول Table Grid RTL (bidiVisual)، ترويسة fill 1F4E78، أفقية عند >8 أعمدة.
PDF: صفحة أفقية عند >6 أعمدة، خط Amiri مضمّن (OFL)، تشكيل عربي صحيح
     (arabic_reshaper + bidi)، ترويسة تتكرر عبر الصفحات، اتجاه أعمدة من اليمين.

حماية التصدير (أمني):
- أي قيمة نصية تبدأ بصيغة Excel (=، @، Tab، CR) أو إشارة +/− متبوعة بنص
  (لا رقم) تُحيَّد حتى لا تُنفَّذ عند فتح الملف في Excel/Sheets.
  * CSV: تُسبق بعلامة اقتباس مفردة `'` (تحييد قياسي متوافق مع Excel).
  * XLSX: تُكتب كنص صريح (data_type="s") بالإبقاء على القيمة كما هي.
  * DOCX/PDF: لا تنفيذ صيغ أصلاً — القيمة تُعرض كما هي.
- الصفوف تُوسَّع للعرض الكامل للأعمدة (لا قصّ صامت للبيانات الزائدة).
"""
import csv
import io
import os
import re
import sys
import time
from typing import List, Tuple

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

HEADER_FILL = PatternFill("solid", fgColor="1F4E78")
HEADER_FONT = Font(color="FFFFFF", bold=True)
THIN = Side(style="thin", color="B0B0B0")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
HEADER_HEX = "1F4E78"  # نفس لون ترويسة XLSX — توحيد الهوية في كل الصيغ

MECHANIC_EXTRA_HEADERS = ["الفئة", "المصدر"]

# بادئة عدم اليقين التي يضعها النموذج قبل القيمة المُرجَّحة (UNCERTAIN:value).
# تُعرض حمراء للمستخدم داخل التطبيق، لكنها تُزال من الملف المُصدَّر.
_UNCERTAIN_PREFIX = re.compile(r"^\s*UNCERTAIN\b\s*:?\s*", re.IGNORECASE)

# خلايا تبدو صيغًا — يجب تحييدها لمنع Formula Injection
_FORMULA_LEAD = ("=", "@", "\t", "\r", "\n")
_NUMERIC_ONLY = re.compile(r"^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)$")

# مجلد الخطوط المضمّنة (Amiri — رخصة OFL، ملف OFL-Amiri.txt بجانبها)
# يبحث بالترتيب: EXTRACTOR_ASSETS_DIR ثم حزمة PyInstaller (_MEIPASS) ثم مسار المصدر.
def _resolve_fonts_dir() -> str:
    candidates = []
    _env_assets = os.environ.get("EXTRACTOR_ASSETS_DIR")
    if _env_assets:
        candidates.append(os.path.join(_env_assets, "fonts"))
    _meipass = getattr(sys, "_MEIPASS", None)
    if _meipass:
        candidates.append(os.path.join(_meipass, "assets", "fonts"))
    candidates.append(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                                   "assets", "fonts"))
    for _c in candidates:
        if os.path.isfile(os.path.join(_c, "Amiri-Regular.ttf")):
            return _c
    return candidates[-1]

_FONTS_DIR = _resolve_fonts_dir()
_AMIRI_REGULAR = os.path.join(_FONTS_DIR, "Amiri-Regular.ttf")
_AMIRI_BOLD = os.path.join(_FONTS_DIR, "Amiri-Bold.ttf")


def strip_uncertain_marker(value: str) -> str:
    """إزالة بادئة UNCERTAIN (علامة تدقيق) حتى يخرج الملف النهائي نظيفاً."""
    return _UNCERTAIN_PREFIX.sub("", str(value), count=1)


# نسخة شاملة للمحتوى الحرّ: العلامة قد ترد وسط السطر لا في بدايته فقط
_UNCERTAIN_ANY = re.compile(r"\bUNCERTAIN\b\s*:?\s*", re.IGNORECASE)


def strip_uncertain_anywhere(value: str) -> str:
    return _UNCERTAIN_ANY.sub("", str(value))


def _needs_text_guard(value: str) -> bool:
    """هل تحتاج القيمة إلى تحييد صيغة عند التصدير؟

    نتحفّظ على الأرقام السالبة/الموجبة الحقيقية (مثل ‎-5‎ أو ‎+3.5‎) لأن Excel
    يعرضها أرقامًا ولا ينفّذها، ونحيّد فقط ما قد يُفسَّر صيغة.
    """
    v = value or ""
    if not v:
        return False
    if v.startswith(_FORMULA_LEAD):
        return True
    if v[0] in "+-" and len(v) > 1 and not _NUMERIC_ONLY.match(v):
        return True
    return False


def _csv_cell(value: str) -> str:
    """قيمة جاهزة لـCSV مع تحييد الصيغ (بادئة اقتباس مفردة)."""
    v = strip_uncertain_marker(value)
    return "'" + v if _needs_text_guard(v) else v


def _rectangularize(headers: List[str], rows: List[List[str]]) -> Tuple[List[str], List[List[str]]]:
    """يجعل كل الصفوف بطول الأعمدة الكامل بلا قصّ: يوسّع الترويسة عند الحاجة."""
    headers = list(headers or [])
    rows = [list(r) for r in (rows or [])]
    width = max([len(headers)] + [len(r) for r in rows]) if rows else len(headers)
    if width > len(headers):
        headers = headers + [f"عمود {i + 1}" for i in range(len(headers), width)]
    if width:
        rows = [(r + [""] * width)[:width] for r in rows]
    return headers, rows


def export_csv(headers: List[str], rows: List[List[str]]) -> bytes:
    """CSV بترميز utf-8-sig (متوافق مع Excel العربي) مع تحييد الصيغ."""
    headers, rows = _rectangularize(headers, rows)
    buf = io.StringIO()
    w = csv.writer(buf)  # فواصل قياسية
    if headers:
        w.writerow([_csv_cell(h) for h in headers])
    for r in rows:
        w.writerow([_csv_cell(c) for c in r])
    return buf.getvalue().encode("utf-8-sig")


def _auto_width(ws, headers: List[str], rows: List[List[str]]) -> None:
    """عرض أعمدة تلقائي (أطول قيمة + 2، بسقف معقول)."""
    for col_idx in range(1, len(headers) + 1):
        longest = len(str(headers[col_idx - 1] or ""))
        for r in rows[:500]:
            if col_idx <= len(r):
                longest = max(longest, len(str(r[col_idx - 1] or "")))
        ws.column_dimensions[get_column_letter(col_idx)].width = min(longest + 2, 60)


def export_xlsx(headers: List[str], rows: List[List[str]],
                kind: str = "tables") -> bytes:
    """Excel RTL منسق حسب العقد. kind=mechanic: ورقة موحدة + عمودا الفئة والمصدر."""
    if kind == "mechanic":
        for extra in MECHANIC_EXTRA_HEADERS:
            if extra not in headers:
                headers = headers + [extra]
    headers, rows = _rectangularize(headers, rows)

    wb = Workbook()
    ws = wb.active
    ws.title = "ميكانيك" if kind == "mechanic" else "جداول"
    ws.sheet_view.rightToLeft = True  # RTL

    if headers:
        ws.append([strip_uncertain_marker(str(h)) for h in headers])
        for cell in ws[1]:
            cell.fill = HEADER_FILL
            cell.font = HEADER_FONT
            cell.alignment = Alignment(horizontal="center", vertical="center")
            cell.border = BORDER
    for r in rows:
        ws.append(["" if c is None else strip_uncertain_marker(str(c)) for c in r])

    # تحييد أي خلية بدأت كصيغة: نجبرها نصًا صريحًا مع الإبقاء على القيمة كما هي.
    for row in ws.iter_rows(min_row=1, max_row=max(ws.max_row, 1),
                            max_col=max(len(headers), 1)):
        for cell in row:
            if isinstance(cell.value, str) and _needs_text_guard(cell.value):
                cell.data_type = "s"  # inlineStr بدل <f> — لا تُنفَّذ
            cell.border = BORDER
            if cell.row > 1:
                cell.alignment = Alignment(horizontal="right", vertical="center")

    if headers:
        ws.freeze_panes = "A2"  # تجميد صف الترويسة
        _auto_width(ws, headers, rows)

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def export_docx(headers: List[str], rows: List[List[str]],
                kind: str = "tables") -> bytes:
    """Word RTL منسق حسب العقد. kind=mechanic: ورقة موحدة + عمودا الفئة والمصدر.
    لا تنفيذ صيغ في Word — القيم نصية كما هي (UNCERTAIN تُزال، UNCLEAR تبقى)."""
    from docx import Document
    from docx.enum.section import WD_ORIENT
    from docx.enum.table import WD_TABLE_ALIGNMENT
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor

    if kind == "mechanic":
        for extra in MECHANIC_EXTRA_HEADERS:
            if extra not in headers:
                headers = headers + [extra]
    headers, rows = _rectangularize(headers, rows)

    doc = Document()
    # صفحة أفقية عند >8 أعمدة — جداول المركبات (8 أعمدة) تُقرأ أفضل أفقياً
    if len(headers) > 8:
        sec = doc.sections[0]
        sec.orientation = WD_ORIENT.LANDSCAPE
        sec.page_width, sec.page_height = sec.page_height, sec.page_width
    sec = doc.sections[0]
    sec.left_margin = sec.right_margin = Cm(1.2)
    sec.top_margin = sec.bottom_margin = Cm(1.2)

    table = doc.add_table(rows=1 + len(rows), cols=len(headers))
    table.style = "Table Grid"  # حدود كاملة
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    # RTL: ترتيب الأعمدة من اليمين لليسار داخل Word
    tbl_pr = table._tbl.tblPr
    bidi = OxmlElement("w:bidiVisual")
    tbl_pr.append(bidi)

    def _fill_cell(cell, text, header=False):
        cell.text = text
        p = cell.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        for run in p.runs:
            run.font.size = Pt(11 if header else 10)
            run.font.name = "Arial"  # خط آمن بكل الأنظمة ويدعم العربية
            run._element.rPr.rFonts.set(qn("w:cs"), "Arial")
            if header:
                run.font.bold = True
                run.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)
        if header:
            # تظليل خلايا الترويسة بلون الهوية نفسه (XLSX 1F4E78)
            shd = OxmlElement("w:shd")
            shd.set(qn("w:val"), "clear")
            shd.set(qn("w:fill"), HEADER_HEX)
            cell._tc.get_or_add_tcPr().append(shd)

    if headers:
        for j, h in enumerate(headers):
            _fill_cell(table.rows[0].cells[j], strip_uncertain_marker(str(h)), header=True)
        # تكرار صف الترويسة عند امتداد الجدول لعدة صفحات
        tr_pr = table.rows[0]._tr.get_or_add_trPr()
        tbl_header = OxmlElement("w:tblHeader")
        tbl_header.set(qn("w:val"), "true")
        tr_pr.append(tbl_header)
    for i, r in enumerate(rows, start=1):
        for j, c in enumerate(r):
            _fill_cell(table.rows[i].cells[j], "" if c is None else strip_uncertain_marker(str(c)))

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def export_pdf(headers: List[str], rows: List[List[str]],
               kind: str = "tables") -> bytes:
    """PDF عربي RTL بخط Amiri المضمّن (OFL). تشكيل صحيح عبر arabic_reshaper+bidi،
    ترويسة تتكرر عبر الصفحات، وصفحة أفقية عند >6 أعمدة."""
    from bidi.algorithm import get_display
    import arabic_reshaper
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import LongTable, Paragraph, SimpleDocTemplate, TableStyle

    if kind == "mechanic":
        for extra in MECHANIC_EXTRA_HEADERS:
            if extra not in headers:
                headers = headers + [extra]
    headers, rows = _rectangularize(headers, rows)

    if not os.path.isfile(_AMIRI_REGULAR):
        raise ValueError("الخط العربي (Amiri) غير موجود في assets/fonts — ملف ناقص من النشر")
    pdfmetrics.registerFont(TTFont("Amiri", _AMIRI_REGULAR))
    if os.path.isfile(_AMIRI_BOLD):
        pdfmetrics.registerFont(TTFont("Amiri-Bold", _AMIRI_BOLD))
        header_font = "Amiri-Bold"
    else:
        header_font = "Amiri"

    def _rtl(s: str) -> str:
        """تشكيل عربي صحيح للعرض في PDF (يُطبَّق على كل النصوص — آمن للأرقام)."""
        if not (s or "").strip():
            return ""
        return get_display(arabic_reshaper.reshape(s))

    body_style = ParagraphStyle("body", fontName="Amiri", fontSize=10, leading=13)
    head_style = ParagraphStyle("head", fontName=header_font, fontSize=11, leading=14,
                                textColor=colors.white)
    # RTL: عكس ترتيب الأعمدة — العمود الأول منطقياً يظهر أقصى اليمين
    rev_headers = [Paragraph(f"<b>{_rtl(strip_uncertain_marker(str(h)))}</b>", head_style)
                   for h in headers[::-1]]
    data = [rev_headers] if headers else []
    for r in rows:
        data.append([
            Paragraph(_rtl(strip_uncertain_marker("" if c is None else str(c))), body_style)
            for c in r[::-1]
        ])

    pagesize = landscape(A4) if len(headers) > 6 else A4
    buf = io.BytesIO()
    doc_tpl = SimpleDocTemplate(buf, pagesize=pagesize,
                                topMargin=36, bottomMargin=36,
                                leftMargin=24, rightMargin=24)
    t = LongTable(data, repeatRows=1 if headers else 0, colWidths=None)
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#" + HEADER_HEX)),
        ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#B0B0B0")),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("ALIGN", (0, 0), (-1, -1), "RIGHT"),   # RTL: محاذاة يمين للكل
        ("LEFTPADDING", (0, 0), (-1, -1), 5),
        ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 3),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
        # تظليل متناوب خفيف للصفوف — يسهّل قراءة الجداول الطويلة
        *[("BACKGROUND", (0, i), (-1, i), colors.HexColor("#F2F5F8"))
          for i in range(2, len(data), 2)],
    ]))
    doc_tpl.build([t] if data else [])
    return buf.getvalue()


def export(kind: str, fmt: str, headers: List[str], rows: List[List[str]]) -> tuple:
    """نقطة الدخول: يعيد (filename, bytes, media_type).

    kind: tables | mechanic | content — يحدد اسم الملف فقط (الميكانيك يضيف
    عمودَي الفئة والمصدر في المصدّرات). المحتوى الحرّ يُصدَّر كصفوف [المصدر, المحتوى].
    """
    kind = kind if kind in ("tables", "mechanic", "content") else "tables"
    # المحتوى الحرّ: علامة UNCERTAIN قد ترد وسط السطر — تُزال أينما وردت
    # (UNCLEAR تبقى لتظهر الحاجة للتدقيق).
    if kind == "content":
        headers = [strip_uncertain_anywhere(h) for h in headers]
        rows = [[strip_uncertain_anywhere(c) for c in r] for r in rows]
    ts = time.strftime("%Y%m%d_%H%M%S")
    if fmt == "xlsx":
        return (f"{kind}_{ts}.xlsx", export_xlsx(headers, rows, kind),
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    if fmt == "docx":
        return (f"{kind}_{ts}.docx", export_docx(headers, rows, kind),
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    if fmt == "pdf":
        return (f"{kind}_{ts}.pdf", export_pdf(headers, rows, kind),
                "application/pdf")
    if fmt == "csv":
        return (f"{kind}_{ts}.csv", export_csv(headers, rows), "text/csv; charset=utf-8")
    raise ValueError(f"صيغة غير مدعومة: {fmt} (المسموح: csv | xlsx | docx | pdf)")
