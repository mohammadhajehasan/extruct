"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { parseCsvSimple } from "@/lib/extractor/store";
import { cellDisplayValue, getCellMark } from "@/lib/extractor/cell-marks";

interface CsvGridProps {
  csv: string;
  maxHeight?: string;
  onCellClick?: (rowIdx: number, colIdx: number, value: string) => void;
  /** تفعيل التحرير المباشر بالنقر على الخلية */
  editable?: boolean;
  /** يُستدعى بعد حفظ التعديل — rowIdx يشمل صف الترويسة (0 = الترويسة) */
  onCellChange?: (rowIdx: number, colIdx: number, value: string) => void;
}

/**
 * شبكة عرض/تحرير من نص CSV.
 * الخلايا المعلَّمة (UNCLEAR / UNCERTAIN:value) تظهر بالأحمر حتى يصحّحها المستخدم.
 */
export function CsvGrid({
  csv,
  maxHeight,
  onCellClick,
  editable = false,
  onCellChange,
}: CsvGridProps) {
  const grid = useMemo(() => parseCsvSimple(csv), [csv]);
  const [editing, setEditing] = useState<{ r: number; c: number } | null>(null);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  // مراجع متزامنة: تمنع أي حفظ مزدوج (Enter ثم blur) أو حفظ بعد Esc.
  const editingRef = useRef<{ r: number; c: number } | null>(null);
  const draftRef = useRef("");

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  if (grid.length === 0) {
    return <p className="text-sm text-muted-foreground p-4 text-center">لا توجد بيانات</p>;
  }

  const cellInputMode = editable && typeof onCellChange === "function";
  const [header, ...body] = grid;

  const beginEdit = (r: number, c: number, value: string) => {
    if (!cellInputMode) {
      onCellClick?.(r, c, value);
      return;
    }
    const display = cellDisplayValue(value);
    editingRef.current = { r, c };
    draftRef.current = display;
    setDraft(display);
    setEditing({ r, c });
  };

  const finishEdit = (save: boolean, confirmMark = false) => {
    const current = editingRef.current;
    if (!current) return;
    editingRef.current = null;
    const next = draftRef.current.trim();
    const original = grid[current.r]?.[current.c] ?? "";
    // القيمة غير المؤكدة (UNCERTAIN): الضغط على Enter اعتماد صريح يزيل العلامة
    // حتى لو لم تتغيّر القيمة. الغامضة (UNCLEAR) لا تُعتمد إلا بقيمة مكتوبة،
    // ومجرد مغادرة الخلية (blur) لا يعتمد أي قيمة.
    const hadMark = getCellMark(original) === "uncertain";
    setEditing(null);
    if (save && (next !== cellDisplayValue(original) || (confirmMark && hadMark))) {
      onCellChange?.(current.r, current.c, next);
    }
  };

  const markClass = (mark: ReturnType<typeof getCellMark>) =>
    mark === "none"
      ? ""
      : "bg-destructive/15 text-destructive font-semibold ring-1 ring-inset ring-destructive/40";

  const markTitle = (mark: ReturnType<typeof getCellMark>) =>
    mark === "unclear"
      ? "خلية غير مقروءة — انقر للتصحيح"
      : mark === "uncertain"
        ? "قيمة غير مؤكدة من النموذج — راجعها وانقر للتصحيح"
        : undefined;

  const renderCell = (value: string, r: number, c: number) => {
    const mark = getCellMark(value);
    const isEditing = editing?.r === r && editing?.c === c;
    const display = cellDisplayValue(value);

    if (isEditing) {
      return (
        <input
          ref={inputRef}
          value={draft}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            draftRef.current = e.target.value;
            setDraft(e.target.value);
          }}
          onBlur={() => finishEdit(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              finishEdit(true, true);
            } else if (e.key === "Escape") {
              e.preventDefault();
              editingRef.current = null;
              setEditing(null);
            }
          }}
          className="w-full min-w-20 rounded border border-primary bg-background px-1 py-0.5 text-xs text-foreground outline-none"
          aria-label="تعديل قيمة الخلية"
        />
      );
    }

    return (
      <span
        className={mark !== "none" ? "underline decoration-dotted underline-offset-2" : ""}
      >
        {display || "\u00A0"}
      </span>
    );
  };

  return (
    <div
      className={`overflow-auto custom-scroll ${maxHeight ?? "max-h-96"}`}
      dir="rtl"
    >
      <Table>
        <TableHeader className="sticky top-0 bg-card z-10">
          <TableRow>
            {header.map((h, i) => {
              const mark = getCellMark(h);
              return (
                <TableHead
                  key={i}
                  title={markTitle(mark)}
                  onClick={cellInputMode ? () => beginEdit(0, i, h) : undefined}
                  className={`whitespace-nowrap border-b bg-muted/60 font-bold ${
                    markClass(mark)
                  } ${cellInputMode ? "cursor-pointer hover:bg-accent/60" : ""}`}
                >
                  {editing?.r === 0 && editing?.c === i
                    ? renderCell(h, 0, i)
                    : cellDisplayValue(h) || "\u00A0"}
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {body.map((row, ri) => (
            <TableRow key={ri}>
              {row.map((cell, ci) => {
                const mark = getCellMark(cell);
                const editableCell = cellInputMode;
                return (
                  <TableCell
                    key={ci}
                    title={markTitle(mark)}
                    onClick={
                      editableCell ? () => beginEdit(ri + 1, ci, cell) : undefined
                    }
                    className={`whitespace-nowrap text-xs border-b ${markClass(mark)} ${
                      editableCell ? "cursor-pointer hover:bg-accent/60" : ""
                    }`}
                  >
                    {renderCell(cell, ri + 1, ci)}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
