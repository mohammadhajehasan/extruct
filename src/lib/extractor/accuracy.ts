/**
 * accuracy.ts — مؤشر تقديري لدقة/ثقة الاستخراج يظهر للمستخدم.
 *
 * الأساس الصادق المتاح: النموذج يعلّم ما لم يقرأه بثقة.
 *   - UNCLEAR        → خلية/سطر غير مقروء (تُخصم كاملة)
 *   - UNCERTAIN:...  → قيمة مُرجَّحة (تُخصم نصفاً)
 * النسبة = نسبة الخلايا/الأسطر المقروءة بثقة من الإجمالي غير الفارغ.
 *
 * تنبيه: هذه نسبة «ثقة بالنص المُستخرج» لا مطابقةً مع الحقيقة الأرضية
 * (لا يوجد أصل آلي للمقارنة)، وتُعرض بعلامة ≈ مع تلميح يوضح ذلك.
 */

import { getCellMark } from "./cell-marks";

export function accuracyFromCounts(
  total: number,
  unclear: number,
  uncertain: number
): number {
  if (total <= 0) return 100;
  const penalty = unclear + uncertain * 0.5;
  const acc = 100 * (1 - penalty / total);
  return Math.max(0, Math.min(100, Math.round(acc * 10) / 10));
}

/** دقة شبكة جدول: تُحسب على الخلايا غير الفارغة فقط. */
export function gridAccuracy(grid: string[][]): number {
  let total = 0;
  let unclear = 0;
  let uncertain = 0;
  for (const row of grid) {
    for (const cell of row) {
      if (!(cell ?? "").trim()) continue;
      total++;
      const mark = getCellMark(cell);
      if (mark === "unclear") unclear++;
      else if (mark === "uncertain") uncertain++;
    }
  }
  return accuracyFromCounts(total, unclear, uncertain);
}

/** دقة نص حُرّ (نافذة المحتوى): تُحسب على الأسطر غير الفارغة. */
export function textAccuracy(text: string): number {
  const lines = (text ?? "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length === 0) return 100;
  let unclear = 0;
  let uncertain = 0;
  for (const line of lines) {
    if (/\bUNCLEAR\b/i.test(line)) unclear++;
    else if (/\bUNCERTAIN\b/i.test(line)) uncertain++;
  }
  return accuracyFromCounts(lines.length, unclear, uncertain);
}

/** دقة حقول سجل ميكانيك: تُحسب على القيم غير الفارغة. */
export function fieldsAccuracy(values: string[]): number {
  let total = 0;
  let unclear = 0;
  let uncertain = 0;
  for (const v of values) {
    if (!(v ?? "").trim()) continue;
    total++;
    const mark = getCellMark(v);
    if (mark === "unclear") unclear++;
    else if (mark === "uncertain") uncertain++;
  }
  return accuracyFromCounts(total, unclear, uncertain);
}

/** تنسيق العرض: 100% أو خانة عشرية واحدة — بعلامة ≈ لأنها نسبة تقديرية. */
export function formatAccuracy(value: number): string {
  return value >= 100 ? "≈100%" : `≈${value.toFixed(1)}%`;
}

export const ACCURACY_TITLE =
  "نسبة تقديرية لثقة الاستخراج: الأسطر/الخلايا التي علّمها النموذج كغير مؤكدة " +
  "تُخصم من الإجمالي (UNCLEAR كاملة، UNCERTAIN نصفاً). تُحسب من المخرجات نفسها " +
  "لا من مقارنة بأصل مرجعي، لذا قد تكون أعلى من الدقة الفعلية — خصوصاً في الخط " +
  "اليدوي حيث قد لا يعلّم النموذج كل ما قرأه خطأً. راجع النص قبل الاعتماد عليه.";
