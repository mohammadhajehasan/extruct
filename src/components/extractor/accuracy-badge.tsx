"use client";

/**
 * accuracy-badge.tsx — شارة نسبة الدقة التقديرية (أخضر/كهرماني/أحمر).
 * تُعرض في بطاقات الجداول والمحتوى والميكانيك، وتحديثها مباشرة عند
 * تصحيح المستخدم للخلايا (لأنها تُحسب من الحالة الحالية).
 */

import { Badge } from "@/components/extractor/ui-bundle";
import { Gauge } from "lucide-react";
import { ACCURACY_TITLE, formatAccuracy } from "@/lib/extractor/accuracy";

export function AccuracyBadge({
  value,
  className = "",
  compact = false,
}: {
  value: number;
  className?: string;
  compact?: boolean;
}) {
  const tone =
    value >= 98
      ? "bg-emerald-500/15 text-emerald-600 border-emerald-500/40 dark:text-emerald-400"
      : value >= 90
        ? "bg-amber-500/15 text-amber-600 border-amber-500/40 dark:text-amber-400"
        : "bg-destructive/15 text-destructive border-destructive/40";
  return (
    <Badge
      className={`text-xs border ${tone} ${className}`}
      title={ACCURACY_TITLE}
      aria-label={`دقة الاستخراج التقديرية ${formatAccuracy(value)}`}
    >
      <Gauge className="h-3 w-3 me-1" />
      {compact ? "" : "دقة "}
      {formatAccuracy(value)}
    </Badge>
  );
}
