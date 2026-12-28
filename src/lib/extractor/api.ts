// عميل خدمة Python — المستخرج الأسطوري v7.2.5
// لكل الاستداءات عنوان مطلق لـ backend (PY_EXTRACTOR_URL / NEXT_PUBLIC_PY_BASE)
// بدون بروكسي — يربط الخادم مباشرة:
//   - محلياً: NEXT_PUBLIC_PY_BASE=http://127.0.0.1:8000/api (افتراضي إذا لم يُضبط)
//   - Render: NEXT_PUBLIC_PY_BASE=https://extruct.onrender.com/api


import type { FailoverLogEntry, ProviderStatus } from "./types";

/**
 * عنوان backend المستخدم من العميل (عنوان مطلق):
 * - في تطبيق سطح المكتب (Tauri) يحقنه Rust قبل تحميل الصفحة:
 *   window.__EXTRACTOR_BACKEND_URL__ (منفذ حر يختاره التطبيق)
 * - NEXT_PUBLIC_PY_BASE أو PY_EXTRACTOR_URL (مثلاً https://extruct.onrender.com/api)
 * - افتراضياً: http://127.0.0.1:8000/api (محلي)
 */
const injected =
  typeof window !== "undefined"
    ? (window as unknown as { __EXTRACTOR_BACKEND_URL__?: string }).__EXTRACTOR_BACKEND_URL__
    : undefined;
const raw =
  (injected || process.env.NEXT_PUBLIC_PY_BASE || process.env.PY_EXTRACTOR_URL || "http://127.0.0.1:8000/api").trim();
export const PY = raw.replace(/\/$/, "");

type Json = Record<string, unknown>;

// توكن API اختياري (للنشر الخاص): يُضاف تلقائياً لكل طلب إذا ضُبط وقت البناء
const API_TOKEN = (process.env.NEXT_PUBLIC_EXTRACTOR_API_TOKEN || "").trim();

/** يضيف ترويسة X-API-Token إن وُجد توكن مضبوط — وإلا يعيد options كما هي */
function withAuth(init: RequestInit = {}): RequestInit {
  if (!API_TOKEN) return init;
  const headers = new Headers(init.headers);
  headers.set("X-API-Token", API_TOKEN);
  return { ...init, headers };
}

/**
 * خطأ مصنّف من الخلفية (15.10 المرونة الإقليمية):
 * عند ok:false ووجود error_type نصي تُرمى بدل Error العادي حتى تعرض الواجهة
 * الرسالة العربية المفصلة (error_ar) كما هي، وتصل تفاصيل إضافية (failover_log/attempts_detail) عبر payload.
 */
export class PyApiError extends Error {
  readonly errorType?: string;
  readonly errorAr?: string;
  readonly payload?: Json;
  constructor(
    message: string,
    opts: { errorType?: string; errorAr?: string; payload?: Json } = {}
  ) {
    super(message);
    this.name = "PyApiError";
    this.errorType = opts.errorType;
    this.errorAr = opts.errorAr;
    this.payload = opts.payload;
  }
}

/** تفاصيل خطأ مُصنَّف لأغراض قائمة الأفلاس: error_type/error_ar/attempts_detail. */
export function extractErrorInfo(e: unknown): {
  error: string;
  error_ar?: string;
  error_type?: string;
  error_detail?: string;
  attempts_detail?: Array<{ provider: string; error_ar: string; error_type?: string }>;
} {
  const error = e instanceof Error ? e.message : String(e);
  if (e instanceof PyApiError) {
    const payload = (e.payload ?? {}) as Record<string, unknown>;
    const detail = typeof payload.detail === "string" ? payload.detail : undefined;
    const raw = Array.isArray(payload.attempts_detail) ? payload.attempts_detail : [];
    const attempts_detail = raw
      .map((r) => r as { provider?: unknown; error_ar?: unknown; error_type?: unknown })
      .filter((r) => typeof r.provider === "string" || typeof r.error_ar === "string")
      .map((r) => ({
        provider: typeof r.provider === "string" ? r.provider : "",
        error_ar: typeof r.error_ar === "string" ? r.error_ar : (detail ?? error),
        error_type: typeof r.error_type === "string" ? r.error_type : undefined,
      }));
    return {
      error,
      error_ar: e.errorAr ?? payload.error_ar as string | undefined,
      error_type: e.errorType,
      error_detail: detail,
      attempts_detail: attempts_detail.length > 0 ? attempts_detail : undefined,
    };
  }
  return { error };
}

async function pyFetch<T = Json>(path: string, options: RequestInit = {}): Promise<T> {
  const url = `${PY}/${path}`;
  let res: Response;
  try {
    res = await fetch(url, withAuth(options));
  } catch (e) {
    // الطلب أُلغي من المستخدم (زر إلغاء الاستخراج) — يُعاد الخطأ كما هو ليميّزه المستدعي
    if ((e as { name?: string } | null)?.name === "AbortError") throw e;
    // الشبكة نفسها ساقطة (الخادم لا يرد إطلاقاً — DNS/إقلاع/انقطاع)
    throw new Error("تعذر الوصول إلى خدمة الاستخراج — تحقق من الشبكة أو أن الخدمة تعمل");
  }
  let json: Json | null = null;
  try {
    json = (await res.json()) as Json;
  } catch {
    // استجابة ليست JSON
  }
  if (!res.ok || !json || json.ok === false) {
    // ملف مرفوض حجمه قبل المعالجة — رسالة التقسيم كما هي
    if (json && json.ok === false && json.error_type === "file_too_large") {
      throw new PyApiError(
        (typeof json.error === "string" && json.error) || "الملف كبير",
        {
          errorType: "file_too_large",
          errorAr: typeof json.error_ar === "string" ? json.error_ar : undefined,
          payload: json,
        }
      );
    }
    // 502/503/504: البوابة/الحاوية نفسها سقطت (غالباً OOM وإعادة إقلاع على خطة free)
    // — لا تصل هنا error_type لأن القتل يحدث قبل CORS/Middleware، فنميزها بالحالة.
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      throw new Error(
        `خدمة الاستخراج أعادت الإقلاع (${res.status}) — غالباً ملف كبير أثقل الذاكرة. قلل عدد الصفحات أو الدقة ثم أعد المحاولة`
      );
    }
    const msg =
      (json && typeof json.error_ar === "string" && json.error_ar) ||
      (json && typeof json.error === "string" && json.error) ||
      `فشل الاتصال بخدمة الاستخراج (${res.status})`;
    // 15.10: خطأ مزود مصنّف (geo_blocked/auth_invalid/...) — نحمل error_ar وتفاصيل السلسلة للواجهة
    if (json && json.ok === false && typeof json.error_type === "string") {
      throw new PyApiError(msg, {
        errorType: json.error_type,
        errorAr: typeof json.error_ar === "string" ? json.error_ar : undefined,
        payload: json,
      });
    }
    throw new Error(msg);
  }
  return json as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

// ---------- الصور والتحويلات ----------

/** dataUrl → base64 خام بدون البادئة (كما يتطلب العقد) */
export function dataUrlToB64(dataUrl: string): string {
  const idx = dataUrl.indexOf(",");
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
}

/** base64 خام → dataUrl للعرض في <img> */
export function b64ToDataUrl(b64: string, mime = "image/png"): string {
  return `data:${mime};base64,${b64}`;
}

/** تنظيف نص CSV من أسوار Markdown إن وُجدت */
export function cleanCsvText(text: string): string {
  let t = text.trim();
  const fence = t.match(/```(?:csv)?\s*\n([\s\S]*?)```/i);
  if (fence && fence[1]) t = fence[1].trim();
  return t;
}

// ---------- نقاط النهاية ----------

export async function getHealth(): Promise<{
  service: string;
  version: string;
  modules: string[];
  capabilities: { barcode: boolean; ocr: boolean };
}> {
  return pyFetch("health");
}

export async function fetchModels(
  baseUrl: string,
  apiKey: string,
  timeout = 20
): Promise<{ models: { name: string; free: boolean | null; vision: boolean }[]; source: "live" | "fallback"; error?: string }> {
  // ملاحظة: استجابة {ok:false, source:"fallback", models:[...]} ليست خطأ اتصال —
  // إنما قائمة احتياطية مقصودة من الخدمة مع رسالة السبب، فتُعاد كما هي
  // لتعرضها الواجهة (قائمة + تحذير). الخطأ يُرمى فقط عند فشل HTTP/الاتصال.
  const res = await fetch(`${PY}/providers/models`, withAuth(jsonInit("POST", { base_url: baseUrl, api_key: apiKey || undefined, timeout })));
  let json: Json | null = null;
  try {
    json = (await res.json()) as Json;
  } catch {
    // استجابة ليست JSON
  }
  if (!res.ok || !json) {
    const msg =
      (json && typeof json.error === "string" && json.error) ||
      `فشل الاتصال بخدمة الاستخراج (${res.status})`;
    throw new Error(msg);
  }
  const models = Array.isArray(json.models)
    ? (json.models as { name: string; free: boolean | null; vision: boolean }[])
    : [];
  return {
    models,
    source: json.source === "live" ? "live" : "fallback",
    error: typeof json.error === "string" ? json.error : undefined,
  };
}

export async function getProfiles(): Promise<{
  profiles: { id: string; name_ar: string; desc_ar: string; steps: string[] }[];
}> {
  return pyFetch("enhance/profiles");
}

export async function enhance(
  imageB64: string,
  profile: string,
  targetDpi?: number
): Promise<{ image_b64: string; analysis: Record<string, unknown>; plan: { step: string; reason_ar: string }[]; profile_used: string; elapsed_ms: number; upscale?: { from_dpi: number; to_dpi: number; factor: number } | null }> {
  return pyFetch("enhance", jsonInit("POST", { image_b64: imageB64, profile, target_dpi: targetDpi ?? undefined }));
}

export async function parsePdf(
  file: File,
  dpi = 300,
  opts?: { renderText?: boolean }
): Promise<{
  is_pdf: boolean;
  pages: (
    | { kind: "native"; index: number; tables: string[][][]; text?: string }
    | { kind: "image"; index: number; image_b64: string; mime?: string }
    | { kind: "text"; index: number; text: string; tables: [] }
  )[];
  warning?: string;
}> {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("dpi", String(dpi));
  if (opts?.renderText) fd.append("render_text", "true");
  return pyFetch("pdf/parse", { method: "POST", body: fd });
}

export async function extract(args: {
   mode: "tables" | "mechanic" | "classify" | "verify" | "content";
   imagesB64: string[];
   provider: string;
   model: string;
   baseUrl?: string;
   apiKey?: string;
   extra?: Record<string, unknown>;
   /** tables: true → جميع الصور المرفقة جدول واحد (TABLES_MERGE_PROMPT) */
   merge?: boolean;
   /** عدد المسارات المتوازية للمعالجة داخل الخلفة */
   concurrency?: number;
   /** تفعيل إجماع النموذجين للنتائج المنظمة */
   consensus?: boolean;
   /** content: true → برومبت متأني للخط اليدوي (قراءة حرفاً حرفاً + UNCERTAIN للمرجَّح) */
   handwriting?: boolean;
   /** تحويل الأرقام العربية/الشرقية إلى لاتينية بعد الاستخراج (اختياري) */
   convertDigits?: boolean;
   /** إشارة إجهاض الطلب من الواجهة (زر إلغاء الاستخراج) */
   signal?: AbortSignal;
}): Promise<{ text: string; parsed?: unknown; attempts: number; model: string; elapsed_ms: number }> {
   // Merge concurrency and consensus into extra for backward compatibility
   const mergedExtra = {
     ...(args.extra || {}),
     ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
     ...(args.consensus !== undefined ? { consensus: args.consensus } : {}),
     ...(args.handwriting !== undefined ? { handwriting: args.handwriting } : {}),
   };
   const init = jsonInit("POST", {
     mode: args.mode,
     images_b64: args.imagesB64,
     provider: args.provider,
     model: args.model,
     base_url: args.baseUrl || undefined,
     api_key: args.apiKey || undefined,
     extra: mergedExtra,
     merge: args.merge || undefined,
     convert_digits: args.convertDigits || undefined,
   });
   if (args.signal) init.signal = args.signal;
   return pyFetch("extract", init);
 }

// ---------- 15.10 المرونة الإقليمية: فحص توفر المزودين (Health Check) ----------

/** فحص مزود واحد — {base_url, api_key?, timeout=8} → حالة مصنّفة (geo_blocked/auth_invalid/...) */
export async function healthCheck(
  baseUrl: string,
  apiKey?: string,
  timeout = 8
): Promise<ProviderStatus> {
  return pyFetch(
    "providers/health",
    jsonInit("POST", { base_url: baseUrl, api_key: apiKey || undefined, timeout })
  );
}

/** فحص دفعة مزودات مرة واحدة → results/{id}: نفس كائن الفحص (بلا مفتاح ولا حالة تُخزّن بالخادم) */
export async function healthBatch(
  items: { id: string; base_url: string; api_key?: string }[],
  timeout = 8
): Promise<{ results: Record<string, ProviderStatus> }> {
  return pyFetch(
    "providers/health_batch",
    jsonInit("POST", {
      providers: items.map((it) => ({
        id: it.id,
        base_url: it.base_url,
        api_key: it.api_key || undefined,
      })),
      timeout,
    })
  );
}

// ---------- 16: الرصيد/الحصة حسب المزود ----------

export type ProviderQuota = {
  ok: boolean;
  remaining?: number | null;
  limit?: number | null;
  used?: number | null;
  exhausted: boolean;
  status: "active" | "exhausted" | "unlimited" | "unsupported" | "error";
  /** عملة القيم (USD لبوابات new-api/OpenRouter) */
  currency?: string;
  /** مضيف المزود الفعلي (للتدقيق بلا كشف المفتاح) */
  host?: string;
  /** توضيح من الخلفية: هل السقف حقيقي أم رمزي، وهل المستهلك متاح */
  note_ar?: string | null;
  /**
   * التوكنز: إجمالي المستهلك + تفصيل لكل نموذج (عدّاد التطبيق من usage في كل
   * استجابة). remaining يبقى null إن لم تعلن البوابة سقف توكنز.
   */
  tokens?: {
    since?: string | null;
    calls: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    estimated_calls: number;
    /** مجموع الحصص المحدَّدة يدوياً (null إن لم تُحدَّد أي حصة) */
    limit_tokens?: number | null;
    /** المستهلك المتبقي محسوباً من الحصص المحدَّدة (null إن لا حصة) */
    remaining_tokens?: number | null;
    models_with_limit?: number;
    remaining?: number | null;
    provider_used_tokens?: number | null;
    remaining_note_ar?: string;
    host?: string;
    models: Array<{
      model: string;
      calls: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      estimated_calls: number;
      /** الحصة الكاملة لهذا النموذج إن حدّدها المستخدم */
      limit_tokens?: number | null;
      /** الحصة − المستهلك (null إن لا حصة) */
      remaining_tokens?: number | null;
      last_used?: string | null;
    }>;
  };
  error_type?: string;
  error_ar?: string;
};

export async function providerQuota(
  baseUrl: string,
  apiKey?: string,
  timeout = 8
): Promise<ProviderQuota> {
  return pyFetch(
    "providers/quota",
    jsonInit("POST", { base_url: baseUrl, api_key: apiKey || undefined, timeout })
  );
}

/** ضبط «الحصة الكاملة» بالتوكنز لنموذج (البوابات لا تعلنها) — null/0 = حذف. */
export async function setTokenLimit(
  baseUrl: string,
  model: string,
  limitTokens: number | null
): Promise<{
  ok: boolean;
  host: string;
  limits: Record<string, number>;
  tokens?: ProviderQuota["tokens"];
}> {
  return pyFetch(
    "providers/token_limit",
    jsonInit("POST", { base_url: baseUrl, model, limit_tokens: limitTokens })
  );
}

// ---------- 15.10.5 سلسلة التراجع التلقائي (Automatic Failover Chain) ----------

export interface FailoverChainItem {
  provider: string;
  model: string;
  base_url?: string;
  api_key?: string;
}

/**
 * استخراج عبر سلسلة مزودات — عند فشل حلقة تنتقل للتالية (حظر جغرافي/حد معدل)
 * وتتوقف فوراً عند مفتاح غير صحيح (auth_invalid).
 * الفشل يعود PyApiError (errorType/errorAr + payload يحوي failover_log أو attempts_detail).
 */
export async function extractWithFailover(args: {
   mode: "tables" | "mechanic" | "classify" | "verify" | "content";
   imagesB64: string[];
   chain: FailoverChainItem[];
   timeout?: number;
   /** tables: true → جميع الصور المرفقة جدول واحد (TABLES_MERGE_PROMPT) */
   merge?: boolean;
   concurrency?: number;
   consensus?: boolean;
   /** content: true → برومبت متأني للخط اليدوي (يُمرَّر لكل حلقة في السلسلة) */
   handwriting?: boolean;
   /** تحويل الأرقام العربية/الشرقية إلى لاتينية بعد الاستخراج (اختياري) */
   convertDigits?: boolean;
   /** إشارة إجهاض الطلب من الواجهة (زر إلغاء الاستخراج) */
   signal?: AbortSignal;
}): Promise<{
   text: string;
   parsed?: unknown;
   attempts: number;
   model: string;
   elapsed_ms: number;
   used_provider: string;
   used_model: string;
   failover_log: FailoverLogEntry[];
}> {
   const body: Json = {
     mode: args.mode,
     images_b64: args.imagesB64,
     chain: args.chain.map((c) => ({
       provider: c.provider,
       model: c.model,
       base_url: c.base_url || undefined,
       api_key: c.api_key || undefined,
     })),
     timeout: args.timeout ?? 120,
     merge: args.merge || undefined,
     handwriting: args.handwriting || undefined,
     convert_digits: args.convertDigits || undefined,
   };
   if (args.concurrency !== undefined) (body as Record<string, unknown>).concurrency = args.concurrency;
   if (args.consensus !== undefined) (body as Record<string, unknown>).consensus = args.consensus;
   const init = jsonInit("POST", body);
   if (args.signal) init.signal = args.signal;
   return pyFetch("extract/failover", init);
 }

export async function groupFaces(items: { label: string; image_b64: string }[]): Promise<{
  groups: { category_ar: string; category_key: string; faces: string[]; method: "barcode" | "adjacency" }[];
}> {
  return pyFetch("mechanic/group", jsonInit("POST", { items }));
}

export async function validateRecord(record: Record<string, string>): Promise<{
  fields: Record<string, { value: string; confidence: string; reasons: string[] }>;
  chassis_no_vin_valid?: boolean;
}> {
  return pyFetch("mechanic/validate", jsonInit("POST", { record }));
}

export async function ocrCross(field: string, imageB64: string, vlValue: string): Promise<{
  status: "HIGH" | "REVIEW" | "SKIPPED";
  ocr_value?: string;
  reason_ar?: string;
}> {
  return pyFetch("mechanic/ocr_cross", jsonInit("POST", { field, image_b64: imageB64, vl_value: vlValue }));
}

export async function consensus(results: { source: string; fields: Record<string, string> }[]): Promise<{
  fields: Record<string, { value: string; confidence: string; votes: { source: string; value: string }[] }>;
  review_count: number;
}> {
  return pyFetch("consensus", jsonInit("POST", { results }));
}

// ---------- التحديث: فحص أحدث إصدار وتنزيله ----------

export interface UpdateCheckResponse {
  ok: boolean;
  current: string;
  latest: string | null;
  update_available: boolean;
  tag?: string;
  release_name?: string;
  release_url?: string;
  published_at?: string | null;
  notes?: string;
  desktop?: boolean;
  can_auto_update?: boolean;
  asset?: { name?: string; size?: number; url?: string } | null;
  download_url?: string;
  error_type?: string;
  error_ar?: string;
}

export interface UpdateApplyResponse extends Partial<UpdateCheckResponse> {
  ok: boolean;
  downloaded?: boolean;
  dry_run?: boolean;
  installer_path?: string;
  asset_name?: string;
  size?: number;
  message_ar?: string;
}

/** خطأ PyApiError/الشبكة → استجابة موحّدة للواجهة (بدل رمي استثناء) */
function updateFailure<T extends { ok: boolean; error_ar?: string; error_type?: string }>(
  e: unknown
): T {
  if (e instanceof PyApiError) {
    return {
      ...((e.payload ?? {}) as Record<string, unknown>),
      ok: false,
      error_type: e.errorType ?? e.payload?.error_type,
      error_ar: e.errorAr ?? e.message,
    } as T;
  }
  return {
    ok: false,
    error_type: "network_down",
    error_ar: e instanceof Error ? e.message : "تعذر الاتصال بخدمة التحديث",
  } as T;
}

/** يتحقق من وجود إصدار أحدث على مصدر الإصدارات */
export async function checkUpdate(): Promise<UpdateCheckResponse> {
  try {
    return await pyFetch<UpdateCheckResponse>("update/check");
  } catch (e) {
    return updateFailure<UpdateCheckResponse>(e);
  }
}

/** ينزّل التحديث (سطح المكتب) ويعيد مسار المثبّت أو سبب عدم الإمكان */
export async function applyUpdate(): Promise<UpdateApplyResponse> {
  try {
    return await pyFetch<UpdateApplyResponse>(
      "update/apply",
      withAuth({ method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    );
  } catch (e) {
    return updateFailure<UpdateApplyResponse>(e);
  }
}

export async function runBenchmark(args: {
  imageB64: string;
  models: string[];
  provider: string;
  baseUrl?: string;
  apiKey?: string;
}): Promise<{
  results: { model: string; csv: string; cells: number; score: number; elapsed_ms: number }[];
  agreement_matrix: Record<string, number>;
  winner: string;
  csv_report: string;
}> {
  return pyFetch(
    "benchmark",
    jsonInit("POST", {
      image_b64: args.imageB64,
      models: args.models,
      provider: args.provider,
      base_url: args.baseUrl || undefined,
      api_key: args.apiKey || undefined,
    })
  );
}

export async function mergeRows(
  rows: string[][],
  headers?: string[],
  mode: "boundary" | "global" = "boundary"
): Promise<{ rows: string[][]; removed: number }> {
  return pyFetch("merge", jsonInit("POST", { rows, headers, mode }));
}

export async function exportFile(
  kind: "tables" | "mechanic" | "content",
  format: "csv" | "xlsx" | "docx" | "pdf",
  headers: string[],
  rows: string[][]
): Promise<void> {
  const res = await fetch(`${PY}/export`, withAuth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind, format, headers, rows }),
  }));
  if (!res.ok) {
    let err = `فشل التصدير (${res.status})`;
    try {
      const j = (await res.json()) as Json;
      if (typeof j.error === "string") err = j.error;
    } catch {
      // تجاهل
    }
    throw new Error(err);
  }
  const blob = await res.blob();
  // اسم الملف من Content-Disposition أو timestamps
  let filename = `${kind}_${Date.now()}.${format}`;
  const cd = res.headers.get("Content-Disposition") || "";
  const m = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  if (m && m[1]) {
    try {
      filename = decodeURIComponent(m[1].replace(/"/g, ""));
    } catch {
      filename = m[1].replace(/"/g, "");
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function kbLearn(entry: {
  scope: "tables" | "mechanic";
  field: string;
  wrong: string;
  right: string;
  context?: string;
}): Promise<{ entry_count: number }> {
  return pyFetch("kb/learn", jsonInit("POST", entry));
}

export async function kbStats(): Promise<{ entries: number; by_field: Record<string, number>; chains: unknown[] }> {
  return pyFetch("kb/stats");
}

export async function kbFewshot(field: string, wrong?: string): Promise<{
  shots: { wrong: string; right: string; count: number }[];
}> {
  return pyFetch("kb/fewshot", jsonInit("POST", { field, wrong }));
}

export async function getAudit(limit = 50): Promise<{
  entries: { ts: string; action: string; target: string; model?: string; details?: unknown }[];
}> {
  return pyFetch(`audit?limit=${limit}`);
}

export async function getGlossary(): Promise<{
  fuel: string[];
  governorates: string[];
  categories: { key: string; name_ar: string; faces: number; rule_ar: string }[];
  fields: { key: string; label_ar: string }[];
}> {
  return pyFetch("glossary");
}

