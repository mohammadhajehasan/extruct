/**
 * cell-marks.ts — علامات الثقة في خلايا الجداول.
 *
 * اصطلاح النموذج:
 *   - خلية غير مقروءة تماماً            → UNCLEAR
 *   - خلية غير مؤكدة لكنها مُرجَّحة      → UNCERTAIN:القيمة
 *
 * تُعرض الخليتان باللون الأحمر في الشبكة ليصحّحهما المستخدم قبل التصدير،
 * وتُزال بادئة UNCERTAIN عند التصدير حتى يخرج الملف نظيفاً.
 */

const UNCLEAR_RE = /^UNCLEAR\b/i;
const UNCERTAIN_RE = /^UNCERTAIN\b\s*:?\s*/i;
// النماذج تكتب أحياناً شرطةً منفردة (---- / —) لخلية غير مقروءة بدل UNCLEAR —
// نفس الغموض، فتُعلَّم UNCLEAR لتظهر حمراء للمستخدم للتأكيد (لا تخمين).
const DASH_ONLY_RE = /^[\s]*[-–—_]{1,6}[\s]*$/;

/** تطبيع خلية عابرة: الشرطات المنفردة → UNCLEAR (تعلّم الغموض لا تصحيح). */
export function normalizeUnclearCell(value: string): string {
  const t = (value ?? "").trim();
  if (t && DASH_ONLY_RE.test(t)) return "UNCLEAR";
  return value ?? "";
}

export type CellMark = "none" | "unclear" | "uncertain";

/** نوع العلامة في خلية خام (كما وردت من النموذج/المخزن). */
export function getCellMark(value: string | null | undefined): CellMark {
  const t = (value ?? "").trim();
  if (!t) return "none";
  if (UNCLEAR_RE.test(t)) return "unclear";
  if (UNCERTAIN_RE.test(t)) return "uncertain";
  return "none";
}

/** هل الخلية معلَّمة (غير مؤكدة أو غير مقروءة)؟ */
export function isMarkedCell(value: string | null | undefined): boolean {
  return getCellMark(value) !== "none";
}

/**
 * القيمة المعروضة للمستخدم: تُزال بادئة UNCERTAIN فقط،
 * وتبقى UNCLEAR كما هي لتوضيح أن الخلية غير مقروءة.
 */
export function cellDisplayValue(value: string | null | undefined): string {
  const raw = value ?? "";
  if (getCellMark(raw) === "uncertain") return raw.trim().replace(UNCERTAIN_RE, "").trim();
  return raw.trim();
}

/** القيمة الصالحة للتصدير/الدمج: تُزال بادئة UNCERTAIN (تبقى UNCLEAR كما هي). */
export function stripCellMark(value: string | null | undefined): string {
  return cellDisplayValue(value);
}

export function stripMarkedHeaders(headers: string[]): string[] {
  return headers.map(stripCellMark);
}

export function stripMarkedRows(rows: string[][]): string[][] {
  return rows.map((row) => row.map(stripCellMark));
}

export interface CellMarkCount {
  unclear: number;
  uncertain: number;
  total: number;
}

/** إحصاء الخلايا المعلَّمة في شبكة كاملة (بما فيها الترويسة). */
export function countCellMarks(grid: string[][]): CellMarkCount {
  let unclear = 0;
  let uncertain = 0;
  for (const row of grid) {
    for (const cell of row) {
      const mark = getCellMark(cell);
      if (mark === "unclear") unclear++;
      else if (mark === "uncertain") uncertain++;
    }
  }
  return { unclear, uncertain, total: unclear + uncertain };
}
