"use client";

// مولّد PDF خفيف بلا مكتبات خارجية — كل صورة محسّنة تصبح صفحة A4 كاملة
// (اتجاه تلقائي عمودي/أفقي حسب أبعاد الصورة) بجودة JPEG عالية.
// البناء يتم في المتصفح: لا تُرسل الصور مرة أخرى إلى الخدمة (توفير للذاكرة والشبكة).

import { loadImage } from "./imaging";

export interface ImagePdfOptions {
  /** جودة JPEG المدمجة في PDF (0–1) — الافتراضي 0.95 */
  quality?: number;
  /** الهامش الأبيض حول الصورة بالنقاط (1pt = 1/72 بوصة) — الافتراضي 18 */
  marginPt?: number;
  /** تُستدعى بعد تجهيز كل صفحة — لعرض التقدم */
  onProgress?: (done: number, total: number) => void;
}

export interface ImagePdfResult {
  blob: Blob;
  pages: number;
  bytes: number;
}

const A4_SHORT = 595.28; // 210mm
const A4_LONG = 841.89; // 297mm
// حدود آمنة لمناطق الرسم في المتصفح مع الإبقاء على دقة عملية عالية
// (A4 عند 400dpi ≈ 3307×4677 بكسل — أقل بكثير من الحدود)
const MAX_EDGE = 12000;
const MAX_PIXELS = 80_000_000;

const encoder = new TextEncoder();

/** يحدد نوع الصورة من بادئة base64 بدل افتراض PNG دائماً */
function dataUrlFromB64(b64: string): string {
  const t = b64.trim();
  const mime = t.startsWith("/9j/")
    ? "image/jpeg"
    : t.startsWith("iVBOR")
      ? "image/png"
      : t.startsWith("UklGR")
        ? "image/webp"
        : "image/png";
  return `data:${mime};base64,${t}`;
}

interface EncodedImage {
  jpeg: Uint8Array;
  width: number;
  height: number;
}

/** يحوّل صورة b64 إلى JPEG بخلفية بيضاء (يحذف قناة الشفافية ويقلّص حجم PDF) */
async function encodeJpeg(b64: string, quality: number): Promise<EncodedImage> {
  const img = await loadImage(dataUrlFromB64(b64));
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) throw new Error("صورة بأبعاد غير صالحة");

  let scale = 1;
  const maxEdge = Math.max(w0, h0);
  if (maxEdge > MAX_EDGE) scale = Math.min(scale, MAX_EDGE / maxEdge);
  if (w0 * h0 * scale * scale > MAX_PIXELS) {
    scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (w0 * h0)));
  }
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("تعذّر تجهيز لوحة الرسم");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  if (scale < 1) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
  }
  ctx.drawImage(img, 0, 0, w, h);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", quality)
  );
  // إفراغ اللوحة مبكراً لتخفيف الذاكرة قبل الصفحة التالية
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) throw new Error("فشل ترميز الصورة إلى JPEG");
  return { jpeg: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
}

interface PdfPage {
  imageObj: number;
  contentObj: number;
  pageObj: number;
  jpeg: Uint8Array;
  imgW: number;
  imgH: number;
  pageW: number;
  pageH: number;
  drawW: number;
  drawH: number;
  x: number;
  y: number;
}

/**
 * يبني ملف PDF من صور base64 (صفحة لكل صورة) ويعيد Blob جاهزاً للتنزيل.
 * البنية: PDF 1.4، صور DCTDecode (JPEG) أصلية الأبعاد، صفحات A4 بهوامش متساوية.
 */
export async function buildImagesPdf(
  imagesB64: string[],
  options: ImagePdfOptions = {}
): Promise<ImagePdfResult> {
  if (imagesB64.length === 0) throw new Error("لا توجد صور للتصدير");
  const quality = options.quality ?? 0.95;
  const margin = options.marginPt ?? 18;
  const total = imagesB64.length;

  const pages: PdfPage[] = [];
  for (let i = 0; i < total; i++) {
    const enc = await encodeJpeg(imagesB64[i], quality);
    const landscape = enc.width > enc.height;
    const pageW = landscape ? A4_LONG : A4_SHORT;
    const pageH = landscape ? A4_SHORT : A4_LONG;
    const usableW = pageW - margin * 2;
    const usableH = pageH - margin * 2;
    const s = Math.min(usableW / enc.width, usableH / enc.height);
    const drawW = enc.width * s;
    const drawH = enc.height * s;
    const pageObj = 4 + i * 3;
    const contentObj = pageObj + 1;
    const imageObj = pageObj + 2;
    pages.push({
      imageObj,
      contentObj,
      pageObj,
      jpeg: enc.jpeg,
      imgW: enc.width,
      imgH: enc.height,
      pageW,
      pageH,
      drawW,
      drawH,
      x: (pageW - drawW) / 2,
      y: (pageH - drawH) / 2,
    });
    options.onProgress?.(i + 1, total);
    // إعطاء المتصفح فرصة لإعادة الرسم وتحديث شريط التقدم
    await new Promise<void>((r) => setTimeout(r, 0));
  }

  // الترقيم: 1 كتالوج، 2 صفحات، 3 معلومات، ثم لكل صفحة: صفحة/محتوى/صورة
  const objectCount = 3 + pages.length * 3;
  const offsets: number[] = new Array(objectCount + 1).fill(0);
  const chunks: Uint8Array[] = [];
  let offset = 0;

  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part;
    chunks.push(bytes);
    offset += bytes.length;
  };
  const beginObj = (num: number, header: string) => {
    offsets[num] = offset;
    push(`${num} 0 obj\n${header}\n`);
  };

  push("%PDF-1.4\n");
  // سطر ثنائي قياسي لتعريف الملفات الناقلة للبيانات الثنائية
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  beginObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  push("endobj\n");

  const kids = pages.map((p) => `${p.pageObj} 0 R`).join(" ");
  beginObj(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  push("endobj\n");

  beginObj(
    3,
    "<< /Title (Al-Mustakhrij - Upscaled Images) /Creator (Al-Mustakhrij) /Producer (Al-Mustakhrij v7.2.3) >>"
  );
  push("endobj\n");

  for (const p of pages) {
    beginObj(
      p.pageObj,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.pageW.toFixed(2)} ${p.pageH.toFixed(2)}] ` +
        `/Resources << /XObject << /Im${p.pageObj} ${p.imageObj} 0 R >> >> ` +
        `/Contents ${p.contentObj} 0 R >>`
    );
    push("endobj\n");

    const content =
      `q\n${p.drawW.toFixed(2)} 0 0 ${p.drawH.toFixed(2)} ${p.x.toFixed(2)} ${p.y.toFixed(2)} cm\n` +
      `/Im${p.pageObj} Do\nQ\n`;
    const contentBytes = encoder.encode(content);
    beginObj(
      p.contentObj,
      `<< /Length ${contentBytes.length} >>\nstream\n${content}\nendstream`
    );
    push("endobj\n");

    // الصورة: بيانات JPEG خام بلا أي إعادة ترميز — /Length بالبايتات فقط،
    // وبعد كلمة stream سطر واحد فقط ثم بيانات JPEG مباشرة (توافق صارم مع القارئات)
    beginObj(
      p.imageObj,
      `<< /Type /XObject /Subtype /Image /Width ${p.imgW} /Height ${p.imgH} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream`
    );
    push(p.jpeg);
    push("\nendstream\nendobj\n");
  }

  const xrefStart = offset;
  push(`xref\n0 ${objectCount + 1}\n`);
  push("0000000000 65535 f \n");
  for (let i = 1; i <= objectCount; i++) {
    push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  push(
    `trailer\n<< /Size ${objectCount + 1} /Root 1 0 R /Info 3 0 R >>\n` +
      `startxref\n${xrefStart}\n%%EOF\n`
  );

  const blob = new Blob(chunks as BlobPart[], { type: "application/pdf" });
  return { blob, pages: pages.length, bytes: blob.size };
}
