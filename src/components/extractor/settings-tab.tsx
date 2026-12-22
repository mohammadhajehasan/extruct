"use client";

import { useCallback, useEffect, useRef, useState, useMemo } from "react";
import { toast } from "sonner";
import {
  Button,
  Card,
  CardContent,
  Badge,
  Input,
  Label,
  Switch,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ScrollArea,
  RadioGroup,
  RadioGroupItem,
  Separator,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui-bundle";
import {
  RefreshCw,
  KeyRound,
  ShieldCheck,
  Loader2,
  ScrollText,
  Sparkles,
  Cog,
  Database,
  Eye,
  EyeOff,
  Globe,
  Save,
  CheckCircle2,
  Wallet,
  Edit2,
  Trash2,
} from "lucide-react";
import { useExtractorStore, getProviderKey, validateProviderKey } from "@/lib/extractor/store";
import {
  fetchModels,
  getProfiles,
  kbStats,
  getAudit,
  healthBatch,
  healthCheck,
  providerQuota,
  setTokenLimit,
} from "@/lib/extractor/api";
import { OLLAMA_BASE_URL } from "@/lib/extractor/failover";
import type { ProviderQuota } from "@/lib/extractor/api";
import type { EnhanceProfile, AuditEntry, ProviderStatus } from "@/lib/extractor/types";

/** نماذج :free تحقّقت ميدانياً من رؤيتها للصور واستخراجها الجداول (مرتّبة بالأفضل).
 *  تُستخدم فقط عند الحاجة لاختيار تلقائي — لا تُفرض على اختيار المستخدم الصريح.
 *  ملاحظة: gpt-4o:free لا يرى الصور على هذه البوابة، وgemini-*-lite تُسقط المرفقات. */
const PREFERRED_FREE_VISION = [
  "gemini-3-flash:free",
  "gemini-2.5-flash:free",
  "qwen2.5-vl-72b-instruct:free",
  "gemini-3.7-flash:free",
  "gemini-flash-latest:free",
  "gemini-2.5-flash",
];

/** ترتيب التسعير في «مجاني أولاً»: مجاني مؤكد (0) ← غير معلن (1) ← مدفوع مؤكد (2).
 *  الغامض لا يُقصى خلف المدفوع بغير دليل — كانت بوابات مجانية بلا تسعير معلن تظهر «مدفوع». */
const freeRank = (m: { free: boolean | null }) =>
  m.free === true ? 0 : m.free === false ? 2 : 1;

const PROVIDERS: { id: string; name_ar: string; baseUrl: string; needsKey: boolean }[] = [
  { id: "zai", name_ar: "Z.ai", baseUrl: "https://api.z.ai/api/paas/v4", needsKey: true },
  { id: "openrouter", name_ar: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", needsKey: true },
  { id: "groq", name_ar: "Groq", baseUrl: "https://api.groq.com/openai/v1", needsKey: true },
  { id: "unorouter", name_ar: "UnoRouter", baseUrl: "https://api.unorouter.com/v1", needsKey: true },
  { id: "ollama", name_ar: "Ollama (محلي)", baseUrl: "http://localhost:11434/v1", needsKey: false },
  { id: "openai", name_ar: "OpenAI", baseUrl: "https://api.openai.com/v1", needsKey: true },
  { id: "gemini", name_ar: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", needsKey: true },
  { id: "qwen", name_ar: "Qwen DashScope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", needsKey: true },
  { id: "freellmapi", name_ar: "FreeLLMAPI", baseUrl: "https://api.freellmapi.com/v1", needsKey: true },
  { id: "custom", name_ar: "مخصص", baseUrl: "", needsKey: true },
];

// ---------- 15.10 ثوابت حالات الفحص الإقليمي (النقطة + التسمية لكل حالة) ----------
function statusGlyph(status?: ProviderStatus): { dot: string; label: string; title?: string } {
  if (!status) return { dot: "⚪", label: "غير مفعّل", title: "فعّله كمزود نشط ثم أعد الفحص" };
  if (status.available) return { dot: "🟢", label: "متاح" };
  switch (status.error_type) {
    case "geo_blocked":
      return { dot: "🔴", label: "محظور بمنطقتك", title: status.error_ar ?? undefined };
    case "auth_invalid":
      return { dot: "🟡", label: "مفتاح غير صحيح", title: status.error_ar ?? undefined };
    case "rate_limited":
      return { dot: "🟠", label: "حد معدل الطلبات", title: status.error_ar ?? undefined };
    case "no_provider_key":
      return { dot: "🔑", label: "النموذج غير مخدوم", title: status.error_ar ?? undefined };
    case "network_down":
      return { dot: "⚫", label: "تعذر الوصول للشبكة", title: status.error_ar ?? undefined };
    default:
      return { dot: "❔", label: "غير معروف", title: status.error_ar ?? undefined };
  }
}

/** وقت الفحص النسبي (اختياري في صف الحالة) */
function relTime(ts: number): string {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 45) return "قبل ثوانٍ";
  const m = Math.floor(s / 60);
  if (m < 60) return `قبل ${m} د`;
  const h = Math.floor(m / 60);
  if (h < 24) return `قبل ${h} س`;
  return `قبل ${Math.floor(h / 24)} يوم`;
}

/** عرض مبلغ الرصيد بالدولار (البوابات تعيد قيماً عشرية صغيرة) */
function money(value: number | null | undefined, currency = "USD"): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  const unit = currency === "USD" ? "$" : "";
  const digits = Math.abs(value) > 0 && Math.abs(value) < 1 ? 4 : 2;
  return `${unit}${value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

/** عدّاد توكنز مقروء (فواصل آلاف) */
function count(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

export function SettingsTab() {
  const settings = useExtractorStore((s) => s.settings);
  const setSettings = useExtractorStore((s) => s.setSettings);
  const models = useExtractorStore((s) => s.models);
  const modelsSource = useExtractorStore((s) => s.modelsSource);
  const modelsFetching = useExtractorStore((s) => s.modelsFetching);
  const setModels = useExtractorStore((s) => s.setModels);
  const setModelsFetching = useExtractorStore((s) => s.setModelsFetching);
  const kbEntries = useExtractorStore((s) => s.kbEntries);
  const kbCorrections = useExtractorStore((s) => s.kbCorrections);
  const setKb = useExtractorStore((s) => s.setKb);
  // 15.10 حالة الفحص الإقليمي
  const addCustomProvider = useExtractorStore((s) => s.addCustomProvider);
  const removeCustomProvider = useExtractorStore((s) => s.removeCustomProvider);
  const updateCustomProvider = useExtractorStore((s) => s.updateCustomProvider);
  const retryExtraction = useExtractorStore((s) => s.retryExtraction);
  const clearFailures = useExtractorStore((s) => s.clearFailures);
  // 15.10 حالة الفحص الإقليمي
  const providerStatuses = useExtractorStore((s) => s.providerStatuses);
  const setProviderStatus = useExtractorStore((s) => s.setProviderStatus);

  const [profiles, setProfiles] = useState<EnhanceProfile[]>([]);
  const [kbByField, setKbByField] = useState<Record<string, number>>({});
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
const [auditLoading, setAuditLoading] = useState(false);
  const [providersChecking, setProvidersChecking] = useState(false);
  // 16: فحص الرمز/الحصة
  const [quotaChecking, setQuotaChecking] = useState(false);
  // الرصيد مرتبط بمفتاح المزود/الرابط الذي فُحص له — لا يُعرض بعد تبديلهما
  const [quotaState, setQuotaState] = useState<{ key: string; data: ProviderQuota } | null>(null);
  const quotaScopeKey = `${settings.provider}|${settings.baseUrl}`;
  const quota = quotaState && quotaState.key === quotaScopeKey ? quotaState.data : null;
  const modelQuotaMap = useExtractorStore((s) => s.modelQuotaMap);
  // حصة التوكنز لكل نموذج (البوابات لا تعلنها): تحرير سطري داخل بطاقة التوكنز
  const [limitEdit, setLimitEdit] = useState<string | null>(null);
  const [limitDraft, setLimitDraft] = useState("");
  const [limitSaving, setLimitSaving] = useState(false);
  // إظهار/إخفاء مفتاح API (زر العين داخل الحقل — بنمط حقول كلمة السر في Material)
  const [showApiKey, setShowApiKey] = useState(false);
  // تخصيص المفاتيح: مسودة مفتاح المزود النشط (لا تُكتب للمخزن إلا بزر «حفظ المفتاح»)
  const [keyDraft, setKeyDraft] = useState("");
  const [keyTesting, setKeyTesting] = useState(false);
  // موفرو مخصصين متعددين
  const [newCustomProvider, setNewCustomProvider] = useState({
    name_ar: "",
    baseUrl: "",
    needsKey: false,
    apiKey: "",
  });
  const [editingCustomProviderId, setEditingCustomProviderId] = useState<string | null>(null);
  const [editingCustomProvider, setEditingCustomProvider] = useState({
    name_ar: "",
    baseUrl: "",
    needsKey: false,
    apiKey: "",
  });
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentCustomProviders = settings.customProviders || [];

  // تعيين مزود نشط يشمل الموفرات المخصصة
  const currentProvider = useMemo(() => {
    const allProviders = [...PROVIDERS, ...currentCustomProviders];
    return allProviders.find((p) => p.id === settings.provider) ?? allProviders[0];
  }, [settings.provider, currentCustomProviders]);
  const needsKey = currentProvider.needsKey;

  // For custom providers, the API key is stored in providerKeys[customId]
  const currentCustomKey = settings.provider.startsWith("custom_")
    ? getProviderKey(settings, settings.provider)
    : "";

  // مفتاح المزود النشط المحفوظ (خاص به وحده) — والمسودة المنفصلة عنه
  const savedKey = useExtractorStore((s) => getProviderKey(s.settings, s.settings.provider));
  const keyDirty = keyDraft.trim() !== savedKey;

  // مزامنة المسودة مع مفتاح المزود النشط — تُعاد عند تبديل المزود أو بعد الحفظ أو
  // ترطيب localStorage المتأخر. لا تُمس أثناء الكتابة: الحفظ وحده هو ما يغيّر savedKey.
  useEffect(() => {
    const st = useExtractorStore.getState().settings;
    const draft = getProviderKey(st, st.provider);
    setTimeout(() => setKeyDraft(draft), 0);
  }, [savedKey]);

  // البروفايلات
  useEffect(() => {
    getProfiles()
      .then((r) => setProfiles(r.profiles ?? []))
      .catch(() => setProfiles([]));
  }, []);

  // ---------- 15.10 الفحص الإقليمي للمزودين (بمفاتيح مخصصة لكل مزود) ----------
  // يُفحص: المزود النشط دائماً (بمفتاحه الخاص إن وُجد) + أي مزود آخر يملك مفتاحاً
  // محفوظاً له + Ollama المحلي دائماً (بلا مفتاح). «مخصص» لا يُفحص إلا برابط مُدخل.
  // أي مزود بلا مفتاح لدينا يبقى ⚪ غير مفعّل بلا فحص. النتائج في متصفح المستخدم.
  const runProviderCheck = useCallback(async (): Promise<ProviderStatus[] | null> => {
    setProvidersChecking(true);
    try {
      const st = useExtractorStore.getState().settings;
      const items: { id: string; base_url: string; api_key?: string }[] = [];
      // أولًا المزودات المدمجة
      for (const p of PROVIDERS) {
        const key = getProviderKey(st, p.id);
        if (p.id === "custom") {
          if (p.id === st.provider && st.baseUrl.trim()) {
            items.push({ id: p.id, base_url: st.baseUrl.trim(), api_key: key || undefined });
          }
          continue;
        }
        if (p.id === st.provider) {
          // النشط يُفحص دائماً — حتى بلا مفتاح (لكشف الحظر الجغرافي مبكراً)
            items.push({
              id: p.id,
              base_url: st.baseUrl.trim() || p.baseUrl,
              api_key: key || undefined,
            });
        } else if (key) {
          // مزود آخر: يُفحص فقط إن امتلك مفتاحه الخاص
            items.push({ id: p.id, base_url: p.baseUrl, api_key: key });
        } else if (p.id === "ollama") {
          items.push({ id: p.id, base_url: p.baseUrl });
        }
      }
      // ثانيًا المزودات المخصصة
      for (const cp of st.customProviders) {
        const key = getProviderKey(st, cp.id);
        // إذا كان المزود المخصص هو النشط ولديه base_url، افحصه
        if (cp.id === st.provider && st.baseUrl.trim()) {
          items.push({ id: cp.id, base_url: st.baseUrl.trim(), api_key: key || undefined });
        }
        // إذا كان مزودًا مخصصًا غير نشط لكنه يملك مفتاحًا محفوظًا، افحصه برابطه الخاص
        else if (key && cp.baseUrl.trim()) {
          items.push({ id: cp.id, base_url: cp.baseUrl.trim(), api_key: key });
        }
        // Ollama المحلي لا يحتاج مفتاح، افحصه دائمًا (مع افتراض أنه Ollama)
        else if (cp.id === "ollama") {
          items.push({ id: cp.id, base_url: cp.baseUrl });
        }
      }
      if (items.length === 0) return null;
      const res = await healthBatch(items);
      const results = res.results ?? {};
      for (const [id, r] of Object.entries(results)) {
        // مفتاح API لا يُخزّن هنا إطلاقاً — available/error_type/host فقط (بند 15.6)
        setProviderStatus(id, {
          available: !!r.available,
          status: r.status ?? null,
          error_type: r.error_type ?? null,
          error_ar: r.error_ar ?? null,
          host: r.host ?? "",
          suggested_model: r.suggested_model ?? null,
        });
      }
      return Object.values(results);
    } catch {
      // الخدمة قد لا تكون منشورة بعد (404) — تعامل لطيف: بلا انهيار
      return null;
    } finally {
      setProvidersChecking(false);
    }
  }, [setProviderStatus]);

  // فحص تلقائي عند تحميل التبويب — مرة واحدة (مؤجّل قليلاً حتى يكتمل ترطيب الإعدادات المحفوظة)
  useEffect(() => {
    const t = setTimeout(() => {
      void runProviderCheck();
    }, 400);
    return () => clearTimeout(t);
  }, [runProviderCheck]);

  // زر إعادة الفحص — نفس المنطق + toast ملخص
  const onRecheck = useCallback(async () => {
    const results = await runProviderCheck();
    if (results === null) {
      toast.error("تعذر فحص المزودين — خدمة الفحص غير متاحة حالياً");
      return;
    }
    const okCount = results.filter((r) => r.available).length;
    const geoCount = results.filter((r) => !r.available && r.error_type === "geo_blocked").length;
    toast.success(`🟢 متاح: ${okCount} — 🔴 محظور: ${geoCount}`);
  }, [runProviderCheck]);

  // KB إحصاءات
  const refreshKb = useCallback(async () => {
    try {
      const stats = await kbStats();
      setKbByField(stats.by_field ?? {});
      const total = Object.values(stats.by_field ?? {}).reduce(
        (a: number, b) => a + (Number(b) || 0),
        0
      );
      setKb(stats.entries || 0, total);
    } catch {
      // الخدمة غير متصلة
    }
  }, [setKb]);

  useEffect(() => {
    setTimeout(() => { void refreshKb(); }, 0);
  }, [refreshKb]);

  // ---------- جلب النماذج ----------
  const doFetchModels = useCallback(async () => {
    const requestedBaseUrl = settings.baseUrl.trim();
    if (!requestedBaseUrl) {
      toast.warning("أدخل base_url أولاً");
      return;
    }
    setModelsFetching(true);
    try {
      // مفتاح المزود النشط يُقرأ من المخزن لحظة الطلب (مخصص له وحده — persist v2)
      const st = useExtractorStore.getState().settings;
      const key = getProviderKey(st, st.provider);
      const res = await fetchModels(requestedBaseUrl, key);
      // حارس سباق الطلبات: إن غيّر المستخدم المزود/base_url أثناء الجلب
      // تُتجاهل النتيجة القديمة (جلب بطيء لا يكتب فوق قائمة مزود أحدث)
      if (useExtractorStore.getState().settings.baseUrl.trim() !== requestedBaseUrl) return;
      setModels(res.models ?? [], res.source);
      // جلب بيانات التوكنز لكل نموذج (عدّاد محلي من usage.py) لعرض شريط الاستهلاك
      if (res.source === "live" && requestedBaseUrl.trim()) {
        const cur = useExtractorStore.getState().settings;
        const curKey = getProviderKey(cur, cur.provider);
        const q = await providerQuota(requestedBaseUrl.trim(), curKey || undefined, 10).catch(() => null);
        if (!q || useExtractorStore.getState().settings.baseUrl.trim() !== requestedBaseUrl.trim()) return;
        const map: Record<string, { total_tokens: number; limit_tokens: number | null; remaining_tokens: number | null; calls: number }> = {};
        for (const m of q.tokens?.models ?? []) {
          map[m.model] = {
            total_tokens: m.total_tokens ?? 0,
            limit_tokens: m.limit_tokens ?? null,
            remaining_tokens: m.remaining_tokens ?? null,
            calls: m.calls ?? 0,
          };
        }
        useExtractorStore.getState().setModelQuotaMap(map);
      }
      if (res.source === "fallback") {
        // رسالة الخلفية مُصنَّفة عربياً (لا مفتاح / مفتاح مرفوض / حظر جغرافي / شبكة)
        // — تُعرض كما هي لأنها تجيب «لماذا هذا الخطأ؟» وتشرح ماذا يُنبغي فعله
        toast.warning(res.error ?? "تعذر الجلب المباشر — عُرضت قائمة احتياطية مدمجة");
      } else {
        toast.success(`جُلبت ${res.models?.length ?? 0} نموذجاً`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل جلب النماذج");
    } finally {
      // حارس ثانٍ: لا تُطفئ مؤشر الجلب إن انطلق جلب أحدث بعده
      if (useExtractorStore.getState().settings.baseUrl.trim() === requestedBaseUrl) {
        setModelsFetching(false);
      }
    }
  }, [settings.baseUrl, setModels, setModelsFetching]);

  // جلب تلقائي مؤجل 700ms عند تغيير المزود/base_url — مفتاح المزود الجديد المحفوظ
  // يُستعمل تلقائياً؛ تعديل المسودة بلا حفظ لا يطلق الجلب (المفتاح غير الموثوق لا يُرسل)
  useEffect(() => {
    if (!settings.baseUrl.trim()) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      void doFetchModels();
    }, 700);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [settings.baseUrl, settings.provider, doFetchModels]);

  // ---------- عرض إحصائيات النماذج في بطاقة الإعدادات ----------
  const modelStats = useMemo(() => {
    const ready = models.filter((m) => m.free !== false && m.available);
    const needsKey = models.filter((m) => m.free !== false && !m.available);
    return {
      total: models.length,
      ready: ready.length,
      needsKey: needsKey.length,
      available: models.filter((m) => m.available).length,
    };
  }, [models]);

  // ---------- تصفية «المتوفر فقط» ----------
  const [showAvailableOnly, setShowAvailableOnly] = useState(false);

  // ---------- عرض القائمة المفلترة ----------
  const filteredModels = useMemo(() => {
    let list = [...models];
    if (showAvailableOnly) list = list.filter((m) => m.available);
    if (settings.visionOnly) list = list.filter((m) => m.vision);
    if (settings.freeFirst) {
      list.sort((a, b) => {
        const ra = freeRank(a);
        const rb = freeRank(b);
        if (ra !== rb) return ra - rb;
        if (a.vision !== b.vision) return a.vision ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }
    return list;
  }, [models, settings.visionOnly, settings.freeFirst, showAvailableOnly]);

  const onProviderChange = (id: string) => {
    const p = PROVIDERS.find((x) => x.id === id);
    const cp = (settings.customProviders || []).find((x) => x.id === id);
    setSettings({
      provider: id,
      baseUrl: (p && id !== "custom") ? p.baseUrl : (cp ? cp.baseUrl : ""),
    });
  };

  // ---------- حفظ / فحص مفتاح المزود النشط (تخصيص المفاتيح) ----------
  const onSaveKey = async () => {
    const v = keyDraft.trim();
    if (v) {
      // التحقق من أن المفتاح صالح لهذا المزود قبل الحفظ
      const url = settings.baseUrl.trim() || currentProvider.baseUrl;
      try {
        const validation = await validateProviderKey(settings.provider, v, url);
        if (!validation.valid) {
          toast.error(validation.errorAr || `المفتاح لا يعمل مع ${currentProvider.name_ar}`);
          return;
        }
      } catch {
        toast.warning("تعذر التحقق من المفتاح — سيتم الحفظ لكنه قد لا يعمل");
      }
    }
    setSettings({
      providerKeys: { ...(settings.providerKeys ?? {}), [settings.provider]: v },
    });
    if (v) {
      toast.success(`حُفظ مفتاح ${currentProvider.name_ar} ✓ تم التحقق`);
      if (settings.baseUrl.trim()) void doFetchModels();
    } else {
      toast.info(`أُزيل مفتاح ${currentProvider.name_ar}`);
    }
  };

  const onTestKey = async () => {
    const url =
      settings.baseUrl.trim() ||
      (currentProvider.id !== "custom" ? currentProvider.baseUrl : "");
    if (!url) {
      toast.warning("أدخل base_url أولاً ثم افحص المفتاح");
      return;
    }
    // الفحص يجري على قيمة الحقل الحالية (قبل أو بعد الحفظ) وإلا المفتاح المحفوظ
    const keyToTest = keyDraft.trim() || savedKey;
    if (!keyToTest) {
      toast.warning("أدخل المفتاح أولاً ثم افحصه");
      return;
    }
    setKeyTesting(true);
    try {
      const r = await healthCheck(url, keyToTest);
      setProviderStatus(currentProvider.id, {
        available: !!r.available,
        status: r.status ?? null,
        error_type: r.error_type ?? null,
        error_ar: r.error_ar ?? null,
        host: r.host ?? "",
        suggested_model: r.suggested_model ?? null,
      });
      if (r.available) {
        toast.success(
          `✅ المفتاح صحيح — ${currentProvider.name_ar} متاح (${r.host || url})`
        );
      } else if (r.error_type === "auth_invalid") {
        toast.error(`❌ ${r.error_ar ?? "مفتاح API غير صحيح أو منتهٍ"}`);
      } else if (r.error_type === "rate_limited") {
        toast.warning(
          `🟠 ${r.error_ar ?? "حد معدل الطلبات"} — غالباً المفتاح صحيح، انتظر قليلاً`
        );
      } else {
        toast.warning(`⚠️ ${r.error_ar ?? "تعذر التأكد من صحة المفتاح"}`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل فحص المفتاح");
    } finally {
      setKeyTesting(false);
    }
  };

  const onCheckQuota = async () => {
    const url =
      settings.baseUrl.trim() ||
      (currentProvider.id !== "custom" ? currentProvider.baseUrl : "");
    if (!url) {
      toast.warning("أدخل base_url أولاً ثم افحص الرصيد");
      return;
    }
    const keyToCheck = keyDraft.trim() || savedKey;
    if (!keyToCheck) {
      toast.warning("أدخل المفتاح أولاً ثم افحص الرصيد");
      return;
    }
    setQuotaChecking(true);
    setQuotaState(null);
    const scopeKey = `${settings.provider}|${settings.baseUrl}`;
    try {
      const q = await providerQuota(url, keyToCheck);
      setQuotaState({ key: scopeKey, data: q });
      // subdu per-model quota data in the store so progress bars appear next
      // to each model in the radio group after clicking "فحص الرصيد"
      if (q.tokens?.models) {
        const map: Record<string, { total_tokens: number; limit_tokens: number | null; remaining_tokens: number | null; calls: number }> = {};
        for (const m of q.tokens.models) {
          map[m.model] = {
            total_tokens: m.total_tokens ?? 0,
            limit_tokens: m.limit_tokens ?? null,
            remaining_tokens: m.remaining_tokens ?? null,
            calls: m.calls ?? 0,
          };
        }
        useExtractorStore.getState().setModelQuotaMap(map);
      }
      const cur = q.currency || "USD";
      const usedTxt = q.used !== null && q.used !== undefined
        ? ` — المستهلك: ${money(q.used, cur)}`
        : "";
      const tokTxt = q.tokens && q.tokens.total_tokens
        ? ` — التوكنز: ${count(q.tokens.total_tokens)}` +
          (q.tokens.remaining_tokens !== null && q.tokens.remaining_tokens !== undefined
            ? ` (المتبقي ${count(q.tokens.remaining_tokens)})`
            : "")
        : "";
      if (q.exhausted) {
        toast.warning(`⚠️ الرصيد ${currentProvider.name_ar} مستنزف${usedTxt}${tokTxt}`);
      } else if (q.status === "active" && (q.remaining !== null || q.used !== null)) {
        const remTxt = q.remaining !== null && q.remaining !== undefined
          ? `المتبقي: ${money(q.remaining, cur)}${q.limit ? ` من ${money(q.limit, cur)}` : ""}`
          : "لا سقف معلن";
        toast.success(`رصيد ${currentProvider.name_ar}: ${remTxt}${usedTxt}${tokTxt}`);
      } else if (q.status === "unlimited") {
        toast.success(q.error_ar ?? "لا توجد حصة محدودة");
      } else {
        toast.info((q.error_ar ?? q.note_ar ?? "تعذر فحص الرصيد") + tokTxt);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل فحص الرصيد");
    } finally {
      setQuotaChecking(false);
    }
  };

  // حصة نموذج: تُحفظ محلياً في الخلفية (data/token_limits.json) ويُعاد الملخص
  // الجديد فوراً حتى تظهر الأعمدة الثلاثة: الحصة الكاملة/المستهلك/المتبقي.
  const onSaveTokenLimit = async (model: string, raw: string) => {
    const url =
      settings.baseUrl.trim() ||
      (currentProvider.id !== "custom" ? currentProvider.baseUrl : "");
    if (!url) {
      toast.warning("أدخل base_url أولاً ثم حدّد الحصة");
      return;
    }
    const cleaned = (raw || "").replace(/[^\d]/g, "");
    const value = cleaned ? parseInt(cleaned, 10) : 0;
    setLimitSaving(true);
    try {
      const res = await setTokenLimit(url, model, value > 0 ? value : null);
      if (res.tokens) {
        const scopeKey = `${settings.provider}|${settings.baseUrl}`;
        setQuotaState((s) =>
          s && s.key === scopeKey && s.data.tokens
            ? {
                key: s.key,
                data: {
                  ...s.data,
                  tokens: {
                    ...s.data.tokens,
                    ...res.tokens,
                    // القيم المعلنة من البوابة تبقى كما هي
                    remaining: s.data.tokens.remaining,
                    remaining_note_ar: s.data.tokens.remaining_note_ar,
                  },
                },
              }
            : s
        );
      }
      toast.success(
        value > 0
          ? `حصة ${model}: ${count(value)} توكن`
          : `حُذفت حصة ${model}`
      );
      setLimitEdit(null);
      setLimitDraft("");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "تعذر حفظ الحصة");
    } finally {
      setLimitSaving(false);
    }
  };

  // حارس اتساق النموذج مع المزود: عند التبديل قد يبقى نموذج المزود السابق مختاراً —
  // إن لم يعد ضمن قائمة المزود الحالي (أو كان نموذجاً غير رؤيوي مع تفعيل visionOnly)
  // يُختار تلقائياً نموذج رؤية موثوق (مجاني أولاً)
  // — يمنع أخطاء «فشل غير متوقع» عند إرسال اسم نموذج لا يعرفه المزود الجديد
  useEffect(() => {
    if (models.length === 0) return;
    const current = models.find((m) => m.name === settings.model);
    // freeFirst مفعّل واختيار حالي مدفوع مؤكد ⇒ لا يصلح لمفتاح مجاني (403 Access denied)
    // «غير معلن» (null) لا يُعدّ مدفوعاً — لا نُسقط اختيار المستخدم بلا دليل على الدفع
    const paidUnderFreeFirst = !!(
      settings.freeFirst && current && current.free === false && current.vision
    );
    if (current && !(settings.visionOnly && !current.vision) && !paidUnderFreeFirst) return;
    const pool = settings.visionOnly ? models.filter((m) => m.vision) : models;
    const base = pool.length > 0 ? pool : models;
    const sorted = settings.freeFirst
      ? [...base].sort((a, b) => {
          const ra = freeRank(a);
          const rb = freeRank(b);
          if (ra !== rb) return ra - rb;
          if (a.vision !== b.vision) return a.vision ? -1 : 1;
          return a.name.localeCompare(b.name);
        })
      : base;
    // نماذج مجانية أثبتت عملياً أنها ترى الصور وتستخرج الجداول (اختبار 26K0185):
    // لا نختار «lite» تلقائياً لأنها تُسقط المرفقات وتدّعي عدم وجود جدول،
    // ولا نموذجاً مدفوعاً مؤكد ما دام freeFirst مفعّلاً.
    const preferred = PREFERRED_FREE_VISION.find((n) => {
      const hit = sorted.find((m) => m.name.toLowerCase() === n);
      return !!hit && (!settings.freeFirst || hit.free !== false);
    });
    const first = preferred
      ? sorted.find((m) => m.name.toLowerCase() === preferred)
      : sorted[0];
    if (first) setSettings({ model: first.name });
  }, [models, settings.model, settings.visionOnly, settings.freeFirst, setSettings]);

  // ترحيل لمرة واحدة: النماذج التي أثبت الاختبار أنها تُسقط صور PDF الكبيرة
  // (وتدّعي «لا جدول») تُستبدل بنموذج رؤية موثوق — مرة واحدة فقط حتى لا نُصارع
  // اختيار المستخدم لاحقاً.
  useEffect(() => {
    if (models.length === 0) return;
    const flagKey = "legendary-model-autofix-v1";
    try {
      if (localStorage.getItem(flagKey)) return;
    } catch {
      return;
    }
    const flaky = [
      "gemini-3.5-flash-lite:free",
      "gemini-3.6-flash:free",
      "gemini-2.5-flash-lite:free",
    ];
    const cur = settings.model.toLowerCase();
    if (!flaky.includes(cur)) {
      try { localStorage.setItem(flagKey, "1"); } catch { /* ignore */ }
      return;
    }
    const pick = PREFERRED_FREE_VISION.find((n) =>
      models.some((m) => m.name.toLowerCase() === n)
    );
    if (pick) {
      setSettings({ model: pick });
      try { localStorage.setItem(flagKey, "1"); } catch { /* ignore */ }
      toast.info(`تم اختيار «${pick}» لأنه يرى صور PDF فعلاً — يمكنك تغييره من القائمة`);
    }
  }, [models, settings.model, setSettings]);

  // 15.10.4 الترتيب الإقليمي: المتاح فعلياً (available=true) أولاً، ثم غير المفحوص، ثم غير المتاح أخيراً.
  // لا يختفي أي مزود — المحظور يُدفع للأسفل بشارة 🔴 (قد يعمل لاحقاً أو بشبكة مختلفة).
  const sortedProviders = (() => {
    const allProviders = [...PROVIDERS, ...currentCustomProviders];
    const rank = (id: string): number => {
      const st = providerStatuses[id];
      if (!st) return 1; // غير مفحوص
      return st.available ? 0 : 2;
    };
    return allProviders.sort((a, b) => rank(a.id) - rank(b.id));
  })();

  const activeStatus = providerStatuses[settings.provider];
  const activeGeoBlocked =
    !!activeStatus && !activeStatus.available && activeStatus.error_type === "geo_blocked";
  const ollamaStatus = providerStatuses["ollama"];

  const openAudit = async () => {
    setAuditOpen(true);
    setAuditLoading(true);
    try {
      const res = await getAudit(50);
      setAuditEntries(res.entries ?? []);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "فشل جلب السجل التدقيقي");
    } finally {
      setAuditLoading(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* بطاقة المزود */}
      <Card className="lg:col-span-2">
        <CardContent className="p-4 space-y-4">
          <h3 className="font-bold flex items-center gap-1">
            <KeyRound className="h-4 w-4 text-primary" /> المزود والنموذج
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label>المزود</Label>
              <Select value={settings.provider} onValueChange={onProviderChange}>
                <SelectTrigger className="min-h-11" aria-label="اختيار المزود">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {sortedProviders.map((p) => {
                    const g = statusGlyph(providerStatuses[p.id]);
                    // 🔑 = له مفتاحه الخاص المحفوظ (تخصيص المفاتيح) — طمأنة بصرية للحفظ
                    const hasOwnKey = !!getProviderKey(settings, p.id);
                    return (
                      <SelectItem key={p.id} value={p.id}>
                        <span className="flex items-center gap-2">
                          <span aria-hidden>{g.dot}</span>
                          {p.name_ar}
                          {hasOwnKey && (
                            <KeyRound
                              className="h-3 w-3 text-primary shrink-0"
                              aria-label="له مفتاح محفوظ"
                            />
                          )}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
            {needsKey && (
              <div className="space-y-1.5">
                <Label>base_url</Label>
                <Input
                  value={settings.baseUrl}
                  onChange={(e) => setSettings({ baseUrl: e.target.value })}
                  placeholder="https://…/v1"
                  dir="ltr"
                  className="min-h-11"
                />
                <p className="text-xs text-muted-foreground">
                  أدخل <b>جذر الـ API</b> وليس نقطة نهاية كاملة — مثال:
                  <code dir="ltr" className="mx-1 px-1 rounded bg-muted">https://api.unorouter.com/v1</code>
                  (إن لصقت رابط نهاية مثل /images/generations فسيُسوَّى تلقائياً).
                </p>
                {/* 15.10.7 تلميح «مخصص» — خادم وسيط لمناطق الحظر الجغرافي */}
                {settings.provider === "custom" && (
                  <p className="text-[11px] text-tertiary border border-tertiary/30 rounded-lg p-2 bg-tertiary/10">
                    لمناطق الحظر الجغرافي: أدخل رابط خادم وسيط (Relay) يعيد توجيه الطلبات بدل النقطة الرسمية المحظورة — لا تعديل كود مطلوب.
                  </p>
                )}
              </div>
            )}
            {needsKey && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="api-key-input">api_key</Label>
                  {keyDirty && (
                    <Badge
                      variant="outline"
                      className="text-[10px] border-tertiary/50 text-tertiary bg-tertiary/10"
                    >
                      تغييرات غير محفوظة
                    </Badge>
                  )}
                </div>
                <div className="relative" dir="ltr">
                  <Input
                    id="api-key-input"
                    type={showApiKey ? "text" : "password"}
                    value={keyDraft}
                    onChange={(e) => setKeyDraft(e.target.value)}
                    placeholder="sk-…"
                    className="min-h-11 pe-11"
                    autoComplete="off"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => setShowApiKey((v) => !v)}
                    aria-label={showApiKey ? "إخفاء مفتاح API" : "إظهار مفتاح API"}
                    aria-pressed={showApiKey}
                    title={showApiKey ? "إخفاء مفتاح API" : "إظهار مفتاح API"}
                    className="absolute end-1 top-1/2 size-8 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    {showApiKey ? (
                      <EyeOff className="h-4 w-4" aria-hidden />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden />
                    )}
                  </Button>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-9"
                    onClick={() => void onSaveKey()}
                    disabled={!keyDirty}
                    title={
                      !keyDirty
                        ? keyDraft.trim()
                          ? "المفتاح محفوظ مسبقاً لهذا المزود — لا تغييرات لحفظها"
                          : "الصق مفتاح هذا المزود أولاً ثم احفظه"
                        : `حفظ مفتاح ${currentProvider.name_ar} — مخصص له وحده`
                    }
                  >
                    <Save className="h-4 w-4 me-1" aria-hidden /> حفظ المفتاح
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-9"
                    onClick={() => void onTestKey()}
                    disabled={keyTesting || (!keyDraft.trim() && !savedKey)}
                    title="يتحقق من المفتاح لدى المزود نفسه بطلب خفيف على /models"
                  >
                    {keyTesting ? (
                      <Loader2 className="h-4 w-4 me-1 animate-spin" aria-hidden />
                    ) : (
                      <ShieldCheck className="h-4 w-4 me-1" aria-hidden />
                    )}
                    فحص المفتاح
                  </Button>
                  {!keyDirty && savedKey && (
                    <span className="text-[11px] text-primary flex items-center gap-1">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> محفوظ لهذا المزود
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-muted-foreground flex flex-wrap items-center gap-2 mt-1">
                  {quota && (
                    <>
                      {quota.exhausted ? (
                        <span className="text-destructive font-medium">
                          🔴 الرصيد مستنزف
                          {quota.used !== null && quota.used !== undefined &&
                            ` — المستهلك: ${money(quota.used, quota.currency)}`}
                        </span>
                      ) : quota.status === "active" ? (
                        <>
                          {quota.remaining !== null && quota.remaining !== undefined ? (
                            <span>
                              🟢 المتبقي:{" "}
                              <b>{money(quota.remaining, quota.currency)}</b>
                              {quota.limit !== null && quota.limit !== undefined && (
                                <span className="text-muted-foreground">
                                  {" "}من {money(quota.limit, quota.currency)}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span>🟢 الرصيد متاح — المتبقي غير معلن من البوابة</span>
                          )}
                          <span className="text-muted-foreground">
                            💸 المستهلك: <b>{money(quota.used, quota.currency)}</b>
                          </span>
                          {quota.note_ar && (
                            <span className="text-muted-foreground/80" title={quota.note_ar}>
                              ({quota.note_ar})
                            </span>
                          )}
                        </>
                      ) : quota.status === "unlimited" ? (
                        <span>🟢 بلا حد — مزود محلي</span>
                      ) : quota.status === "unsupported" ? (
                        <span className="text-muted-foreground">
                          {quota.error_ar || "يراجع لوحة التحكم للرصيد"}
                        </span>
                      ) : (
                        <span>{quota.error_ar || "حالة غير معروفة"}</span>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2"
                        onClick={() => void onCheckQuota()}
                        disabled={quotaChecking}
                        title="إعادة فحص الرصيد — المتبقي والمستهلك"
                      >
                        <RefreshCw
                          className={`h-3 w-3 me-1 ${quotaChecking ? "animate-spin" : ""}`}
                          aria-hidden
                        />
                        إعادة فحص
                      </Button>
                    </>
                  )}
                  {!quota && !quotaChecking && (keyDraft.trim() || savedKey) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-9"
                      onClick={() => void onCheckQuota()}
                      title="يتحقق من الرصيد/الحصة المتاحة لدى هذا المزود (المتبقي والمستهلك)"
                    >
                      <Wallet className="h-4 w-4 me-1" aria-hidden /> فحص الرصيد
                    </Button>
                  )}
                  {quotaChecking && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-9"
                      disabled
                      title="يتحقق من الرصيد/الحصة المتاحة لدى هذا المزود"
                    >
                      <Loader2 className="h-3 w-3 me-1 animate-spin" aria-hidden /> جاري الفحص...
                    </Button>
                  )}
                </div>
                {quota?.tokens && (() => {
                  const tk = quota.tokens;
                  const totalLimit = tk.limit_tokens ?? (modelQuotaMap[settings.model]?.limit_tokens ?? null);
                  const totalRemaining = tk.remaining_tokens ?? (modelQuotaMap[settings.model]?.remaining_tokens ?? null);
                  return (
                    <div className="mt-2 rounded-md border bg-muted/20 p-2 text-[11px] space-y-2">
                      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                        <div className="rounded border bg-background/70 px-2 py-1">
                          <div className="text-muted-foreground">🔤 التوكنز الكلي</div>
                          <div className="font-mono text-sm font-semibold">
                            {count(tk.total_tokens)}
                          </div>
                        </div>
                        <div className="rounded border bg-background/70 px-2 py-1">
                          <div className="text-muted-foreground">📦 الحصة الكاملة</div>
                          <div className="font-mono text-sm font-semibold">
                            {totalLimit === null ? (
                              <span className="text-muted-foreground">غير محددة</span>
                            ) : (
                              count(totalLimit)
                            )}
                          </div>
                        </div>
                        <div className="rounded border bg-background/70 px-2 py-1">
                          <div className="text-muted-foreground">📉 المستهلك</div>
                          <div className="font-mono text-sm font-semibold">
                            {count(tk.total_tokens)}
                          </div>
                        </div>
                        <div className="rounded border bg-background/70 px-2 py-1">
                          <div className="text-muted-foreground">✅ المتبقي</div>
                          <div className="font-mono text-sm font-semibold text-primary">
                            {totalRemaining === null ? (
                              <span className="text-muted-foreground">غير معلن</span>
                            ) : (
                              count(totalRemaining)
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                        <span>
                          إدخال {count(tk.prompt_tokens)} · إخراج{" "}
                          {count(tk.completion_tokens)} · {count(tk.calls)} استدعاء
                        </span>
                        {tk.estimated_calls > 0 && (
                          <span className="text-amber-600" title="قنوات لم تُرجع usage فحُسب من طول النص">
                            منها {count(tk.estimated_calls)} تقديرية
                          </span>
                        )}
                      </div>

                      {tk.models.length > 0 ? (
                        <div className="max-h-44 overflow-y-auto pe-1">
                          <table className="w-full text-[11px]">
                            <thead>
                              <tr className="text-muted-foreground">
                                <th className="text-start font-medium py-0.5">النموذج</th>
                                <th className="text-start font-medium py-0.5">الحصة الكاملة</th>
                                <th className="text-start font-medium py-0.5">المستهلك</th>
                                <th className="text-start font-medium py-0.5">المتبقي</th>
                                <th className="py-0.5" />
                              </tr>
                            </thead>
                            <tbody>
                              {tk.models.slice(0, 12).map((m) => (
                                <tr key={m.model} className="border-t border-border/40 align-top">
                                  <td className="py-0.5 pe-1 max-w-[150px] truncate" title={m.model}>
                                    {m.model}
                                  </td>
                                  <td className="py-0.5 font-mono whitespace-nowrap">
                                    {m.limit_tokens ? (
                                      count(m.limit_tokens)
                                    ) : (
                                      <span className="text-muted-foreground">—</span>
                                    )}
                                  </td>
                                  <td className="py-0.5 font-mono whitespace-nowrap">
                                    {count(m.total_tokens)}
                                    <span className="text-muted-foreground">
                                      {" "}({count(m.calls)})
                                    </span>
                                  </td>
                                  <td className="py-0.5 font-mono whitespace-nowrap text-primary">
                                    {m.remaining_tokens === null ||
                                    m.remaining_tokens === undefined ? (
                                      <span className="text-muted-foreground">—</span>
                                    ) : (
                                      count(m.remaining_tokens)
                                    )}
                                  </td>
                                  <td className="py-0.5 text-end whitespace-nowrap">
                                    {limitEdit === m.model ? (
                                      <span className="inline-flex items-center gap-1">
                                        <input
                                          value={limitDraft}
                                          onChange={(e) => setLimitDraft(e.target.value)}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                              void onSaveTokenLimit(m.model, limitDraft);
                                            } else if (e.key === "Escape") {
                                              setLimitEdit(null);
                                              setLimitDraft("");
                                            }
                                          }}
                                          inputMode="numeric"
                                          placeholder="1000000"
                                          aria-label={`حصة ${m.model} بالتوكنز`}
                                          className="h-6 w-24 rounded border bg-background px-1 font-mono"
                                          autoFocus
                                        />
                                        <button
                                          type="button"
                                          onClick={() => void onSaveTokenLimit(m.model, limitDraft)}
                                          disabled={limitSaving}
                                          className="text-primary disabled:opacity-50"
                                        >
                                          حفظ
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setLimitEdit(null);
                                            setLimitDraft("");
                                          }}
                                          className="text-muted-foreground"
                                        >
                                          إلغاء
                                        </button>
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setLimitEdit(m.model);
                                          setLimitDraft(
                                            m.limit_tokens ? String(m.limit_tokens) : ""
                                          );
                                        }}
                                        className="text-primary hover:underline"
                                        title="حدّد الحصة الكاملة لهذا النموذج بالتوكنز ليُحسب المتبقي"
                                      >
                                        {m.limit_tokens ? "تعديل" : "+ حصة"}
                                      </button>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          {tk.models.length > 12 && (
                            <p className="text-muted-foreground">
                              + {tk.models.length - 12} نموذجاً آخر…
                            </p>
                          )}
                        </div>
                      ) : (
                        <p className="text-muted-foreground">
                          لا استهلاك مسجّل بعد — يُحسب من أول استخراج عبر التطبيق.
                        </p>
                      )}

                      <p className="text-muted-foreground/80 leading-relaxed">
                        {tk.remaining_note_ar}
                        {totalLimit === null && (
                          <>
                            {" "}
                            اضغط «+ حصة» بجانب أي نموذج لتحديد حصته الكاملة (مثلاً حصة
                            شهرية) فيظهر المستهلك والمتبقي لكل نموذج.
                          </>
                        )}
                      </p>
                    </div>
                  );
                })()}
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  كل مزود له <b>مفتاحه الخاص</b> — ما تحفظه هنا يخص «{currentProvider.name_ar}»
                  فقط ولا يُعرض ولا يُرسل عند التبديل إلى مزود آخر. المفاتيح في متصفحك فقط.
                </p>
              </div>
            )}
          </div>

          {/* 15.10 لافتة الحظر الجغرافي للمزود النشط */}
          {activeGeoBlocked && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3">
              <span aria-hidden className="mt-0.5 shrink-0">🔴</span>
              <p className="text-xs text-destructive">
                {activeStatus?.error_ar ??
                  "هذا المزود غير متاح بمنطقتك حالياً — جرّب مزوداً آخر أو نموذجاً محلياً"}
                <br />
                اختر مزوداً 🟢 من القائمة أو فعّل Ollama المحلي.
              </p>
            </div>
          )}

          <div className="flex items-start gap-2 rounded-lg border border-primary/30 bg-primary/10 p-3">
            <ShieldCheck className="h-4 w-4 text-primary mt-0.5 shrink-0" />
            <p className="text-xs text-primary">
              المفاتيح مخصصة لكل مزود على حدة وتبقى في متصفحك (localStorage) ولا تُخزَّن في
              الخادم أو أي ملف إعدادات — تُرسل مع كل طلب للمزود المقصود فقط كما يتطلب العقد.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => void doFetchModels()}
              disabled={modelsFetching}
            >
              {modelsFetching ? (
                <Loader2 className="h-4 w-4 me-1 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4 me-1" />
              )}
              🔄 جلب النماذج
            </Button>
            {modelsSource && (
              <Badge variant="secondary" className="text-xs">
                {models.length} نموذج — {modelsSource === "live" ? "مباشر" : "احتياطي مدمج"}
              </Badge>
            )}
          </div>

          {/* قائمة النماذج */}
          {models.length > 0 && (
            <>
              {/* بطاقة إحصائيات النماذج */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div className="rounded-lg border bg-card p-3 text-center">
                  <div className="text-lg font-bold">{modelStats.total}</div>
                  <div className="text-xs text-muted-foreground">إجمالي</div>
                </div>
                <div className="rounded-lg border border-primary/30 bg-primary/10 p-3 text-center">
                  <div className="text-lg font-bold text-primary">{modelStats.ready}</div>
                  <div className="text-xs text-primary/80">✅ جاهز</div>
                </div>
                <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-center">
                  <div className="text-lg font-bold text-warning">{modelStats.needsKey}</div>
                  <div className="text-xs text-warning/80">🔑 يحتاج مفتاح</div>
                </div>
                <div className="rounded-lg border bg-card p-3 text-center">
                  <div className="text-lg font-bold">{modelStats.available}</div>
                  <div className="text-xs text-muted-foreground">متوفر للاتصال</div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 mt-3">
                <Button
                  variant={showAvailableOnly ? "default" : "outline"}
                  size="sm"
                  onClick={() => setShowAvailableOnly((v) => !v)}
                  className="min-h-9 text-xs"
                >
                  {showAvailableOnly ? "عرض الكل" : "المتوفر فقط"}
                </Button>
                <div className="flex items-center gap-2">
                  <Switch
                    id="free-first"
                    checked={settings.freeFirst}
                    onCheckedChange={(v) => setSettings({ freeFirst: v })}
                  />
                  <Label htmlFor="free-first" className="text-sm cursor-pointer">
                    ⭐ مجاني أولاً
                  </Label>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    id="vision-only"
                    checked={settings.visionOnly}
                    onCheckedChange={(v) => setSettings({ visionOnly: v })}
                  />
                  <Label htmlFor="vision-only" className="text-sm cursor-pointer">
                    👁 الرؤيوية فقط
                  </Label>
                </div>
              </div>
              <ScrollArea className="h-64 custom-scroll rounded-lg border">
                <RadioGroup
                  value={settings.model}
                  onValueChange={(v) => setSettings({ model: v })}
                  className="p-2 gap-1"
                >
                  {filteredModels.map((m) => (
                    <Label
                      key={m.name}
                      htmlFor={`model-${m.name}`}
                      className={`flex items-center gap-3 rounded-lg border p-3 cursor-pointer min-h-11 transition-colors ${
                        settings.model === m.name
                          ? "border-primary bg-primary/10"
                          : "hover:bg-accent/50"
                      }`}
                    >
                      <RadioGroupItem value={m.name} id={`model-${m.name}`} />
                      <span className="font-mono text-xs truncate flex-1" dir="ltr">
                        {m.name}
                      </span>
                      <div className="flex gap-1 shrink-0">
                        {m.free === true ? (
                          <Badge variant="outline" className="text-[10px] border-primary/40 text-primary">
                            ⭐ مجاني
                          </Badge>
                        ) : m.free === false ? (
                          <Badge variant="outline" className="text-[10px]">
                            💳 مدفوع
                          </Badge>
                        ) : (
                          <Badge
                            variant="outline"
                            className="text-[10px] border-amber-500/40 text-amber-600"
                            title="الكتالوج لا يفصح عن تسعير هذا النموذج — غير مصنَّف مدفوعاً بغير دليل"
                          >
                            🟡 غير معلن
                          </Badge>
                        )}
                        {m.vision ? (
                          <Badge variant="outline" className="text-[10px] border-tertiary/40 text-tertiary">
                            👁 رؤيوي
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px]">
                            📄 نصي
                          </Badge>
                        )}
                        {modelQuotaMap[m.name] && (() => {
                              const mq = modelQuotaMap[m.name];
                              if (!mq) return null;
                              const pct = mq.limit_tokens !== null && mq.limit_tokens > 0
                                ? Math.min(100 * mq.total_tokens / mq.limit_tokens, 100)
                                : 0;
                              const used = count(mq.total_tokens);
                              const limit = count(mq.limit_tokens ?? 0);
                              return (
                                <div className="flex-0 shrink-0 w-24 flex flex-col gap-0.5">
                                  <div className="text-[9px] text-muted-foreground leading-none">
                                    📊
                                  </div>
                                  <div className="w-full h-1.5 rounded bg-muted/30 overflow-hidden mt-1">
                                    <div
                                      className="h-full rounded bg-primary/40"
                                      style={{ width: `${pct}%` }}
                                      title={`${used} ${mq.limit_tokens !== null ? `من ${limit}` : ""}`}
                                    />
                                  </div>
                                  <div className="text-[9px] text-muted-foreground leading-none">
                                    {mq.limit_tokens !== null ? `${used}/${limit}` : used}
                                  </div>
                                </div>
                              );
                            })()}
                      </div>
                    </Label>
                  ))}
                </RadioGroup>
              </ScrollArea>
              <p className="text-xs text-muted-foreground">
                النموذج المختار: <span className="font-mono" dir="ltr">{settings.model}</span>
              </p>
            </>
          )}
        </CardContent>
      </Card>

      {/* 15.11 إدارة مزودي المخصصين */}
      <Card className="lg:col-span-2">
        <CardContent className="p-4 space-y-4">
          <h3 className="font-bold flex items-center gap-1">
            <Cog className="h-4 w-4 text-primary" /> مزودي المخصصين
          </h3>
          {currentCustomProviders.length === 0 && (
            <p className="text-muted-foreground text-sm">
              لا يوجد مزودو مخصصون بعد. يمكنك إضافة مزود جديد من أسفل.
            </p>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <Label>اسم المزود (العربية)</Label>
              <Input
                value={editingCustomProviderId ? editingCustomProvider.name_ar : newCustomProvider.name_ar}
                onChange={(e) => {
                  if (editingCustomProviderId) {
                    setEditingCustomProvider({ ...editingCustomProvider, name_ar: e.target.value });
                  } else {
                    setNewCustomProvider({ ...newCustomProvider, name_ar: e.target.value });
                  }
                }}
                className="min-h-11"
                dir="rtl"
              />
            </div>
            <div>
              <Label>الرابط (base_url)</Label>
              <Input
                value={editingCustomProviderId ? editingCustomProvider.baseUrl : newCustomProvider.baseUrl}
                onChange={(e) => {
                  if (editingCustomProviderId) {
                    setEditingCustomProvider({ ...editingCustomProvider, baseUrl: e.target.value });
                  } else {
                    setNewCustomProvider({ ...newCustomProvider, baseUrl: e.target.value });
                  }
                }}
                placeholder="https://…/v1"
                className="min-h-11"
              />
              <p className="text-xs text-muted-foreground">
                الرابط الجذري للمثيل API — لا يشمل نقطة نهاية (endpoint).
              </p>
            </div>
          </div>

          {/* switch needs_key */}
          <div className="flex items-center gap-2">
            <Switch
              id="needs-key"
              checked={editingCustomProviderId ? editingCustomProvider.needsKey : newCustomProvider.needsKey}
              onCheckedChange={(v) => {
                if (editingCustomProviderId) {
                  setEditingCustomProvider({ ...editingCustomProvider, needsKey: v });
                } else {
                  setNewCustomProvider({ ...newCustomProvider, needsKey: v });
                }
              }}
            />
            <Label htmlFor="needs-key" className="text-sm cursor-pointer">
              يحتاج إلى مفتاح API
            </Label>
          </div>

          {/* API key input - shows when needsKey is true */}
          {(editingCustomProviderId ? editingCustomProvider.needsKey : newCustomProvider.needsKey) && (
            <div className="space-y-1.5">
              <Label htmlFor="custom-api-key">مفتاح API</Label>
              <Input
                id="custom-api-key"
                type="password"
                value={editingCustomProviderId ? editingCustomProvider.apiKey : newCustomProvider.apiKey}
                onChange={(e) => {
                  if (editingCustomProviderId) {
                    setEditingCustomProvider({ ...editingCustomProvider, apiKey: e.target.value });
                  } else {
                    setNewCustomProvider({ ...newCustomProvider, apiKey: e.target.value });
                  }
                }}
                placeholder="sk-…"
                dir="ltr"
                className="min-h-11"
              />
            </div>
          )}

{/* Action buttons: add / edit */}
          <div className="flex gap-2 flex-wrap">
            <Button
              variant="default"
              size="sm"
              className="min-h-11"
              onClick={() => {
                if (editingCustomProviderId) {
                  // Save edit
                  updateCustomProvider(editingCustomProviderId, {
                    name_ar: editingCustomProvider.name_ar,
                    baseUrl: editingCustomProvider.baseUrl,
                    needsKey: editingCustomProvider.needsKey,
                  });
                  if (editingCustomProvider.needsKey) {
                    const cp = settings.customProviders?.find((x) => x.id === editingCustomProviderId);
                    const currentKey = cp ? getProviderKey(settings, cp.id) : "";
                    const nextKey = editingCustomProvider.apiKey.trim() || currentKey;
                    if (nextKey) {
                      setSettings({
                        providerKeys: { ...(settings.providerKeys ?? {}), [editingCustomProviderId]: nextKey },
                      });
                    } else {
                      const { [editingCustomProviderId]: _, ...rest } = settings.providerKeys ?? {};
                      setSettings({ providerKeys: rest });
                    }
                  } else {
                    const { [editingCustomProviderId]: _, ...rest } = settings.providerKeys ?? {};
                    setSettings({ providerKeys: rest });
                  }
                } else {
                  // Add new
                  const newId = `custom_${Date.now()}`;
                  addCustomProvider({
                    id: newId,
                    name_ar: newCustomProvider.name_ar,
                    baseUrl: newCustomProvider.baseUrl,
                    needsKey: newCustomProvider.needsKey,
                  });
                  if (newCustomProvider.needsKey && newCustomProvider.apiKey.trim()) {
                    setSettings({
                      providerKeys: { ...(settings.providerKeys ?? {}), [newId]: newCustomProvider.apiKey.trim() },
                    });
                  }
                }
                setEditingCustomProviderId(null);
                setEditingCustomProvider({
                  name_ar: "",
                  baseUrl: "",
                  needsKey: false,
                  apiKey: "",
                });
                setNewCustomProvider({
                  name_ar: "",
                  baseUrl: "",
                  needsKey: false,
                  apiKey: "",
                });
              }}
            >
              {editingCustomProviderId ? "حفظ التعديلات" : "إضافة مزود"}
            </Button>
            {editingCustomProviderId && (
              <Button
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={() => {
                  setEditingCustomProviderId(null);
                  setEditingCustomProvider({
                    name_ar: "",
                    baseUrl: "",
                    needsKey: false,
                    apiKey: "",
                  });
                }}
              >
                إلغاء
              </Button>
            )}
          </div>

          {/* قائمة الموفرات المخصصة الحالية */}
          {currentCustomProviders.length > 0 && (
            <div className="mt-4 space-y-2 max-h-40 overflow-auto custom-scroll">
              {currentCustomProviders.map((cp) => (
                <div
                  key={cp.id}
                  className="flex items-center justify-between p-3 border rounded bg-muted/50"
                >
                  <div className="flex items-center gap-3">
                    <span className="text-sm">{cp.name_ar}</span>
                    {cp.needsKey && (
                      <span className="text-xs text-primary">
                        ✓ يحتاج مفتاح
                      </span>
                    )}
                  </div>
                  <div className="flex gap-1">
                    <Button
                      size="icon"
                      variant="outline"
                      className="min-h-9 w-9 h-9 p-0"
                      onClick={() => {
                        setEditingCustomProviderId(cp.id);
                        setEditingCustomProvider({
                          name_ar: cp.name_ar,
                          baseUrl: cp.baseUrl,
                          needsKey: cp.needsKey,
                          apiKey: getProviderKey(useExtractorStore.getState().settings, cp.id),
                        });
                      }}
                      aria-label="تعديل المزود"
                    >
                      <Edit2 className="h-4 w-4" aria-hidden />
                    </Button>
                    <Button
                      size="icon"
                      variant="destructive"
                      className="min-h-9 w-9 h-9 p-0"
                      onClick={() => removeCustomProvider(cp.id)}
                      aria-label="حذف المزود"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* 15.10 بطاقة حالة المزودين (فحص إقليمي) */}
      <Card className="lg:col-span-2">
        <CardContent className="p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <h3 className="font-bold flex items-center gap-1">
              <Globe className="h-4 w-4 text-primary" /> حالة المزودين (فحص إقليمي)
            </h3>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => void onRecheck()}
              disabled={providersChecking}
            >
              {providersChecking ? (
                <Loader2 className="h-4 w-4 me-1 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4 me-1" />
              )}
              إعادة الفحص
            </Button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
            {sortedProviders.map((p) => {
              const st = providerStatuses[p.id];
              const g = statusGlyph(st);
              return (
                <div
                  key={p.id}
                  className="flex items-center gap-2 rounded-lg border p-2"
                  title={g.title ?? (st?.available ? "الفحص الأخير: متاح" : undefined)}
                >
                  <span aria-hidden className="shrink-0">{g.dot}</span>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold truncate">{p.name_ar}</p>
                    <p className="text-[11px] text-muted-foreground truncate" dir="ltr">
                      {st?.host || "—"}
                    </p>
                  </div>
                  <div className="text-end shrink-0">
                    <p className="text-[11px] whitespace-nowrap">{g.label}</p>
                    {st?.checkedAt && (
                      <p className="text-[10px] text-muted-foreground whitespace-nowrap">
                        {relTime(st.checkedAt)}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {/* 15.10.6 توصية Ollama — خط الدفاع الأخير المضمون */}
          <p className="text-xs text-tertiary border border-tertiary/30 rounded-lg p-2 bg-tertiary/10">
            لضمان عمل النظام بأي ظرف شبكي، يُنصح بتفعيل نموذج محلي احتياطي عبر Ollama.
            {ollamaStatus && !ollamaStatus.available && (
              <> يبدو Ollama غير مشغّل محلياً — ثبّته وشغّله ثم أعد الفحص.</>
            )}
          </p>
        </CardContent>
      </Card>

      {/* بطاقة التحسين */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <h3 className="font-bold flex items-center gap-1">
            <Sparkles className="h-4 w-4 text-primary" /> التحسين الآمن
          </h3>
          <div className="space-y-1.5">
            <Label>البروفايل</Label>
            <Select
              value={settings.profile}
              onValueChange={(v) => setSettings({ profile: v })}
            >
              <SelectTrigger className="min-h-11" aria-label="اختيار بروفايل التحسين">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {profiles.length > 0
                  ? profiles.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name_ar}
                      </SelectItem>
                    ))
                  : ["none", "darken_clarity", "manual_safe", "strong_shadow", "high_noise_safe", "low_res", "stamped", "official_document"].map((id) => (
                      <SelectItem key={id} value={id}>
                        {id}
                      </SelectItem>
                    ))}
              </SelectContent>
            </Select>
          </div>
          {profiles.find((p) => p.id === settings.profile) && (
            <div className="rounded-lg bg-muted/50 p-3 space-y-1">
              <p className="text-xs font-semibold">
                {profiles.find((p) => p.id === settings.profile)!.name_ar}
              </p>
              <p className="text-xs text-muted-foreground">
                {profiles.find((p) => p.id === settings.profile)!.desc_ar}
              </p>
              <div className="flex flex-wrap gap-1 pt-1">
                {profiles
                  .find((p) => p.id === settings.profile)!
                  .steps.map((s, i) => (
                    <Badge key={i} variant="secondary" className="text-[10px] font-mono" dir="ltr">
                      {s}
                    </Badge>
                  ))}
              </div>
            </div>
          )}
          <p className="text-xs text-tertiary border border-tertiary/30 rounded-lg p-2 bg-tertiary/10">
            ⚠️ بروفايل «وثيقة رسمية» يحمي الأختام: بلا sharpen — استخدمه للوثائق المختومة الرسمية.
          </p>
        </CardContent>
      </Card>

      {/* بطاقة المعالجة */}
      <Card>
        <CardContent className="p-4 space-y-4">
          <h3 className="font-bold flex items-center gap-1">
            <Cog className="h-4 w-4 text-primary" /> المعالجة
          </h3>
          <div className="space-y-1.5">
            <Label>دقة render صفحات PDF الممسوحة</Label>
            <RadioGroup
              value={String(settings.dpi)}
              onValueChange={(v) => setSettings({ dpi: Number(v) })}
              className="grid grid-cols-3 gap-2"
            >
              {[
                { v: "150", t: "⚡ سريعة 150", d: "أسرع ~2x — مسودات وملفات كبيرة" },
                { v: "200", t: "⚖️ متوازنة 200", d: "الافتراضية الموصى بها" },
                { v: "300", t: "🔍 عالية 300", d: "أدق للنص الصغير — أبطأ وأثقل" },
              ].map((o) => (
                <label
                  key={o.v}
                  className={`cursor-pointer rounded-lg border p-2 text-center text-xs transition-colors ${
                    String(settings.dpi) === o.v
                      ? "border-primary bg-primary/10 font-bold"
                      : "border-muted hover:border-primary/50"
                  }`}
                  title={o.d}
                >
                  <input
                    type="radio"
                    name="pdf-dpi"
                    value={o.v}
                    checked={String(settings.dpi) === o.v}
                    onChange={() => setSettings({ dpi: Number(o.v) })}
                    className="sr-only"
                  />
                  <span className="block font-semibold">{o.t}</span>
                  <span className="block text-[10px] text-muted-foreground mt-0.5">{o.d}</span>
                </label>
              ))}
            </RadioGroup>
            <p className="text-[11px] text-muted-foreground">
              الملف يُرفع بدقته الأصلية دائماً — الدقة المختارة تُستخدم لترميز صفحات المسح فقط.
              عند تجاوز الذاكرة تُرفض العملية برسالة عربية قبل المعالجة (اختر دقة أقل).
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="concurrency">المسارات المتوازية — 1 إلى 6</Label>
            <Input
              id="concurrency"
              type="number"
              min={1}
              max={6}
              value={settings.concurrency}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (!Number.isNaN(v)) setSettings({ concurrency: Math.min(6, Math.max(1, Math.round(v))) });
              }}
              className="min-h-11"
            />
            <p className="text-[11px] text-muted-foreground">
              سرعة المعالجة: عدد الصور المستخرجة في نفس الوقت. الافتراضي 3 —
              ارفعه إلى 4-6 لتسريع الدفعات الكبيرة (قد يستهلك حد معدل المزود أسرع).
            </p>
          </div>
          <Separator />
          <div className="flex items-center justify-between gap-2">
            <div>
              <Label htmlFor="consensus" className="text-sm">
                إجماع نموذجين
              </Label>
              <p className="text-[11px] text-muted-foreground">
                تصويت نموذجين لكل خلية — الخلاف يُعلَّم REVIEW
              </p>
            </div>
            <Switch
              id="consensus"
              checked={settings.consensusEnabled}
              onCheckedChange={(v) => setSettings({ consensusEnabled: v })}
            />
          </div>
          <Separator />
          {/* 15.10.5 مفتاح سلسلة التراجع التلقائي */}
          <div className="flex items-center justify-between gap-2">
            <div>
              <Label htmlFor="failover" className="text-sm">
                سلسلة تراجع تلقائي عند فشل المزود
              </Label>
              <p className="text-[11px] text-muted-foreground">
                عند حظر جغرافي/حد معدل ينتقل فوراً للمزود التالي (Ollama المحلي آخر حلقة) — مفتاح
                غير صحيح يوقف السلسلة وينبّهك فوراً
              </p>
            </div>
            <Switch
              id="failover"
              checked={settings.failoverEnabled}
              onCheckedChange={(v) => setSettings({ failoverEnabled: v })}
            />
          </div>
          <Separator />
          {/* تحويل الأرقام العربية/الشرقية إلى لاتينية بعد الاستخراج */}
          <div className="flex items-center justify-between gap-2">
            <div>
              <Label htmlFor="convertDigits" className="text-sm">
                تحويل الأرقام العربية إلى إنجليزية
              </Label>
              <p className="text-[11px] text-muted-foreground">
                يحوّل ٠-٩ و۰-۹ إلى 0-9 في الجداول والحقول بعد الاستخراج —
                مفيد لـ VIN والأرقام والتصدير، ولا يغيّر القيم النصية
              </p>
            </div>
            <Switch
              id="convertDigits"
              checked={settings.convertDigits}
              onCheckedChange={(v) => setSettings({ convertDigits: v })}
            />
          </div>
        </CardContent>
      </Card>

      {/* بطاقة KB والسجل التدقيقي */}
      <Card className="lg:col-span-2">
        <CardContent className="p-4 space-y-3">
          <h3 className="font-bold flex items-center gap-1">
            <Database className="h-4 w-4 text-primary" /> قاعدة المعرفة (KB) — النظام يتعلم من تصحيحاتك
          </h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="rounded-lg bg-muted/50 p-3 text-center">
              <p className="text-[11px] text-muted-foreground">إدخالات KB</p>
              <p className="text-lg font-bold tabular-nums">{kbEntries}</p>
            </div>
            <div className="rounded-lg bg-muted/50 p-3 text-center">
              <p className="text-[11px] text-muted-foreground">تصحيحات مكتسبة</p>
              <p className="text-lg font-bold tabular-nums">{kbCorrections}</p>
            </div>
            <div className="col-span-2 rounded-lg bg-muted/50 p-3">
              <p className="text-[11px] text-muted-foreground mb-1">أكثر الحقول تعلّماً</p>
              <div className="flex flex-wrap gap-1">
                {Object.entries(kbByField)
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 5)
                  .map(([f, c]) => (
                    <Badge key={f} variant="secondary" className="text-[10px]">
                      {f}: {c}
                    </Badge>
                  ))}
                {Object.keys(kbByField).length === 0 && (
                  <span className="text-xs text-muted-foreground">لا إدخالات بعد</span>
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Dialog open={auditOpen} onOpenChange={setAuditOpen}>
              <DialogTrigger asChild>
                <Button variant="outline" className="min-h-11" onClick={openAudit}>
                  {auditLoading ? (
                    <Loader2 className="h-4 w-4 me-1 animate-spin" />
                  ) : (
                    <ScrollText className="h-4 w-4 me-1" />
                  )}
                  عرض السجل التدقيقي
                </Button>
              </DialogTrigger>
              <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto custom-scroll" dir="rtl">
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-1 text-lg">
                    <Eye className="h-4 w-4 text-primary" /> آخر 50 حدثاً — من/متى/أي نموذج
                  </DialogTitle>
                  <DialogDescription>
                    يُكتب تلقائياً من extract/export/enhance/benchmark/learn.
                  </DialogDescription>
                </DialogHeader>
                {auditEntries.length === 0 ? (
                  <p className="text-sm text-muted-foreground text-center py-6">لا أحداث مسجلة بعد</p>
                ) : (
                  <div className="rounded-lg border max-h-[55vh] overflow-y-auto custom-scroll">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="border-b bg-muted/60">الوقت</TableHead>
                          <TableHead className="border-b bg-muted/60">الحدث</TableHead>
                          <TableHead className="border-b bg-muted/60">الهدف</TableHead>
                          <TableHead className="border-b bg-muted/60">النموذج</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {auditEntries.map((e, i) => (
                          <TableRow key={i}>
                            <TableCell className="text-xs border-b whitespace-nowrap" dir="ltr">
                              {e.ts}
                            </TableCell>
                            <TableCell className="text-xs border-b">{e.action}</TableCell>
                            <TableCell className="text-xs border-b max-w-48 truncate" title={e.target}>
                              {e.target}
                            </TableCell>
                            <TableCell className="text-xs border-b font-mono" dir="ltr">
                              {e.model ?? "—"}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </DialogContent>
            </Dialog>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
