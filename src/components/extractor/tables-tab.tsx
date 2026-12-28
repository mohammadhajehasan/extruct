"use client";

import { useMemo, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Button,
  Card,
  CardContent,
  Badge,
  Progress,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/extractor/ui-bundle";
import {
  Sparkles,
  Brain,
  Trash2,
  Copy,
  Download,
  Loader2,
  Merge,
  ChevronDown,
  FileSpreadsheet,
  FileText,
  ArrowLeftRight,
  Info,
  Zap,
  Clock,
  AlertTriangle,
  Square,
} from "lucide-react";
import { readFileAsDataUrl } from "./image-drop-zone";
import { CsvGrid } from "./csv-grid";
import { ImageQueue } from "./image-queue";
import { useExtractorStore, parseCsvSimple, parseTableCsv, toCsvText, gridHeaderless, pdfContinuationHeader, applyPdfContinuationHeader, orientTableGrid } from "@/lib/extractor/store";
import { gridAccuracy } from "@/lib/extractor/accuracy";
import { AccuracyBadge } from "./accuracy-badge";
import {
  cellDisplayValue,
  countCellMarks,
  getCellMark,
  stripMarkedHeaders,
  stripMarkedRows,
} from "@/lib/extractor/cell-marks";
import { getExtractB64, getEnhanceB64, opsFingerprint } from "@/lib/extractor/imaging";
import { smartExtract, failoverNotice, showExtractError } from "@/lib/extractor/failover";
import {
  parsePdf,
  enhance,
  mergeRows,
  exportFile,
  b64ToDataUrl,
  cleanCsvText,
  dataUrlToB64,
  extractErrorInfo,
} from "@/lib/extractor/api";

/** هل الخطأ ناتج عن إجهاض الطلب من المستخدم (زر إلغاء الاستخراج)؟ */
function isAbortError(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === "AbortError";
}

export function TablesTab() {
  const images = useExtractorStore((s) => s.images);
  const addImages = useExtractorStore((s) => s.addImages);
  const updateImage = useExtractorStore((s) => s.updateImage);
  const tableResults = useExtractorStore((s) => s.tableResults);
  const addTableResult = useExtractorStore((s) => s.addTableResult);
  const removeTableResult = useExtractorStore((s) => s.removeTableResult);
  const reverseTableColumns = useExtractorStore((s) => s.reverseTableColumns);
  const setTableValue = useExtractorStore((s) => s.setTableValue);
  const convertTableDigits = useExtractorStore((s) => s.convertTableDigits);
  const reviewQueue = useExtractorStore((s) => s.reviewQueue);
  const removeReviewItem = useExtractorStore((s) => s.removeReviewItem);
   const addReviewItems = useExtractorStore((s) => s.addReviewItems);
   const addFailure = useExtractorStore((s) => s.addFailure);
   const failures = useExtractorStore((s) => s.failures);
   const settings = useExtractorStore((s) => s.settings);

      const [selectedId, setSelectedId] = useState<string | null>(null);
  const [enhancingId, setEnhancingId] = useState<string | null>(null);
  const [extractingId, setExtractingId] = useState<string | null>(null);  const [extractStartedAt, setExtractStartedAt] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  const [pdfParsing, setPdfParsing] = useState(false);
  const [batchTotal, setBatchTotal] = useState(0);
  const [batchDone, setBatchDone] = useState(0);
  const [merging, setMerging] = useState(false);
  const [merged, setMerged] = useState<{ headers: string[]; rows: string[][]; removed: number; base: unknown[] } | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  const [mergeMultipleImages, setMergeMultipleImages] = useState(false);
  // F-07 حارس الانطلاق المزدوج — ref فوري قبل تطبيق حالة disabled
  const batchRunningRef = useRef(false);
  // إلغاء الاستخراج: متحكّم إجهاض الطلب الجاري — زر «إلغاء الاستخراج» يجهضه
  const abortRef = useRef<AbortController | null>(null);

  // عداد المدة: يحدّث كل ثانية طالما أن الاستخراج قيد التشغيل
  useEffect(() => {
    if (extractingId === null && batchTotal === 0) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [extractingId, batchTotal]);

  const elapsedLabel = (() => {
    if (!extractStartedAt) return "";
    const secs = Math.floor((Date.now() - extractStartedAt) / 1000);
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m ? m + "د " : ""}${s}ث`;
  })();

  const selected = images.find((i) => i.id === selectedId) ?? null;

  // ---------- تدقيق الخلايا ----------
  // يجمع الخلايا المعلَّمة (UNCLEAR = غير مقروءة، UNCERTAIN:value = غير مؤكدة)
  // في طابور التدقيق، ويُظهر الخلايا بالأحمر في الشبكة.
  const collectMarkedCells = (
    grid: string[][],
    imageId: string,
    resultId: string,
    imageName: string
  ): Parameters<typeof addReviewItems>[0] => {
    const items: Parameters<typeof addReviewItems>[0] = [];
    grid.forEach((row, ri) => {
      row.forEach((cell, ci) => {
        const mark = getCellMark(cell);
        if (mark === "none") return;
        items.push({
          scope: "tables",
          field: `خلية [${ri},${ci}]`,
          label: `خلية [${ri},${ci}] — ${imageName}`,
          value: cellDisplayValue(cell) || "UNCLEAR",
          confidence: mark === "unclear" ? "LOW" : "MED",
          reasons: [
            mark === "unclear"
              ? "خلية غير مقروءة — صحّحها قبل التصدير"
              : "قيمة غير مؤكدة من النموذج — راجعها وصحّحها قبل التصدير",
          ],
          imageId,
          resultId,
          rowIdx: ri,
          colIdx: ci,
        });
      });
    });
    return items;
  };

  const queueMarkedCells = (
    grid: string[][],
    imageId: string,
    resultId: string,
    imageName: string
  ): number => {
    const items = collectMarkedCells(grid, imageId, resultId, imageName);
    if (items.length > 0) {
      addReviewItems(items);
      toast.warning(`${items.length} خلية تحتاج تدقيقاً — صُحّحها قبل التصدير`);
    }
    return items.length;
  };

  // تحرير مباشر داخل شبكة النتيجة: يُحدّث المخزن ويحلّ عنصر التدقيق المطابق
  const handleCellChange = (
    resultId: string,
    rowIdx: number,
    colIdx: number,
    value: string
  ) => {
    setTableValue(resultId, rowIdx, colIdx, value);
    reviewQueue
      .filter(
        (q) =>
          q.resultId === resultId && q.rowIdx === rowIdx && q.colIdx === colIdx
      )
      .forEach((q) => removeReviewItem(q.id));
  };

  // ---------- الرفع (طابور موحّد — صور متعددة + PDF بنفس الدفعة) ----------
  const onFiles = async (files: File[]) => {
    const pdfs = files.filter((f) => f.type === "application/pdf");
    const imgs = files.filter((f) => f.type.startsWith("image/"));

    if (imgs.length > 0) {
      try {
        const items = await Promise.all(
          imgs.map(async (f) => ({
            name: f.name,
            dataUrl: await readFileAsDataUrl(f),
            sourceType: "image" as const,
            sourceFile: f.name,
          }))
        );
        addImages(items);
        toast.success(`أُضيفت ${imgs.length} صورة`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "فشل قراءة الصور");
      }
    }

    for (const pdf of pdfs) {
      await handlePdf(pdf);
    }
  };

  const handlePdf = async (pdf: File) => {
    setPdfParsing(true);
    try {
      // renderText: الصفحات النصية بلا جداول متجهة تُصيَّر صوراً لقراءتها بالنموذج
      // (جداول نصية بلا حدود/نص) بدل تجاهلها في تبويب الجداول.
      const res = await parsePdf(pdf, settings.dpi, { renderText: true });
      if (res.warning) toast.warning(res.warning);
      const imgItems: {
        name: string;
        dataUrl: string;
        sourceType: "pdf_page";
        sourceFile: string;
        sourcePage: number;
      }[] = [];
      let nativeCount = 0;
      let textPageCount = 0;
      for (const page of res.pages) {
        if (page.kind === "image") {
          imgItems.push({
            name: `${pdf.name} — صفحة ${page.index + 1}`,
            dataUrl: b64ToDataUrl(page.image_b64),
            sourceType: "pdf_page",
            sourceFile: pdf.name,
            sourcePage: page.index + 1,
          });
        } else if (page.kind === "text") {
          // صفحة نص بلا جداول متجهة ولا صورة مسح — لا جدول لإخراجه في وضع
          // الجداول؛ يُذكر ذلك للمستخدم بصراحة بدل صورة غير مفيدة.
          textPageCount++;
        } else {
          nativeCount++;
          // صفحات PDF النصية: جداول مباشرة بدقة 100% بلا نموذج.
          // - orientTableGrid: توحيد ترتيب الأعمدة (م أولاً) مثل مسار النموذج.
          // - pdfContinuationHeader: الصفحات 2–6 التي تبدأ ببيانات بلا عناوين
          //   ترث ترويسة أول صفحة سابقة حقيقية من نفس الملف (صفحة 1 أو 2).
          for (const table of page.tables) {
            if (!table || table.length === 0) continue;
            const rawGrid = orientTableGrid(
              table.map((row) => row.map((c) => (c == null ? "" : String(c))))
            );
            const inherited = pdfContinuationHeader(
              useExtractorStore.getState().tableResults,
              pdf.name,
              page.index + 1
            );
            const grid = applyPdfContinuationHeader(rawGrid, inherited);
            addTableResult({
              id: `pdf_${page.index}_${Math.random().toString(36).slice(2, 8)}`,
              imageId: `pdf_${pdf.name}_${page.index}`,
              imageName: `${pdf.name} — صفحة ${page.index + 1} (نصية)`,
              csv: toCsvText(grid),
              rows: grid.length,
              model: "PDF نصي — بلا نموذج",
              elapsed_ms: 0,
              native: true,
              sourceFile: pdf.name,
              sourcePage: page.index + 1,
            });
          }
        }
      }
      if (imgItems.length > 0) addImages(imgItems);
      // صفحات لها جدول متجه أو صورة مسح أُضيفت فعلاً: رسالة نجاح تذكرها كلها،
      // مع ذكر الصفحات النصية البحتة (خطاب/نص) إن وُجدت بدل إخفاء النتيجة.
      const addedParts: string[] = [];
      if (nativeCount > 0)
        addedParts.push(`${nativeCount} صفحة جداول أصلية بدقة 100%`);
      if (imgItems.length > 0)
        addedParts.push(`${imgItems.length} صفحة صورة أُضيفت للطابور للاستخراج`);
      if (addedParts.length > 0) {
        const textNote =
          textPageCount > 0
            ? ` — و${textPageCount} صفحة نصية بلا جداول (تظهر في «استخراج المحتوى»)`
            : "";
        toast.success(`${pdf.name}: ${addedParts.join(" + ")}${textNote}`);
      } else if (textPageCount > 0) {
        toast.info(
          `${pdf.name}: ${textPageCount} صفحة نصية بلا جداول متجهة ولا صورة مسح — استخدم تبويب «استخراج المحتوى» لاستعادة نصها`
        );
      } else {
        toast.success(`PDF ممسوح: أُضيفت ${imgItems.length} صفحة كصور للاستخراج`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل تحليل الـPDF");
    } finally {
      setPdfParsing(false);
    }
  };

  // ---------- التحسين ----------
  const doEnhance = async (imageId: string) => {
    const item = images.find((i) => i.id === imageId);
    if (!item) return;
    setEnhancingId(imageId);
    try {
      const b64 = await getEnhanceB64(item);
      const res = await enhance(b64, settings.profile);
      updateImage(imageId, {
        enhanced: {
          b64: res.image_b64,
          plan: res.plan,
          analysis: res.analysis,
          profile: res.profile_used,
          ms: res.elapsed_ms,
          opsHash: opsFingerprint(item.ops),
        },
      });
      toast.success(`تحسين مكتمل بـ${res.elapsed_ms}ms — بروفايل: ${res.profile_used}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل التحسين");
    } finally {
      setEnhancingId(null);
    }
  };

// ---------- الاستخراج ----------
  /**
   * الاستخراج المدمج: **كل** صور الطابور تُرسَل كجدول واحد (لا الصور المعلقة فقط —
   * وإلا لاستُخرج جدول الصفحة الأخيرة وحده بعد نجاح الصفحات السابقة).
   * عند النجاح تُحذف النتائج المفردة/المدمجة السابقة لهذه الصور حتى لا تتكرر
   * الصفوف في التصدير؛ وعند الفشل تُسجَّل في قائمة الأفلاس (لا Toast وحده).
   */
  const runMergedExtraction = async (opts?: { silent?: boolean; imageId?: string; signal?: AbortSignal }) => {
    if (images.length === 0) {
      toast.info("لا توجد صور في الطابور");
      return;
    }
    if (!opts?.silent) setExtractingId(opts?.imageId ?? images[0].id);
    setExtractStartedAt(Date.now());
    try {
      const b64s = await Promise.all(images.map((item) => getExtractB64(item)));
      const res = await smartExtract({
        mode: "tables",
        imagesB64: b64s,
        merge: true,
        timeout: Math.max(180, images.length * 120),
        concurrency: settings.concurrency,
        consensus: settings.consensusEnabled,
        signal: opts?.signal,
      });
      const grid = parseTableCsv(cleanCsvText(res.text));
      const csv = toCsvText(grid);
      if (!csv || csv.trim() === "-" || csv.trim() === "") {
        throw new Error("النتيجة المستخرجة غير صالحة (نص غير CSV)");
      }
      const ids = new Set(images.map((i) => i.id));
      for (const t of tableResults) {
        if (t.imageId === "merged_all" || ids.has(t.imageId)) removeTableResult(t.id);
      }
      const resultId = `tbl_merged_${Date.now().toString(36)}`;
      const label = `دمج ${images.length} صورة (جدول واحد)`;
      addTableResult({
        id: resultId,
        imageId: "merged_all",
        imageName: label,
        imageDataUrl: images[0]?.dataUrl,
        csv,
        rows: grid.length,
        model: res.model,
        elapsed_ms: res.elapsed_ms,
      });
      queueMarkedCells(grid, "merged_all", resultId, label);
      toast.success(
        `استخراج مدمج مكتمل: ${grid.length} صف بـ${res.elapsed_ms}ms من ${images.length} صورة كجدول واحد`
      );
      const notice = failoverNotice(res);
      if (notice) toast.warning(notice);
    } catch (e) {
      if (isAbortError(e)) {
        toast.info("أُلغي الاستخراج");
      } else {
        showExtractError(e, { fallback: "فشل الاستخراج المدمج" });
        const info = extractErrorInfo(e);
        addFailure({
          imageId: "merged_all",
          mode: "tables",
          error: info.error,
          error_ar: info.error_ar,
          error_type: info.error_type,
          error_detail: info.error_detail,
          attempts_detail: info.attempts_detail,
          timestamp: Date.now(),
          imageDataUrl: images[0]?.dataUrl,
          imageName: `دمج ${images.length} صورة`,
        });
      }
    } finally {
      if (!opts?.silent) setExtractingId(null);
      setExtractStartedAt(null);
    }
  };

  // silent: داخل الدفعة المتوازية — لا يلمس extractingId (=path indicator)
  const doExtract = async (imageId: string, opts?: { silent?: boolean; signal?: AbortSignal }) => {
    const ownController = opts?.signal ? null : new AbortController();
    if (ownController) abortRef.current = ownController;
    const signal = opts?.signal ?? ownController!.signal;
    // عند تفعيل "جميع الصور = جدول واحد": نستخرج كل صور الطابور كجدول واحد
    if (mergeMultipleImages) {
      try {
        await runMergedExtraction({ silent: opts?.silent, imageId, signal });
      } finally {
        if (ownController && abortRef.current === ownController) abortRef.current = null;
      }
      return;
    }

    const item = images.find((i) => i.id === imageId);
    if (!item) return;
    if (!opts?.silent) setExtractingId(imageId);
    setExtractStartedAt(Date.now());
    try {
      const b64 = await getExtractB64(item);
      // 15.10: مسار موحّد واعٍ للسلسلة — مباشر أو عبر failover حسب الإعدادات
      const res = await smartExtract({
        mode: "tables",
        imagesB64: [b64],
        merge: false,
        concurrency: settings.concurrency,
        consensus: settings.consensusEnabled,
        signal,
      });
      const rawGrid = parseTableCsv(cleanCsvText(res.text));
      // صفحة جدول مستمرة (3–6): استخدم ترويسة أول صفحة سابقة (صفحة 2)
      // بدل اعتبار أول صف بيانات ترويسة وإظهار شارة «لا ترويسة».
      const inherited = pdfContinuationHeader(
        useExtractorStore.getState().tableResults,
        item.sourceFile,
        item.sourcePage
      );
      const grid = applyPdfContinuationHeader(rawGrid, inherited);
      const csv = toCsvText(grid);
      // تحقق من أن النتيجة ليست فارغة أو مجرد "-"
      if (!csv || csv.trim() === "-" || csv.trim() === "") {
        throw new Error("النتيجة المستخرجة غير صالحة (نص غير CSV)");
      }
      const resultId = `tbl_${imageId}_${Date.now().toString(36)}`;
      addTableResult({
        id: resultId,
        imageId,
        imageName: item.name,
        imageDataUrl: item.dataUrl,
        csv,
        rows: grid.length,
        model: res.model,
        elapsed_ms: res.elapsed_ms,
        sourceFile: item.sourceFile,
        sourcePage: item.sourcePage,
      });
      // الغموض يُعلَّم: خلايا UNCLEAR / UNCERTAIN → طابور التدقيق
      const markedCount = queueMarkedCells(grid, imageId, resultId, item.name);
      if (markedCount === 0) {
        toast.success(`استخراج مكتمل: ${grid.length} صف بـ${res.elapsed_ms}ms`);
      }
      // 15.10.5: نجاح بعد حلقات فاشلة — تنبيه التراجع التلقائي
      const notice = failoverNotice(res);
      if (notice) toast.warning(notice);
} catch (e) {
       if (isAbortError(e)) {
         // أُلغي من المستخدم — لا يُسجَّل فشل ولا رسالة خطأ
         toast.info("أُلغي الاستخراج");
       } else {
       // 15.10.2: رسالة مفصلة حسب نوع الخطأ (لا رسالة عامة)
       showExtractError(e, { fallback: "فشل الاستخراج" });

       // حفظ الفشل في قائمة الأفلاس — بالنوع والرسالة العربية وتفاصيل السلسلة
       if (item) {
         const info = extractErrorInfo(e);
         addFailure({
             imageId: imageId,
             mode: "tables",
             error: info.error,
             error_ar: info.error_ar,
             error_type: info.error_type,
             error_detail: info.error_detail,
             attempts_detail: info.attempts_detail,
             timestamp: Date.now()
           });
         }
       }
       } finally {
        if (ownController && abortRef.current === ownController) abortRef.current = null;
        if (!opts?.silent) setExtractingId(null);
        setExtractStartedAt(null);
      }
  };

  // دفعة متوازية — مجموعات حسب sourceFile (نفس الملف = جدول واحد)
  // When mergeMultipleImages is enabled, ALL images are extracted as one table.
  // Otherwise, images are grouped by sourceFile — each file produces one table.
  const extractAll = async () => {
    // F-07 حارس الانطلاق المزدوج: ref فوري (الحالة تُطبَّق بعد الرندر — نقرتان
    // متتاليتان سريعتان تنشآن دفعتين متزامنتين). disabled وحده لا يكفي.
    if (batchRunningRef.current) return;
    batchRunningRef.current = true;
    try {
      await runExtraction();
    } finally {
      batchRunningRef.current = false;
      abortRef.current = null;
    }
  };

  // إيقاف الاستخراج الجاري: يجهض طلب الشبكة الحالي ويمنع بدء بقية الصور
  const cancelExtraction = () => {
    if (!abortRef.current) return;
    abortRef.current.abort();
    toast.info("جارٍ إلغاء الاستخراج…");
  };

  const runExtraction = async () => {
    const ac = new AbortController();
    abortRef.current = ac;
    if (mergeMultipleImages) {
      // جميع الصور المرفقة = جدول واحد (TABLES_MERGE_PROMPT)
      setBatchTotal(1);
      setBatchDone(0);
      try {
        await runMergedExtraction({ silent: true, signal: ac.signal });
      } finally {
        setBatchTotal(0);
        setBatchDone(0);
      }
      return;
    }

    const pending = images.filter((i) => !tableResults.some((t) => t.imageId === i.id));
    if (pending.length === 0) {
      toast.info("كل الصور مستخرجة مسبقاً");
      return;
    }
    // ترتيب صفحات نفس PDF تصاعدياً حتى تُستخرج صفحة العناوين (2) قبل
    // الصفحات المستمرة (3–6) التي ترث ترويستها. ترتيب مستقر لبقية العناصر.
    pending.sort((a, b) => {
      if (a.sourceFile && a.sourceFile === b.sourceFile && a.sourcePage && b.sourcePage) {
        return a.sourcePage - b.sourcePage;
      }
      return 0;
    });

    // Process each image individually — sending 3+ base64 images in one request
    // causes 502 on Render free tier. For multi-page PDFs, use the
    // " جميع الصور = جدول واحد" checkbox to merge them into a single table.
    setBatchTotal(pending.length);
    setBatchDone(0);
    setExtractStartedAt(Date.now());

    for (const item of pending) {
      if (ac.signal.aborted) break;
      try {
        const b64 = await getExtractB64(item);
        if (ac.signal.aborted) break;
        const res = await smartExtract({ mode: "tables", imagesB64: [b64], merge: false, concurrency: settings.concurrency, consensus: settings.consensusEnabled, signal: ac.signal });
        const rawGrid = parseTableCsv(cleanCsvText(res.text));
        // الصفحات المستمرة من نفس PDF ترث ترويسة أول صفحة سابقة مستخرجة (2)
        const inherited = pdfContinuationHeader(
          useExtractorStore.getState().tableResults,
          item.sourceFile,
          item.sourcePage
        );
        const grid = applyPdfContinuationHeader(rawGrid, inherited);
        const csv = toCsvText(grid);
        if (!csv || csv.trim() === "-" || csv.trim() === "") continue;
        const resultId = `tbl_${item.id}_${Date.now().toString(36)}`;
        addTableResult({
          id: resultId,
          imageId: item.id,
          imageName: item.name,
          imageDataUrl: item.dataUrl,
          csv,
          rows: grid.length,
          model: res.model,
          elapsed_ms: res.elapsed_ms,
          sourceFile: item.sourceFile,
          sourcePage: item.sourcePage,
        });
        queueMarkedCells(grid, item.id, resultId, item.name);
      } catch (e) {
        if (isAbortError(e)) break; // أُلغي من المستخدم — توقف عن بقية الصور
        showExtractError(e, { fallback: "فشل الاستخراج" });
        // فشل عنصر الدفعة يُسجَّل في الأفلاس أيضاً — لا يبقى Toast وحده
        const info = extractErrorInfo(e);
        addFailure({
          imageId: item.id,
          mode: "tables",
          error: info.error,
          error_ar: info.error_ar,
          error_type: info.error_type,
          error_detail: info.error_detail,
          attempts_detail: info.attempts_detail,
          timestamp: Date.now(),
          imageDataUrl: item.dataUrl,
          imageName: item.name,
        });
      }
      setBatchDone((d) => d + 1);
    }
    setBatchTotal(0);
    setBatchDone(0);
    setExtractStartedAt(null);
    if (ac.signal.aborted) toast.info("أُلغي الاستخراج — النتائج المكتملة محفوظة");
  };

  // ---------- الدمج والتصدير ----------
  const allRowsData = useMemo(() => {
    const cell = (v: unknown) => (v == null ? "" : String(v));

    // 1) بناء الترويسة الموحّدة بأول ظهور. الاسم المكرر داخل الجدول الواحد
    //    يُعطى لاحقة (2)(3)... حتى تبقى الأعمدة مميّزة بلا فقدان بيانات،
    //    دون إضافة عمود فارغ لباقي الجداول.
    const headers: string[] = [];
    const headerIndex = new Map<string, number>();
    const tables: { grid: string[][]; colKey: string[] }[] = [];

    for (const t of tableResults) {
      const grid = parseCsvSimple(t.csv);
      if (grid.length === 0) continue;
      const head = grid[0].map((raw) => cellDisplayValue(cell(raw)));
      const occ = new Map<string, number>();
      const colKey = head.map((h) => {
        const n = occ.get(h) ?? 0;
        occ.set(h, n + 1);
        return n === 0 ? h : `${h} (${n + 1})`;
      });
      for (const key of colKey) {
        if (!headerIndex.has(key)) {
          headerIndex.set(key, headers.length);
          headers.push(key);
        }
      }
      tables.push({ grid, colKey });
    }

    // 2) إسقاط صفوف كل جدول على الترويسة الموحّدة **بالاسم** لا بالموضع.
    //    اختلاف ترتيب الأعمدة أو عددها بين الصور لا يخلط القيم، وكل صف
    //    بطول الترويسة نفسه (ملف Excel منتظم). تُبنى الصفوف بعد اكتمال الترويسة.
    const rows: string[][] = [];
    for (const { grid, colKey } of tables) {
      for (let ri = 1; ri < grid.length; ri++) {
        const out: string[] = new Array(headers.length).fill("");
        for (let ci = 0; ci < colKey.length; ci++) {
          const u = headerIndex.get(colKey[ci]);
          if (u !== undefined) out[u] = cell(grid[ri][ci]);
        }
        rows.push(out);
      }
    }
    return { headers, rows };
  }, [tableResults]);

  // أي تغيير في النتائج يُبطل دمجًا سابقًا حتى لا يُصدَّر جدول قديم غير محدَّث.
  // نطابق مرجع مصفوفة النتائج بدل useEffect (يمنع setState داخل effect).
  const activeMerged = merged && merged.base === tableResults ? merged : null;

  // البيانات الفعلية التي ستُصدَّر (المدمجة إن وُجدت) + إحصاء الخلايا المعلَّمة
  const exportPreview = useMemo(
    () => ({
      headers: activeMerged?.headers ?? allRowsData.headers,
      rows: activeMerged?.rows ?? allRowsData.rows,
    }),
    [activeMerged, allRowsData]
  );

  const markedSummary = useMemo(
    () => countCellMarks(exportPreview.rows),
    [exportPreview]
  );

  const doMerge = async () => {
    if (allRowsData.rows.length === 0) {
      toast.warning("لا صفوف للدمج بعد");
      return;
    }
    setMerging(true);
    try {
      // دمج نتائج عدة صور: إزالة التكرار عبر كل الصفوف (global) لأن التكرار
      // بين الصور ليس متلاصقًا بالضرورة. لنتيجة واحدة نكتفي بالمتلاصق (boundary).
      const mode = tableResults.length > 1 ? "global" : "boundary";
      const res = await mergeRows(allRowsData.rows, allRowsData.headers, mode);
      setMerged({ headers: allRowsData.headers, rows: res.rows, removed: res.removed, base: tableResults });
      toast.success(`تم الدمج — أُزيل ${res.removed} صف مكرر`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل الدمج");
    } finally {
      setMerging(false);
    }
  };

  const doExport = async (format: "csv" | "xlsx" | "docx" | "pdf") => {
    const rawHeaders = exportPreview.headers;
    const rawRows = exportPreview.rows;
    if (rawRows.length === 0) {
      toast.warning("لا بيانات للتصدير — استخرج جداول أولاً");
      return;
    }
    // عدّ الخلايا المعلَّمة قبل التنظيف لإبلاغ المستخدم بما قد يحتاج مراجعة
    const remaining = countCellMarks(rawRows).total;
    // إزالة بادئة UNCERTAIN من الملف النهائي — يخرج الملف نظيفاً
    // (الترتيب المخزَّن منطقي بالفعل: العمود الأول هو أقصى يمين الجدول الأصلي)
    const headers = stripMarkedHeaders(rawHeaders);
    const rows = stripMarkedRows(rawRows);
    setExporting(format);
    try {
      await exportFile("tables", format, headers, rows);
      toast.success(`بدأ تنزيل ملف ${format.toUpperCase()}`);
      if (remaining > 0) {
        toast.warning(
          `يوجد ${remaining} قيمة غير مؤكدة صُدّرت كما هي — راجع الخلايا الحمراء لتحسين الدقة`
        );
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل التصدير");
    } finally {
      setExporting(null);
    }
  };

  // زر «تحويل الأرقام» بجانب تصدير Excel: تحويل صريح ٠-٩/۰-۹ → 0-9
  // في كل نتائج الجداول، ثم يُعاد بناء المعاينة تلقائياً.
  const doConvertDigits = () => {
    const n = convertTableDigits();
    if (n === 0) {
      toast.info("لا توجد أرقام عربية في الجداول الحالية");
      return;
    }
    toast.success(`حُوّلت الأرقام العربية إلى إنجليزية في ${n} جدول`);
  };

  const copyCsv = async (csv: string) => {
    try {
      await navigator.clipboard.writeText(csv);
      toast.success("نُسخ نص CSV");
    } catch {
      toast.error("فشل النسخ للحافظة");
    }
  };

  const rowsCount = (csv: string) => Math.max(0, parseCsvSimple(csv).length - 1);

  // عدد الصور بلا نتيجة + منها الفاشلة سابقاً (لصياغة زر الاستخراج بوضوح)
  const remainingCount = images.filter(
    (i) => !tableResults.some((t) => t.imageId === i.id)
  ).length;
  const failedRemaining = images.filter(
    (i) =>
      !tableResults.some((t) => t.imageId === i.id) &&
      failures.some((f) => f.mode === "tables" && f.imageId === i.id)
  ).length;
  const extractAllLabel = mergeMultipleImages
    ? `استخراج مدمج (${images.length} صورة)`
    : remainingCount === 0
      ? "إعادة استخراج الكل"
      : failedRemaining === remainingCount && failedRemaining > 0
        ? `إعادة محاولة الصفحات الفاشلة (${remainingCount})`
        : `استخراج الكل (${remainingCount} متبقية)`;

  // شارة حالة لكل صورة في الطابور: مستخرج (له نتيجة) أو فشل (له سجل في الأفلاس)
  // — كانت الصفحة الفاشلة تبدو كأنها «متبقية» بلا سبب ظاهر.
  const queueBadge = (img: { id: string }) => {
    const done =
      tableResults.some((t) => t.imageId === img.id) ||
      (mergeMultipleImages && tableResults.some((t) => t.imageId === "merged_all"));
    if (done) {
      return (
        <Badge
          variant="outline"
          className="text-[9px] px-1 py-0 border-emerald-500/50 text-emerald-600"
          title="تم استخراج جدول لهذه الصورة"
        >
          مستخرج ✓
        </Badge>
      );
    }
    const failed = failures.find((f) => f.mode === "tables" && f.imageId === img.id);
    if (failed) {
      return (
        <Badge
          variant="outline"
          className="text-[9px] px-1 py-0 border-destructive/50 text-destructive"
          title={failed.error_ar || failed.error || "فشل الاستخراج"}
        >
          فشل ⚠
        </Badge>
      );
    }
    return null;
  };

  return (
    <div className="space-y-4">
      {/* 1+2) طابور الإدخال الموحّد (15.8.1→15.8.5) — نفس المكوّن مع الميكانيك */}
      <ImageQueue
        onFiles={onFiles}
        busy={pdfParsing}
        busyText="جارٍ تحليل الـPDF (النصية تُستخرج فوراً بدقة 100% والممسوحة تُرمَّز بدقة 200)…"
        dropHint="عدة صور + PDF بنفس الدفعة — صفحات PDF النصية تُستخرج مباشرة بدقة 100% والممسوحة تُضاف للطابور"
        title="طابور صور الجداول"
        badge={queueBadge}
        selectedId={selectedId}
        onSelect={(id) => setSelectedId(id || null)}
        headerRight={
          <div className="flex items-center gap-2 flex-wrap">
            {batchTotal > 0 && (
              <div className="flex items-center gap-2 w-44">
                <Progress value={(batchDone / batchTotal) * 100} />
                <span className="text-xs text-muted-foreground whitespace-nowrap">
                  {batchDone}/{batchTotal}
                </span>
              </div>
            )}
<div className="flex items-center gap-2 px-3 py-2 rounded-md border bg-muted/30">
              <input
                type="checkbox"
                id="mergeMultipleImages"
                checked={mergeMultipleImages}
                onChange={(e) => setMergeMultipleImages(e.target.checked)}
                className="h-4 w-4"
              />
              <label
                htmlFor="mergeMultipleImages"
                className="text-xs text-muted-foreground cursor-pointer select-none"
                title="عند التفعيل: جميع الصور المرفقة تُعتبر جدولًا واحدًا (ليست جدولًا منفصلًا لكل صورة)"
              >
                جميع الصور = جدول واحد
              </label>
            </div>
            {extractStartedAt && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-md border bg-primary/10 text-primary">
                <Clock className="h-4 w-4 animate-pulse" />
                <span className="text-xs font-mono whitespace-nowrap">
                  {elapsedLabel}
                </span>
              </div>
            )}
            <Button
              size="sm"
              className="min-h-11 bg-primary hover:bg-primary/90 text-white"
              onClick={extractAll}
              disabled={batchTotal > 0 || extractingId !== null || images.length === 0}
            >
              {batchTotal > 0 ? (
                <Loader2 className="h-4 w-4 me-1 animate-spin" />
              ) : (
                <Zap className="h-4 w-4 me-1" />
              )}
              {extractAllLabel}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="min-h-11 border-destructive/50 text-destructive hover:bg-destructive/10"
              onClick={cancelExtraction}
              disabled={batchTotal === 0 && extractingId === null}
              title="إيقاف عملية الاستخراج الجارية"
            >
              <Square className="h-4 w-4 me-1" />
              إلغاء الاستخراج
            </Button>
          </div>
        }
      />

      {/* 3) أدوات الصورة المحددة */}
      {selected && (
        <Card>
          <CardContent className="p-4 space-y-3">
            <p className="text-sm font-semibold truncate" title={selected.name}>
              الأدوات: {selected.name}
              <span className="text-xs font-normal text-muted-foreground"> — انقر المصغّرة للمعاينة/التحرير</span>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                className="min-h-11"
                onClick={() => doEnhance(selected.id)}
                disabled={enhancingId === selected.id}
              >
                {enhancingId === selected.id ? (
                  <Loader2 className="h-4 w-4 me-1 animate-spin" />
                ) : (
                  <Sparkles className="h-4 w-4 me-1 text-primary" />
                )}
                ✨ تحسين {enhancingId === selected.id ? "…" : `(${settings.profile})`}
              </Button>
              <Button
                className="min-h-11 bg-primary hover:bg-primary/90 text-white"
                onClick={() => doExtract(selected.id)}
                disabled={extractingId === selected.id}
              >
                {extractingId === selected.id ? (
                  <Loader2 className="h-4 w-4 me-1 animate-spin" />
                ) : (
                  <Brain className="h-4 w-4 me-1" />
)}
                🧠 استخراج {extractingId === selected.id ? "…" : "الجTables"}
              </Button>
              {extractingId === selected.id && extractStartedAt && (
                <div className="flex items-center gap-2 px-3 py-2 rounded-md border bg-primary/10 text-primary">
                  <Clock className="h-4 w-4 animate-pulse" />
                  <span className="text-xs font-mono whitespace-nowrap">{elapsedLabel}</span>
                </div>
              )}

              {/* خطة التحسين */}
              {selected.enhanced && (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button variant="ghost" className="min-h-11">
                      <Info className="h-4 w-4 me-1 text-tertiary" /> خطة التحسين
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-80 custom-scroll max-h-80 overflow-y-auto" dir="rtl">
                    <div className="space-y-2">
                      <p className="text-xs font-bold">
                        بروفايل: {selected.enhanced.profile} ({selected.enhanced.ms}ms)
                      </p>
                      <div className="flex flex-wrap gap-1">
                        {Object.entries(selected.enhanced.analysis).map(([k, v]) => (
                          <Badge key={k} variant="secondary" className="text-[10px]">
                            {k}: {typeof v === "number" ? v.toFixed(2) : String(v)}
                          </Badge>
                        ))}
                      </div>
                      <Separator />
                      <Collapsible>
                        <CollapsibleTrigger className="flex items-center gap-1 text-xs font-semibold">
                          <ChevronDown className="h-3.5 w-3.5" /> خطوات السلسلة بأسبابها
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <ul className="mt-2 space-y-2">
                            {selected.enhanced.plan.map((p, i) => (
                              <li key={i} className="text-xs border rounded p-2 bg-muted/40">
                                <span className="font-bold text-primary">
                                  {p.step}
                                </span>
                                <br />
                                <span className="text-muted-foreground">{p.reason_ar}</span>
                              </li>
                            ))}
                          </ul>
                        </CollapsibleContent>
                      </Collapsible>
                    </div>
                  </PopoverContent>
                </Popover>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* 4) النتائج */}
      {tableResults.length > 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {tableResults.map((t) => {
            const grid = parseCsvSimple(t.csv);
            const marks = countCellMarks(grid);
            const headerless = gridHeaderless(grid);
            const accuracy = gridAccuracy(grid);
            return (
            <Card key={t.id}>
              <CardContent className="p-4 space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {t.imageDataUrl && (
                        <img
                          src={t.imageDataUrl}
                          alt={t.imageName}
                          className="h-10 w-10 object-cover rounded border"
                        />
                      )}
                      <p className="font-bold text-sm truncate" title={t.imageName}>
                        {t.imageName}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap mt-1">
                      {t.native && (
                        <Badge className="bg-primary/15 text-primary border border-primary/40">
                          PDF نصي ✓ 100%
                        </Badge>
                      )}
                      <Badge variant="secondary" className="text-xs">
                        {t.model}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {rowsCount(t.csv)} صف • {(t.elapsed_ms / 1000).toFixed(1)} ث
                      </span>
                      {marks.total > 0 && (
                        <Badge className="bg-destructive/15 text-destructive border border-destructive/40 text-xs">
                          <AlertTriangle className="h-3 w-3 me-1" />
                          {marks.total} تحتاج تدقيق
                        </Badge>
                      )}
                      {headerless && (
                        <Badge className="bg-amber-500/15 text-amber-600 border border-amber-500/40 text-xs">
                          <AlertTriangle className="h-3 w-3 me-1" />
                          لا ترويسة — الصف الأول عُومل كعناوين، صحّحها بالنقر
                        </Badge>
                      )}
                      <AccuracyBadge value={accuracy} />
                    </div>
                  </div>
                  <div className="flex gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9"
                      aria-label="عكس الأعمدة"
                      title="عكس ترتيب الأعمدة — إن ظهر الجدول معكوساً عن الصورة انقر هذا الزر"
                      onClick={() => reverseTableColumns(t.id)}
                    >
                      <ArrowLeftRight className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9"
                      aria-label="نسخ CSV"
                      onClick={() => copyCsv(t.csv)}
                    >
                      <Copy className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9 text-destructive"
                      aria-label="إزالة النتيجة"
                      onClick={() => removeTableResult(t.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
                <CsvGrid
                  csv={t.csv}
                  maxHeight="max-h-80"
                  editable
                  onCellChange={(rowIdx, colIdx, value) =>
                    handleCellChange(t.id, rowIdx, colIdx, value)
                  }
                />
                <p className="text-[11px] text-muted-foreground">
                  انقر أي خلية لتعديلها — الخلايا{" "}
                  <span className="font-semibold text-destructive">الحمراء</span> قيم غير
                  مؤكدة أو غير مقروءة، صحّحها قبل التصدير (Enter للحفظ، Esc للإلغاء).
                </p>
              </CardContent>
            </Card>
            );
          })}
        </div>
      )}

      {/* 5) شريط التصدير */}
      {tableResults.length > 0 && (
        <Card className="sticky bottom-4 z-10 shadow-lg">
          <CardContent className="p-3 flex flex-wrap items-center gap-2">
            <Button variant="outline" className="min-h-11" onClick={doMerge} disabled={merging}>
              {merging ? <Loader2 className="h-4 w-4 me-1 animate-spin" /> : <Merge className="h-4 w-4 me-1" />}
              دمج وإزالة التكرار
              {activeMerged && activeMerged.removed > 0 && (
                <Badge className="ms-2 bg-tertiary/20 text-tertiary border border-tertiary/40">
                  أُزيل {activeMerged.removed}
                </Badge>
              )}
            </Button>
            {markedSummary.total > 0 && (
              <Badge className="bg-destructive/15 text-destructive border border-destructive/40">
                <AlertTriangle className="h-3.5 w-3.5 me-1" />
                {markedSummary.total} قيمة تحتاج تدقيق
              </Badge>
            )}
            <div className="grow" />
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => doExport("csv")}
              disabled={exporting !== null}
            >
              {exporting === "csv" ? (
                <Loader2 className="h-4 w-4 me-1 animate-spin" />
              ) : (
                <FileSpreadsheet className="h-4 w-4 me-1" />
              )}
              تصدير CSV
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => doExport("docx")}
              disabled={exporting !== null}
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
              className="min-h-11"
              onClick={() => doExport("pdf")}
              disabled={exporting !== null}
            >
              {exporting === "pdf" ? (
                <Loader2 className="h-4 w-4 me-1 animate-spin" />
              ) : (
                <FileText className="h-4 w-4 me-1 text-destructive" />
              )}
              تصدير PDF
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={doConvertDigits}
              title="تحويل الأرقام العربية ٠-٩ والشرقية ۰-۹ إلى إنجليزية 0-9"
            >
              <ArrowLeftRight className="h-4 w-4 me-1" />
              تحويل الأرقام
            </Button>
            <Button
              className="min-h-11 bg-primary hover:bg-primary/90 text-white"
              onClick={() => doExport("xlsx")}
              disabled={exporting !== null}
            >
              {exporting === "xlsx" ? (
                <Loader2 className="h-4 w-4 me-1 animate-spin" />
              ) : (
                <Download className="h-4 w-4 me-1" />
              )}
              تصدير Excel
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
