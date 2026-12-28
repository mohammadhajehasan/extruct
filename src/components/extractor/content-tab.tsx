"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Button,
  Card,
  CardContent,
  Badge,
  Progress,
  Label,
  Switch,
  Separator,
} from "@/components/extractor/ui-bundle";
import { Textarea } from "@/components/ui/textarea";
import {
  ScanText,
  Copy,
  Download,
  Loader2,
  Trash2,
  Layers,
  Clock,
  FileDown,
  FileText,
  FileSpreadsheet,
  Sparkles,
  PenLine,
  EyeOff,
  ShieldAlert,
} from "lucide-react";
import { ImageDropZone, readFileAsDataUrl } from "./image-drop-zone";
import { ImageEditor } from "./image-editor";
import { useExtractorStore } from "@/lib/extractor/store";
import { getExtractB64 } from "@/lib/extractor/imaging";
import { mapPool } from "@/lib/extractor/pool";
import { smartExtract, failoverNotice, showExtractError } from "@/lib/extractor/failover";
import { parsePdf, b64ToDataUrl, exportFile } from "@/lib/extractor/api";
import { textAccuracy } from "@/lib/extractor/accuracy";
import { AccuracyBadge } from "./accuracy-badge";
import type { EditorOp } from "@/lib/extractor/types";

interface ContentItem {
  id: string;
  name: string;
  dataUrl: string;
  /** مكدس المحرر غير الإتلافي — يشمل طمس المعلومات الحساسة */
  ops: EditorOp[];
  /** مصغرة بعد تطبيق العمليات (للعرض فقط) */
  previewUrl?: string;
  text?: string;
  chars?: number;
  elapsedMs?: number;
  /** النموذج الذي أنتج النتيجة (يُعرض كمزوّد ظاهر مثل الجداول/الميكانيك) */
  model?: string;
  /** المزوّد الذي نجح فعلياً في مسار التراجع (failover) — فارغ = المزود النشط مباشرة */
  usedProvider?: string;
  /** صورة دُمجت ضمن مستند موحّد في عنصر آخر — لا تحمل نصاً مستقلاً ولا تُصدَّر وحدها */
  merged?: boolean;
  error?: string;
}

export function ContentTab() {
  const settings = useExtractorStore((s) => s.settings);
  const [items, setItems] = useState<ContentItem[]>([]);
  const [mergeAll, setMergeAll] = useState(false);
  /** وضع الخط اليدوي: برومبت متأني حرفاً حرفاً + UNCERTAIN للمرجَّح (برومبت الخلفية) */
  const [handwriting, setHandwriting] = useState(false);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** معرّف العنصر المفتوح في محرر الصورة (طمس/قص/تدوير) */
  const [editorId, setEditorId] = useState<string | null>(null);
  /** صيغة التصدير الجارية حالياً (زر واحد مفعّل في كل مرة) */
  const [exporting, setExporting] = useState<"csv" | "xlsx" | "docx" | "pdf" | null>(null);

  const loadImageSize = (dataUrl: string): Promise<{ w: number; h: number }> =>
    new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => rej(new Error("فشل قراءة الصورة"));
      img.src = dataUrl;
    });

  // ---------- الرفع: صور متعددة + PDF بنفس الدفعة ----------
  const onFiles = async (files: File[]) => {
    const pdfs = files.filter((f) => f.type === "application/pdf");
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    const next: ContentItem[] = [];

    for (const f of imgs) {
      try {
        const dataUrl = await readFileAsDataUrl(f);
        await loadImageSize(dataUrl); // تحقق صلاحية الصورة قبل الإضافة
        next.push({
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: f.name,
          dataUrl,
          ops: [],
        });
      } catch {
        toast.error(`فشل قراءة الملف: ${f.name}`);
      }
    }

    for (const pdf of pdfs) {
      try {
        const res = await parsePdf(pdf, settings.dpi);
        if (res.warning) toast.warning(res.warning);
        for (const page of res.pages) {
          if (page.kind === "image") {
            // صفحات المسح — تُستخرج عبر نموذج الرؤية
            next.push({
              id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              name: `${pdf.name} — صفحة ${page.index + 1}`,
              dataUrl: b64ToDataUrl(page.image_b64),
              ops: [],
            });
          } else if (page.kind === "text" || (page.kind === "native" && (page.text ?? "").trim())) {
            // نص PDF الأصلي كما هو — دقة 100% بلا نموذج (كما هو، بلا تصحيح)
            // صفحات native ذات نص (خطاب + جدول متجه) يُضاف نصها أيضاً بدل إهمالها.
            next.push({
              id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              name: `${pdf.name} — صفحة ${page.index + 1}`,
              dataUrl: "",
              text: page.kind === "text" ? page.text : (page.text ?? ""),
              ops: [],
            });
          }
        }
        const imgCount = res.pages.filter((p) => p.kind === "image").length;
        const txtCount = res.pages.filter(
          (p) => p.kind === "text" || (p.kind === "native" && (p.text ?? "").trim())
        ).length;
        if (imgCount > 0) {
          toast.success(`أُضيفت صفحات ${pdf.name} الممسوحة (${imgCount})`);
        }
        if (txtCount > 0) {
          toast.info(`${pdf.name}: ${txtCount} صفحة نصية أصلية — أُضيفت نصها جاهزًا بدقة 100%`);
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : `فشل تحليل ${pdf.name}`);
      }
    }

    if (next.length > 0) {
      setItems((prev) => [...prev, ...next]);
      if (!selectedId) setSelectedId(next[0].id);
    }
  };

  const selected = items.find((i) => i.id === selectedId) ?? null;
  const editorItem = items.find((i) => i.id === editorId) ?? null;
  const doneCount = useMemo(
    () => items.filter((i) => (i.text || i.merged) && !i.error).length,
    [items]
  );
  /** عدد العناصر التي تحمل نصاً فعلياً — التصدير يحتاج نصاً لا مجرد «مُدمج» */
  const readyCount = useMemo(
    () => items.filter((i) => i.text && i.text.trim() !== "" && !i.error).length,
    [items]
  );
  const progressPct = total > 0 ? Math.round((done / total) * 100) : 0;

  const removeItem = (id: string) => {
    setItems((prev) => prev.filter((i) => i.id !== id));
    if (selectedId === id) setSelectedId(null);
  };

  const clearAll = () => {
    setItems([]);
    setSelectedId(null);
    setDone(0);
    setTotal(0);
  };

  // ---------- الاستخراج ----------
  const extractAll = async () => {
    if (items.length === 0 || running) return;
    setRunning(true);
    setDone(0);

    try {
      if (mergeAll) {
        // كل العناصر = مستند واحد: رسالة واحدة بكل الصور بترتيبها.
        // عناصر نص PDF الأصلي (بلا صورة) لا تُمرَّر للنموذج — الأولى تحمل
        // نصها الجاهز كما هو والموحَّد يُعاد استخدامه بعد الدمج.
        setTotal(1);
        const imgItems = items.filter((i) => i.dataUrl);
        const imgIdx0 = items.findIndex((i) => i.dataUrl);
        const b64s = await Promise.all(imgItems.map((i) => getExtractB64(i)));
        if (b64s.length > 0) {
          try {
            const res = await smartExtract({
              mode: "content",
              imagesB64: b64s,
              merge: true,
              concurrency: settings.concurrency,
              handwriting,
            });
            const text = res.text;
            setItems((prev) => {
              const merged = prev.map((p, idx) =>
                idx === imgIdx0
                  ? {
                      ...p,
                      text,
                      chars: text.length,
                      elapsedMs: res.elapsed_ms,
                      model: res.model,
                      usedProvider: res.used_provider,
                      merged: false,
                      error: undefined,
                    }
                  : p.dataUrl
                    ? // بقية صور المستند: نصها داخل المستند الموحّد — لا نسخة مكررة
                      { ...p, text: undefined, chars: undefined, merged: true, error: undefined }
                    : p
              );
              // عنصر واحد مُدمج — العناصر الوحيدة ذات النص الجاهز تبقى كما هي
              return merged;
            });
            setTotal(imgItems.length);
            setDone(imgItems.length);
            toast.success(`استخراج موحّد مكتمل: ${text.length} حرف من ${imgItems.length} صورة`);
            const notice = failoverNotice(res);
            if (notice) toast.warning(notice);
          } catch (e) {
            showExtractError(e, { fallback: "فشل الاستخراج الموحّد" });
          }
        } else {
          setItems((prev) => prev.map((p) => (p.text ? p : { ...p, text: p.text ?? "", chars: (p.text ?? "").length })));
          setDone(1);
          toast.info("عناصر نص أصلية جاهزة — لا يوجد ما يُستخرج بنموذج");
        }
        return;
      }

      // كل عنصر على حدة (متوازٍ بحد 2)
      setTotal(items.length);
      await mapPool(items, 2, async (item) => {
        try {
          // عناصر نص PDF الأصلي (كind text): نصها جاهز بدقة 100% — لا نموذج
          if (!item.dataUrl) {
            setItems((prev) =>
              prev.map((p) =>
                p.id === item.id
                  ? { ...p, text: p.text ?? "", chars: (p.text ?? "").length }
                  : p
              )
            );
            return;
          }
          const b64 = await getExtractB64(item);
          const res = await smartExtract({
            mode: "content",
            imagesB64: [b64],
            merge: false,
            concurrency: settings.concurrency,
            handwriting,
          });
          setItems((prev) =>
            prev.map((p) =>
              p.id === item.id
                ? {
                    ...p,
                    text: res.text,
                    chars: res.text.length,
                    elapsedMs: res.elapsed_ms,
                    model: res.model,
                    usedProvider: res.used_provider,
                    error: undefined,
                  }
                : p
            )
          );
          const notice = failoverNotice(res);
          if (notice) toast.warning(notice);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          setItems((prev) =>
            prev.map((p) => (p.id === item.id ? { ...p, error: msg } : p))
          );
          showExtractError(e, { fallback: `فشل استخراج ${item.name}` });
        } finally {
          setDone((d) => d + 1);
        }
      });
      toast.success("اكتمل استخراج المحتوى");
    } finally {
      setRunning(false);
    }
  };

  const copyText = async (item: ContentItem) => {
    if (!item.text) {
      toast.warning("لا يوجد نص بعد — نفّذ الاستخراج أولاً");
      return;
    }
    try {
      await navigator.clipboard.writeText(item.text);
      toast.success("نُسخ النص إلى الحافظة");
    } catch {
      toast.error("فشل النسخ — انسخ يدوياً من الصندوق");
    }
  };

  const downloadText = (item: ContentItem) => {
    if (!item.text) {
      toast.warning("لا يوجد نص بعد — نفّذ الاستخراج أولاً");
      return;
    }
    // BOM utf-8 للحفاظ على صحة العربية في المفكرة على Windows
    const blob = new Blob(["﻿" + item.text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${item.name.replace(/[^\w\-.]+/g, "_")}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  };

  const downloadAll = () => {
    const ready = items.filter((i) => i.text);
    if (ready.length === 0) {
      toast.warning("لا نتائج بعد — نفّذ الاستخراج أولاً");
      return;
    }
    ready.forEach((item, idx) => setTimeout(() => downloadText(item), idx * 400));
  };

  // ---------- التصدير (CSV / Excel / Word / PDF) ----------
  // كل عنصر = صف [المصدر, المحتوى]. بادئة UNCERTAIN تُزال من الملف النهائي
  // أينما وردت (وسط السطر أيضاً) — UNCLEAR تبقى لتظهر الحاجة للتدقيق.
  const stripUncertainAnywhere = (text: string) =>
    (text ?? "").replace(/UNCERTAIN\s*:?\s*/gi, "");

  const doExport = async (format: "csv" | "xlsx" | "docx" | "pdf") => {
    const ready = items.filter((i) => i.text && i.text.trim() !== "");
    if (ready.length === 0) {
      toast.warning("لا محتوى مستخرجاً للتصدير — نفّذ الاستخراج أولاً");
      return;
    }
    setExporting(format);
    try {
      const headers = ["المصدر", "المحتوى"];
      const rows = ready.map((i) => [i.name, stripUncertainAnywhere(i.text ?? "")]);
      await exportFile("content", format, headers, rows);
      toast.success(`بدأ تنزيل ملف ${format.toUpperCase()}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل التصدير");
    } finally {
      setExporting(null);
    }
  };

  // متوسط دقة العناصر الجاهزة (تحديث لحظي مع تعديل المستخدم)
  const avgAccuracy = useMemo(() => {
    const ready = items.filter((i) => i.text && i.text.trim() !== "");
    if (ready.length === 0) return 100;
    const sum = ready.reduce((a, i) => a + textAccuracy(i.text ?? ""), 0);
    return Math.round((sum / ready.length) * 10) / 10;
  }, [items]);

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4 space-y-3">
          <h2 className="font-bold text-base flex items-center gap-2">
            <ScanText className="h-5 w-5 text-primary" /> 📝 استخراج المحتوى
          </h2>
          <p className="text-xs text-muted-foreground">
            ارفع صورة أو عدة صور أو ملف PDF — يُستخرج كل المحتوى النصي الظاهر حرفياً كما هو
            مكتوب (بلا تصحيح). الصفحات الممسوحة من PDF تُعالج كنموذج رؤية؛ النصية تُستخرج أصلية.
          </p>
          <ImageDropZone onFiles={onFiles} disabled={running} />
        </CardContent>
      </Card>

      {items.length > 0 && (
        <>
          <Card>
            <CardContent className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Button onClick={extractAll} disabled={running}>
                    {running ? (
                      <>
                        <Loader2 className="h-4 w-4 me-2 animate-spin" /> جارٍ الاستخراج…
                      </>
                    ) : (
                      <>
                        <ScanText className="h-4 w-4 me-2" /> استخراج المحتوى ({items.length})
                      </>
                    )}
                  </Button>
                  <Button variant="outline" onClick={downloadAll} disabled={running || readyCount === 0}>
                    <FileDown className="h-4 w-4 me-2" /> تنزيل الكل
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => doExport("csv")}
                    disabled={running || exporting !== null || readyCount === 0}
                  >
                    {exporting === "csv" ? (
                      <Loader2 className="h-4 w-4 me-1 animate-spin" />
                    ) : (
                      <FileSpreadsheet className="h-4 w-4 me-1" />
                    )}
                    CSV
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => doExport("xlsx")}
                    disabled={running || exporting !== null || readyCount === 0}
                  >
                    {exporting === "xlsx" ? (
                      <Loader2 className="h-4 w-4 me-1 animate-spin" />
                    ) : (
                      <FileSpreadsheet className="h-4 w-4 me-1" />
                    )}
                    تصدير Excel
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => doExport("docx")}
                    disabled={running || exporting !== null || readyCount === 0}
                  >
                    {exporting === "docx" ? (
                      <Loader2 className="h-4 w-4 me-1 animate-spin" />
                    ) : (
                      <FileText className="h-4 w-4 me-1" />
                    )}
                    تصدير Word
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => doExport("pdf")}
                    disabled={running || exporting !== null || readyCount === 0}
                  >
                    {exporting === "pdf" ? (
                      <Loader2 className="h-4 w-4 me-1 animate-spin" />
                    ) : (
                      <FileText className="h-4 w-4 me-1 text-destructive" />
                    )}
                    تصدير PDF
                  </Button>
                  <Button variant="ghost" onClick={clearAll} disabled={running}>
                    <Trash2 className="h-4 w-4 me-2" /> تفريغ
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <Switch checked={mergeAll} onCheckedChange={setMergeAll} disabled={running} />
                    <Layers className="h-4 w-4 text-muted-foreground" />
                    <span>كل العناصر = مستند واحد (دمج)</span>
                  </label>
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <Switch checked={handwriting} onCheckedChange={setHandwriting} disabled={running} />
                    <PenLine className="h-4 w-4 text-amber-600" />
                    <span>المستند مكتوب بخط اليد</span>
                  </label>
                </div>
              </div>

              {running && total > 0 && (
                <div className="space-y-1">
                  <Progress value={progressPct} />
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {done} / {total} ({progressPct}%)
                  </p>
                </div>
              )}
              {doneCount > 0 && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>دقة الاستخراج التقديرية:</span>
                  <AccuracyBadge value={avgAccuracy} />
                  <span className="text-[10px]">
                    (تُحسب من الأسطر المعلَّمة — ترتفع تلقائياً عند تصحيحك)
                  </span>
                </div>
              )}
              {mergeAll && (
                <p className="text-xs text-muted-foreground">
                  وضع الدمج: تُرسل كل العناصر في رسالة واحدة ويُوضع النص الموحّد في العنصر الأول.
                </p>
              )}
              {handwriting && (
                <p className="text-xs text-muted-foreground">
                  وضع الخط اليدوي: قراءة متأنية حرفاً حرفاً مع استثمار سياق السطر — غير المقروء
                  <span className="text-destructive font-semibold"> UNCLEAR</span> وغير المؤكد المرجَّح
                  <span className="text-destructive font-semibold"> UNCERTAIN:القيمة</span> كما في الجداول.
                  نصيحة: ارفع الصورة بدقة أعلى (تحسين/رفع دقة) قبل الاستخراج — اليدوي حساس جداً للتباين.
                  ونسبة الدقة تقديرية: النموذج قد يقرأ كلمة خطأً دون أن يعلّمها، فراجع النص قبل الاعتماد عليه.
                </p>
              )}
            </CardContent>
          </Card>
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4">
            {/* قائمة العناصر */}
            <Card>
              <CardContent className="p-3 space-y-2">
                <Label className="text-xs text-muted-foreground">
                  الملفات ({items.length}) — المنجزة {doneCount}
                </Label>
                <div className="space-y-1 max-h-[60vh] overflow-y-auto">
                  {items.map((item) => (
                    <div
                      key={item.id}
                      // div بدل button — الزر المتداخل داخل زر DOM غير صالح
                      // ويرفع تحذير hydration؛ الدور/الكيبورد يُعادان يدويّاً.
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedId(item.id)}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          setSelectedId(item.id);
                        }
                      }}
                      className={`w-full text-start rounded-lg border p-2 transition-colors cursor-pointer ${
                        selectedId === item.id
                          ? "border-primary bg-primary/10"
                          : "border-muted hover:border-primary/40"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium truncate">{item.name}</span>
                        {item.error ? (
                          <Badge variant="destructive" className="text-[10px] shrink-0">فشل</Badge>
                        ) : item.text ? (
                          <Badge variant="outline" className="text-[10px] shrink-0">{item.chars} حرف</Badge>
                        ) : item.merged ? (
                          <Badge
                            variant="outline"
                            className="text-[10px] shrink-0 border-primary/40 text-primary"
                            title="هذه الصورة جزء من المستند الموحّد — نصها مدمج في العنصر الأول"
                          >
                            مُدمج
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] shrink-0 text-muted-foreground">معلّق</Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-0.5 text-[10px] text-muted-foreground">
                        {item.elapsedMs !== undefined && (
                          <span className="flex items-center gap-0.5 tabular-nums">
                            <Clock className="h-3 w-3" /> {item.elapsedMs}ms
                          </span>
                        )}
                        {item.text && item.text.trim() !== "" && (
                          <AccuracyBadge value={textAccuracy(item.text)} compact />
                        )}
                        {item.ops.some((o) => o.op === "redact") && (
                          <span
                            className="flex items-center gap-0.5 text-rose-600 dark:text-rose-400"
                            title="مناطق مطموسة — لا تُرسل إلى النموذج"
                          >
                            <EyeOff className="h-3 w-3" /> مطموس
                          </span>
                        )}
                        {item.dataUrl && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditorId(item.id);
                            }}
                            className="text-primary hover:underline inline-flex items-center gap-0.5"
                            aria-label={`تحرير أو طمس ${item.name}`}
                            title="قص أو طمس معلومات حساسة قبل الاستخراج"
                          >
                            <ShieldAlert className="h-3 w-3" /> طمس/تحرير
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeItem(item.id);
                          }}
                          className="ms-auto text-destructive hover:underline"
                          aria-label={`إزالة ${item.name}`}
                        >
                          إزالة
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>

            {/* معاينة النص المستخرج */}
            <Card>
              <CardContent className="p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs text-muted-foreground truncate">
                    {selected ? selected.name : "اختر ملفاً"}
                  </Label>
                  {selected && (
                    <div className="flex items-center gap-1 shrink-0">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setEditorId(selected.id)}
                        disabled={!selected.dataUrl}
                        title="قص أو طمس معلومات حساسة قبل الاستخراج — الأصل لا يُلمس"
                      >
                        <ShieldAlert className="h-3.5 w-3.5 me-1" /> طمس/تحرير
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => copyText(selected)} disabled={!selected.text}>
                        <Copy className="h-3.5 w-3.5 me-1" /> نسخ
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => downloadText(selected)} disabled={!selected.text}>
                        <Download className="h-3.5 w-3.5 me-1" /> تنزيل
                      </Button>
                    </div>
                  )}
                </div>

                {selected?.error && (
                  <p className="text-xs text-destructive bg-destructive/10 rounded p-2">
                    {selected.error}
                  </p>
                )}

                {selected ? (
                  <div className="space-y-2">
                    {selected.dataUrl && (
                      <button
                        type="button"
                        onClick={() => setEditorId(selected.id)}
                        className="relative block w-full rounded-lg border bg-muted/20 p-1 text-center hover:border-primary/50"
                        title="معاينة بعد التعديل/الطمس — انقر للتحرير"
                      >
                        <img
                          src={selected.previewUrl ?? selected.dataUrl}
                          alt={`معاينة ${selected.name}`}
                          className="mx-auto max-h-40 w-auto object-contain"
                        />
                        {selected.ops.some((o) => o.op === "redact") && (
                          <span className="absolute top-2 end-2 rounded bg-rose-600/90 px-1.5 py-0.5 text-[10px] text-white">
                            🔒 يحتوي مناطق مطموسة
                          </span>
                        )}
                      </button>
                    )}
                    <Textarea
                      value={selected.text ?? ""}
                      onChange={(e) => {
                        const v = e.target.value;
                        setItems((prev) =>
                          prev.map((p) => (p.id === selected.id ? { ...p, text: v, chars: v.length } : p))
                        );
                      }}
                      dir="auto"
                      className="min-h-[50vh] font-mono text-sm leading-relaxed"
                      placeholder={selected.text ? undefined : "لا نص بعد — اضغط «استخراج المحتوى»"}
                    />
                  </div>
                ) : (
                  <div className="min-h-[50vh] flex items-center justify-center text-sm text-muted-foreground">
                    اختر ملفاً من القائمة لعرض النص المستخرج
                  </div>
                )}

                {selected?.text && (
                  <>
                    <Separator />
                    <div className="flex flex-wrap items-center gap-3 text-[10px] text-muted-foreground">
                      <span className="tabular-nums">{selected.chars} حرف</span>
                      {selected.elapsedMs !== undefined && (
                        <span className="tabular-nums flex items-center gap-0.5">
                          <Clock className="h-3 w-3" /> {selected.elapsedMs}ms
                        </span>
                      )}
                      {selected.model && (
                        <Badge variant="secondary" className="text-[10px] gap-1">
                          <Sparkles className="h-3 w-3" />
                          {selected.usedProvider ? `${selected.usedProvider} → ` : ""}
                          {selected.model}
                        </Badge>
                      )}
                      <AccuracyBadge value={textAccuracy(selected.text)} />
                      <span>نقل حرفي — عدّل بحرية قبل التنزيل (تعديلك محلي فقط)</span>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </div>

          {/* محرر الصورة: طمس المعلومات الحساسة/القص قبل الاستخراج */}
          <ImageEditor
            image={editorItem}
            open={!!editorItem}
            onOpenChange={(o) => {
              if (!o) setEditorId(null);
            }}
            onSave={(ops, previewUrl) => {
              if (!editorItem) return;
              setItems((prev) =>
                prev.map((p) => (p.id === editorItem.id ? { ...p, ops, previewUrl } : p))
              );
              setEditorId(null);
            }}
          />

        </>
      )}
    </div>
  );
}
