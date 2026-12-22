"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import {
  RefreshCw,
  Loader2,
  Download,
  ExternalLink,
  CheckCircle2,
} from "lucide-react";
import { applyUpdate, checkUpdate, type UpdateCheckResponse } from "@/lib/extractor/api";

type TauriInternals = {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
};

function isTauri(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

function openExternal(url?: string) {
  if (!url || typeof window === "undefined") return;
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * زر «تحديث النظام» في الترويسة:
 * 1) يستعلم /api/update/check عن أحدث إصدار منشور ويقارنه بالحالي.
 * 2) إن وُجد أحدث: نافذة تعرض الحالي والأحدث وملاحظات الإصدار.
 * 3) «تحديث الآن» (سطح المكتب): ينزّل المثبّت عبر /api/update/apply ثم
 *    يستدعي أمر Rust «install_update» لتشغيله وإغلاق التطبيق.
 *    على الويب: يفتح رابط التنزيل من صفحة الإصدارات.
 */
export function UpdateButton() {
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [info, setInfo] = useState<UpdateCheckResponse | null>(null);
  const [open, setOpen] = useState(false);

  const check = async () => {
    if (checking || applying) return;
    setChecking(true);
    try {
      const res = await checkUpdate();
      if (!res.ok) {
        toast.error(res.error_ar || "تعذر التحقق من وجود تحديث");
        return;
      }
      if (!res.update_available) {
        toast.success(`لديك أحدث إصدار (v${res.current})`);
        return;
      }
      setInfo(res);
      setOpen(true);
    } finally {
      setChecking(false);
    }
  };

  const install = async () => {
    if (applying) return;
    setApplying(true);
    try {
      const res = await applyUpdate();
      if (!res.ok) {
        if (res.error_type === "desktop_only" || res.error_type === "unsupported_platform") {
          toast.info(res.error_ar || "نزّل أحدث نسخة من صفحة الإصدارات");
          openExternal(res.download_url || res.release_url);
          setOpen(false);
        } else {
          toast.error(res.error_ar || "فشل تحديث النظام");
        }
        return;
      }
      if (isTauri() && res.installer_path) {
        const internals = (
          window as unknown as { __TAURI_INTERNALS__?: TauriInternals }
        ).__TAURI_INTERNALS__;
        if (internals?.invoke) {
          toast.success("تم تنزيل التحديث — سيُثبَّت الآن ويُغلق التطبيق، ثم أعد فتحه");
          await internals.invoke("install_update", { installerPath: res.installer_path });
          setOpen(false);
          return;
        }
      }
      // متصفح (أو وضع اختبار تجريبي): الملف نُزّل بالفعل
      toast.success(
        res.dry_run
          ? `تجريبي: تم تنزيل التحديث إلى ${res.installer_path ?? ""}`
          : `تم تنزيل التحديث: ${res.installer_path ?? ""} — شغّل الملف لتثبيت الإصدار ${res.latest ?? ""}`
      );
      setOpen(false);
    } finally {
      setApplying(false);
    }
  };

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="min-h-11 gap-1.5"
        onClick={check}
        disabled={checking || applying}
        aria-label="تحديث النظام"
        title="التحقق من وجود إصدار أحدث وتحديث النظام"
        data-testid="update-system-button"
      >
        {checking ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <RefreshCw className="h-4 w-4" />
        )}
        <span className="hidden sm:inline">
          {checking ? "جارٍ الفحص…" : "تحديث النظام"}
        </span>
      </Button>

      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!applying) setOpen(v);
        }}
      >
        <DialogContent dir="rtl" className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Download className="h-5 w-5 text-primary" />
              يتوفر إصدار جديد
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 pt-1 text-sm">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant="secondary">الحالي: v{info?.current}</Badge>
                  <span aria-hidden>←</span>
                  <Badge className="bg-primary/15 text-primary border border-primary/40">
                    الأحدث: v{info?.latest}
                  </Badge>
                </div>
                {info?.desktop ? (
                  <p>
                    سيُنزَّل ملف التحديث من GitHub Releases ثم يُثبَّت تلقائياً على
                    نسخة سطح المكتب.
                  </p>
                ) : (
                  <p>
                    التحديث التلقائي متاح لنسخة سطح المكتب. على الويب نزّل أحدث نسخة
                    من صفحة الإصدارات.
                  </p>
                )}
                {info?.notes ? (
                  <p className="max-h-32 overflow-y-auto rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground whitespace-pre-line custom-scroll">
                    {info.notes}
                  </p>
                ) : null}
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => openExternal(info?.release_url)}
            >
              <ExternalLink className="h-4 w-4 me-1" /> صفحة الإصدارات
            </Button>
            {info?.desktop ? (
              <Button
                className="min-h-11 bg-primary hover:bg-primary/90 text-white"
                onClick={install}
                disabled={applying}
                data-testid="update-now-button"
              >
                {applying ? (
                  <Loader2 className="h-4 w-4 me-1 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 me-1" />
                )}
                {applying ? "جارٍ تنزيل التحديث…" : "تحديث الآن"}
              </Button>
            ) : (
              <Button
                className="min-h-11 bg-primary hover:bg-primary/90 text-white"
                onClick={() => {
                  openExternal(info?.download_url || info?.release_url);
                  setOpen(false);
                }}
                data-testid="update-download-button"
              >
                <Download className="h-4 w-4 me-1" /> تنزيل أحدث نسخة
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
