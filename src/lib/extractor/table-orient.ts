/**
 * table-orient.ts — تهيئة اتجاه أعمدة جدول مستخرج إلى الترتيب المنطقي العربي.
 *
 * النماذج تختلف بين التشغيلات: بعضها ينسخ الأعمدة بترتيبها البصري في الصورة
 * (أقصى اليسار أولاً) وبعضها بالترتيب المنطقي (أقصى اليمين أولاً). نكتشف عمود
 * الترقيم «م» (أعداد صرفة 3 خانات أو أقل) — إن وقع في آخر الأعمدة عكسنا الجدول
 * ليعود الترتيب المنطقي (م أولاً) وهو ما يُخزَّن ويُعرض ويُصدَّر.
 *
 * الجداول بلا أعمدة رقمية تبقى كما أعادها النموذج — وزر «عكس الأعمدة» في بطاقة
 * الجدول يتيح للمستخدم التصحيح اليدوي.
 */

export function orientTableGrid(grid: string[][]): string[][] {
  if (grid.length < 2) return grid;
  // الاتجاه المنطقي يخص الجداول العربية (RTL) — الجداول اللاتينية تُترك كما هي
  // حتى لو انتهت بأعمدة أرقام (هواتف/مبالغ).
  const hasArabic = grid.some((r) => r.some((c) => /[\u0600-\u06FF]/.test(c ?? "")));
  if (!hasArabic) return grid;
  const width = Math.max(...grid.map((r) => r.length));
  const colIntRatio = (idx: number) => {
    let ints = 0;
    let total = 0;
    // تجاهل صف الترويسة (أول صف) — عناوين الجداول كلمات لا أرقام
    for (let ri = 1; ri < grid.length; ri++) {
      const v = (grid[ri]?.[idx] ?? "").trim();
      if (!v) continue;
      total++;
      if (/^\d{1,4}$/.test(v)) ints++;
    }
    return total >= 3 ? ints / total : 0;
  };
  const firstInt = colIntRatio(0);
  const lastInt = width > 1 ? colIntRatio(width - 1) : 0;
  if (firstInt >= 0.6 && firstInt > lastInt) return grid; // منطقي أصلاً
  if (lastInt >= 0.6 && lastInt > firstInt) {
    return grid.map((r) => r.slice().reverse());
  }
  return grid;
}
