"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from "react";
import clsx from "clsx";
import type {
  CellValue,
  ColumnInfo,
  DatabaseDriver,
  QueryResult,
} from "@data-view/core";
import { CellViewerModal } from "./CellViewerModal";
import {
  cellToString,
  emptyMeansNull,
  parseEnumValues,
  rowPkKey,
} from "../grid-sql";
import {
  cellEditorFor,
  fromInputValue,
  fromTextareaValue,
  hasFraction,
  isMultiline,
  nativeInputType,
  toInputValue,
  toTextareaValue,
} from "../cell-editors";

// Re-exported for existing importers; the implementations live in grid-sql.
export { cellToString, parseEnumValues, rowPkKey };

export type SortState = {
  column: string;
  direction: "asc" | "desc";
} | null;

export interface RowEdit {
  /** column name → new value as a string. "" means NULL, except on NOT NULL
   * text columns where it's an empty string (see `emptyMeansNull`). */
  changes: Record<string, string>;
  /** Original PK values of the row, captured when the edit started so the
   * UPDATE can still be built after a sort/filter/refetch hides the row. */
  pk?: Record<string, CellValue>;
}

/** A row staged for INSERT. `values` only contains columns the user touched —
 * missing columns fall back to the column's DB default. */
export interface NewRow {
  tempId: string;
  values: Record<string, string>;
}

interface Props {
  result: QueryResult | null;
  /** Active driver — decides which column types get the boolean editor. */
  driver?: DatabaseDriver | null;
  /** Column metadata from describeTable, indexed by name. */
  columnsInfo: Map<string, ColumnInfo>;
  /** PK column names, in order. Empty if the table has no primary key. */
  pkColumns: string[];
  /** pkKey → RowEdit. Owned by the parent so it survives refetches. */
  edits: Map<string, RowEdit>;
  /** pkKey → error from last save attempt (sticks until the row saves OK). */
  rowErrors: Map<string, string>;
  sort: SortState;
  loading: boolean;
  onToggleSort: (column: string) => void;
  /** Commits a cell change to the dirty buffer (or removes it). */
  onChangeCell: (pkKey: string, colName: string, value: string | null) => void;

  /** Rows staged for INSERT. Rendered below the regular rows. */
  newRows?: NewRow[];
  /** tempId → error from last save attempt. */
  newRowErrors?: Map<string, string>;
  /** Update a single cell on a staged row. */
  onChangeNewRowCell?: (tempId: string, colName: string, value: string) => void;
  /** Remove a staged row from the buffer. */
  onRemoveNewRow?: (tempId: string) => void;
  /** Distribute a tab/newline-delimited paste across cells, creating new
   * staged rows if the paste has more rows than currently exist below the
   * starting row. */
  onPasteMatrix?: (
    startTempId: string,
    startCol: string,
    matrix: string[][],
  ) => void;
}

function isReadOnly(col: ColumnInfo | undefined): boolean {
  if (!col) return false;
  if (col.isPrimaryKey) return true;
  return false;
}

type CellElement = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

type EditingCell =
  | { kind: "edit"; pkKey: string; col: string }
  | { kind: "new"; tempId: string; col: string };

export function EditableDataGrid({
  result,
  driver = null,
  columnsInfo,
  pkColumns,
  edits,
  rowErrors,
  sort,
  loading,
  onToggleSort,
  onChangeCell,
  newRows,
  newRowErrors,
  onChangeNewRowCell,
  onRemoveNewRow,
  onPasteMatrix,
}: Props) {
  const [editing, setEditing] = useState<EditingCell | null>(null);
  const [draft, setDraft] = useState("");
  // Value when the edit started: a picker round-trip back to it restores this
  // exact string, so no spurious edit is recorded.
  const [initialDraft, setInitialDraft] = useState("");
  const inputRef = useRef<CellElement | null>(null);
  // Set when editing starts with a double-click: the date picker / option list
  // opens right away. Keyboard navigation (Ctrl+Arrows) leaves it closed.
  const openPickerRef = useRef(false);
  // Right-click on a cell opens the cell viewer (JSON pretty-print, blob
  // info, long-text expansion). Double-click stays reserved for editing.
  const [inspecting, setInspecting] = useState<{
    columnName: string;
    dataType?: string;
    value: CellValue;
  } | null>(null);

  // Focus & select the input when entering edit mode.
  useEffect(() => {
    if (!editing) return;
    const el = inputRef.current;
    el?.focus();
    if (el instanceof HTMLInputElement) el.select();
    if (el instanceof HTMLTextAreaElement) {
      // Long texts are edited rather than replaced: with everything selected,
      // the first keystroke would wipe them.
      if (el.value.length <= 80 && !isMultiline(el.value)) el.select();
      else el.setSelectionRange(el.value.length, el.value.length);
    }
    if (openPickerRef.current) {
      openPickerRef.current = false;
      const hasPicker =
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLInputElement &&
          (el.type === "date" ||
            el.type === "datetime-local" ||
            el.type === "time"));
      if (el && hasPicker) {
        try {
          // Needs the double-click's user activation; unsupported engines
          // (older WebKit) throw or lack the method — the editor still works.
          (el as HTMLInputElement).showPicker?.();
        } catch {
          /* picker not available */
        }
      }
    }
  }, [editing]);

  const colNameToIdx = useMemo(() => {
    const map = new Map<string, number>();
    if (!result) return map;
    result.columns.forEach((c, i) => map.set(c.name, i));
    return map;
  }, [result]);

  if (!result) {
    return (
      <div className="dv-empty">
        {loading ? "Cargando…" : "Sin resultados."}
      </div>
    );
  }

  if (result.columns.length === 0) {
    return <div className="dv-empty">Sin columnas.</div>;
  }

  function commitExisting(
    pkKey: string,
    col: string,
    original: string,
    value: string,
  ) {
    setEditing(null);
    if (value === original) {
      // No change — clear any prior edit for this cell.
      onChangeCell(pkKey, col, null);
    } else {
      onChangeCell(pkKey, col, value);
    }
  }

  function commitNew(tempId: string, col: string, value: string) {
    setEditing(null);
    onChangeNewRowCell?.(tempId, col, value);
  }

  function cancel() {
    setEditing(null);
  }

  function startEdit(
    pkKey: string,
    col: string,
    currentDisplay: string,
    openPicker = false,
  ) {
    openPickerRef.current = openPicker;
    setDraft(currentDisplay);
    setInitialDraft(currentDisplay);
    setEditing({ kind: "edit", pkKey, col });
  }

  function startEditNew(
    tempId: string,
    col: string,
    currentDisplay: string,
    openPicker = false,
  ) {
    openPickerRef.current = openPicker;
    setDraft(currentDisplay);
    setInitialDraft(currentDisplay);
    setEditing({ kind: "new", tempId, col });
  }

  type NavTarget =
    | { kind: "edit"; pkKey: string; col: string; display: string }
    | { kind: "new"; tempId: string; col: string; display: string };

  /** Find the next editable cell from (fromKind, fromIdx, colName) walking by
   * (dr, dc). Skips read-only cells (PKs on existing rows) and rows without a
   * PK. Returns null when the edge is reached. */
  function getNavTarget(
    fromKind: "existing" | "new",
    fromIdx: number,
    colName: string,
    dr: number,
    dc: number,
  ): NavTarget | null {
    if (!result) return null;
    const colIdx = result.columns.findIndex((c) => c.name === colName);
    if (colIdx === -1) return null;

    const existingCount = result.rows.length;
    const newCount = newRows?.length ?? 0;
    const totalRows = existingCount + newCount;

    let curGlobal =
      fromKind === "existing" ? fromIdx : existingCount + fromIdx;
    let curCol = colIdx;

    while (true) {
      curGlobal += dr;
      curCol += dc;
      if (curGlobal < 0 || curGlobal >= totalRows) return null;
      if (curCol < 0 || curCol >= result.columns.length) return null;

      const targetColName = result.columns[curCol]!.name;
      const colInfo = columnsInfo.get(targetColName);

      if (curGlobal < existingCount) {
        const targetRow = result.rows[curGlobal]!;
        const pkKey = rowPkKey(targetRow, colNameToIdx, pkColumns);
        if (!pkKey || isReadOnly(colInfo)) continue;
        const editedVal = edits.get(pkKey)?.changes?.[targetColName];
        const original = cellToString(
          targetRow[colNameToIdx.get(targetColName) ?? -1],
        );
        return {
          kind: "edit",
          pkKey,
          col: targetColName,
          display: editedVal ?? original,
        };
      } else {
        const nrIdx = curGlobal - existingCount;
        const nr = newRows![nrIdx]!;
        const cellVal = nr.values[targetColName];
        return {
          kind: "new",
          tempId: nr.tempId,
          col: targetColName,
          display: cellVal ?? "",
        };
      }
    }
  }

  /** Map a Ctrl+Arrow keydown to a (dr, dc) direction; null otherwise. */
  function ctrlArrowDir(
    e: KeyboardEvent<CellElement>,
  ): { dr: number; dc: number } | null {
    if (!e.ctrlKey && !e.metaKey) return null;
    switch (e.key) {
      case "ArrowRight":
        return { dr: 0, dc: 1 };
      case "ArrowLeft":
        return { dr: 0, dc: -1 };
      case "ArrowDown":
        return { dr: 1, dc: 0 };
      case "ArrowUp":
        return { dr: -1, dc: 0 };
      default:
        return null;
    }
  }

  function jumpToTarget(target: NavTarget | null) {
    if (target?.kind === "edit") {
      startEdit(target.pkKey, target.col, target.display);
    } else if (target?.kind === "new") {
      startEditNew(target.tempId, target.col, target.display);
    } else {
      setEditing(null);
    }
  }

  function onKeyDownExisting(
    e: KeyboardEvent<CellElement>,
    pkKey: string,
    col: string,
    original: string,
    rowIdx: number,
  ) {
    if (e.key === "Enter") {
      if (e.shiftKey && e.currentTarget instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      commitExisting(pkKey, col, original, draft);
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    } else if (e.key === "Tab") {
      // Commit on Tab so users can move to next cell quickly. We don't
      // jump focus to neighbour cells (skip for now) but at least the value
      // is preserved.
      commitExisting(pkKey, col, original, draft);
    } else {
      const dir = ctrlArrowDir(e);
      if (dir) {
        e.preventDefault();
        const target = getNavTarget("existing", rowIdx, col, dir.dr, dir.dc);
        // Commit the current cell into the edits buffer without leaving edit
        // mode — jumpToTarget will set the next editing cell (or clear it).
        if (draft === original) {
          onChangeCell(pkKey, col, null);
        } else {
          onChangeCell(pkKey, col, draft);
        }
        jumpToTarget(target);
      }
    }
  }

  function onKeyDownNew(
    e: KeyboardEvent<CellElement>,
    tempId: string,
    col: string,
    nrIdx: number,
  ) {
    if (e.key === "Enter") {
      if (e.shiftKey && e.currentTarget instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      commitNew(tempId, col, draft);
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    } else if (e.key === "Tab") {
      commitNew(tempId, col, draft);
    } else {
      const dir = ctrlArrowDir(e);
      if (dir) {
        e.preventDefault();
        const target = getNavTarget("new", nrIdx, col, dir.dr, dir.dc);
        onChangeNewRowCell?.(tempId, col, draft);
        jumpToTarget(target);
      }
    }
  }

  /** Parse a clipboard string into a row × col matrix. Returns null if the
   * paste is a single cell — caller should let the default paste happen. */
  function parsePasteMatrix(text: string): string[][] | null {
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    let lines = normalized.split("\n");
    // Strip a single trailing empty line (common when copying from Excel/Sheets).
    if (lines.length > 1 && lines[lines.length - 1] === "") {
      lines = lines.slice(0, -1);
    }
    const matrix = lines.map((l) => l.split("\t"));
    if (matrix.length <= 1 && (matrix[0]?.length ?? 0) <= 1) return null;
    return matrix;
  }

  function onPasteNewCell(
    e: ClipboardEvent<CellElement>,
    tempId: string,
    col: string,
  ) {
    if (!onPasteMatrix) return;
    const text = e.clipboardData.getData("text");
    const matrix = parsePasteMatrix(text);
    if (!matrix) return; // single cell — let default paste fill the input
    // Lines without tabs are a multi-line text for a textarea, unless they were
    // copied from a spreadsheet (which also puts an HTML table on the clipboard).
    if (
      e.currentTarget instanceof HTMLTextAreaElement &&
      !text.includes("\t") &&
      !/<table/i.test(e.clipboardData.getData("text/html"))
    ) {
      return;
    }
    e.preventDefault();
    setEditing(null);
    onPasteMatrix(tempId, col, matrix);
  }

  const showRowNumberCol = pkColumns.length > 0 || (newRows && newRows.length > 0);

  return (
    <>
    <table className="dv-table" role="grid">
      <thead>
        <tr>
          {showRowNumberCol && <th style={{ width: 40 }}>#</th>}
          {result.columns.map((c) => {
            const isSorted = sort?.column === c.name;
            const isPk = pkColumns.includes(c.name);
            return (
              <th
                key={c.name}
                className={clsx(
                  "is-sortable",
                  isSorted && "is-sorted",
                  isPk && "is-pk",
                )}
                onClick={() => onToggleSort(c.name)}
                title={`Ordenar por ${c.name}`}
              >
                {c.name}
                <span className="dv-sort-caret">
                  {isSorted ? (sort!.direction === "asc" ? "▲" : "▼") : "▴▾"}
                </span>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {result.rows.map((row, rowIdx) => {
          const pkKey = rowPkKey(row, colNameToIdx, pkColumns);
          const rowEdits = pkKey ? edits.get(pkKey)?.changes : undefined;
          const rowError = pkKey ? rowErrors.get(pkKey) : undefined;
          return (
            <tr key={pkKey ?? rowIdx}>
              {showRowNumberCol && (
                <td className="is-pk" style={{ textAlign: "right" }}>
                  {rowIdx + 1}
                </td>
              )}
              {result.columns.map((c) => {
                const colInfo = columnsInfo.get(c.name);
                const rawCell = row[colNameToIdx.get(c.name) ?? -1];
                const original = cellToString(rawCell);
                const editedVal = rowEdits?.[c.name];
                const display = editedVal ?? original;
                const dirty =
                  editedVal !== undefined && editedVal !== original;
                // NULL vs empty string: the original cell knows; an edited
                // "" is NULL unless the column is a NOT NULL text column.
                const showsNull =
                  editedVal !== undefined
                    ? editedVal === "" && emptyMeansNull(colInfo)
                    : rawCell === null || rawCell === undefined;
                const readonly = !pkKey || isReadOnly(colInfo);
                const isEditing =
                  editing?.kind === "edit" &&
                  editing.pkKey === pkKey &&
                  editing.col === c.name;

                return (
                  <td
                    key={c.name}
                    className={clsx(
                      !isEditing && !readonly && "is-editable",
                      isEditing && "is-editing",
                      dirty && "is-dirty",
                      rowError && "is-row-error",
                      colInfo?.isPrimaryKey && "is-pk",
                    )}
                    onDoubleClick={() => {
                      if (readonly || !pkKey) return;
                      startEdit(pkKey, c.name, display, true);
                    }}
                    onContextMenu={(e) => {
                      // Right-click → inspect the original (non-dirty) cell
                      // value in the CellViewerModal. We pass the raw cell so
                      // JSON detection and binary handling work correctly.
                      e.preventDefault();
                      setInspecting({
                        columnName: c.name,
                        dataType: colInfo?.dataType ?? c.dataType,
                        value: row[colNameToIdx.get(c.name) ?? -1] ?? null,
                      });
                    }}
                    title={
                      readonly
                        ? colInfo?.isPrimaryKey
                          ? "PK — no editable · clic derecho para inspeccionar"
                          : !pkKey
                          ? "Tabla sin PK — no editable · clic derecho para inspeccionar"
                          : "No editable · clic derecho para inspeccionar"
                        : `${c.name}${colInfo ? ` · ${colInfo.dataType}` : ""} · clic derecho para inspeccionar`
                    }
                  >
                    {isEditing && pkKey ? (
                      <CellEditor
                        driver={driver}
                        colName={c.name}
                        colInfo={colInfo}
                        draft={draft}
                        initial={initialDraft}
                        setDraft={setDraft}
                        onKeyDown={(e) =>
                          onKeyDownExisting(e, pkKey, c.name, original, rowIdx)
                        }
                        onCommit={() =>
                          commitExisting(pkKey, c.name, original, draft)
                        }
                        inputRef={inputRef}
                      />
                    ) : (
                      <span
                        style={{
                          display: "block",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          fontStyle: showsNull ? "italic" : "normal",
                          color:
                            showsNull && !dirty
                              ? "var(--dv-text-mute)"
                              : undefined,
                        }}
                      >
                        {showsNull ? "NULL" : display}
                      </span>
                    )}
                  </td>
                );
              })}
            </tr>
          );
        })}
        {newRows?.map((nr, nrIdx) => {
          const nrError = newRowErrors?.get(nr.tempId);
          return (
            <tr key={`new:${nr.tempId}`} className="is-new-row">
              {showRowNumberCol && (
                <td
                  className="is-pk is-new-row-marker"
                  style={{ textAlign: "right" }}
                  title="Fila nueva"
                >
                  <button
                    type="button"
                    className="dv-new-row-remove"
                    onClick={() => onRemoveNewRow?.(nr.tempId)}
                    aria-label="Eliminar fila nueva"
                    title="Eliminar fila"
                  >
                    ×
                  </button>
                </td>
              )}
              {result.columns.map((c) => {
                const colInfo = columnsInfo.get(c.name);
                const cellVal = nr.values[c.name];
                const touched = cellVal !== undefined;
                const display = cellVal ?? "";
                const isEditing =
                  editing?.kind === "new" &&
                  editing.tempId === nr.tempId &&
                  editing.col === c.name;
                const placeholderText = colInfo?.default
                  ? `(default: ${colInfo.default})`
                  : colInfo?.nullable
                  ? "NULL"
                  : "—";
                return (
                  <td
                    key={c.name}
                    className={clsx(
                      "is-new-cell",
                      !isEditing && "is-editable",
                      isEditing && "is-editing",
                      touched && "is-new-touched",
                      nrError && "is-row-error",
                      colInfo?.isPrimaryKey && "is-pk",
                    )}
                    onDoubleClick={() =>
                      startEditNew(nr.tempId, c.name, display, true)
                    }
                    title={`${c.name}${colInfo ? ` · ${colInfo.dataType}` : ""}${
                      colInfo?.nullable ? "" : " · NOT NULL"
                    }`}
                  >
                    {isEditing ? (
                      <CellEditor
                        driver={driver}
                        colName={c.name}
                        colInfo={colInfo}
                        draft={draft}
                        initial={initialDraft}
                        setDraft={setDraft}
                        onKeyDown={(e) =>
                          onKeyDownNew(e, nr.tempId, c.name, nrIdx)
                        }
                        onCommit={() => commitNew(nr.tempId, c.name, draft)}
                        inputRef={inputRef}
                        onPaste={(e) => onPasteNewCell(e, nr.tempId, c.name)}
                      />
                    ) : (
                      <span
                        style={{
                          display: "block",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          fontStyle: !touched ? "italic" : "normal",
                          color: !touched
                            ? "var(--dv-text-mute)"
                            : undefined,
                        }}
                      >
                        {!touched
                          ? placeholderText
                          : display === "" && emptyMeansNull(colInfo)
                          ? // An empty NOT NULL column with a default is
                            // inserted as DEFAULT (see editValueToSql).
                            colInfo && !colInfo.nullable && colInfo.default
                            ? placeholderText
                            : "NULL"
                          : display}
                      </span>
                    )}
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </table>
    {inspecting && (
      <CellViewerModal
        columnName={inspecting.columnName}
        dataType={inspecting.dataType}
        value={inspecting.value}
        onClose={() => setInspecting(null)}
      />
    )}
    </>
  );
}

interface CellEditorProps {
  driver: DatabaseDriver | null;
  colName: string;
  colInfo: ColumnInfo | undefined;
  draft: string;
  /** Value when the edit started. */
  initial: string;
  setDraft: (v: string) => void;
  onKeyDown: (e: KeyboardEvent<CellElement>) => void;
  onCommit: () => void;
  inputRef: MutableRefObject<CellElement | null>;
  onPaste?: (e: ClipboardEvent<CellElement>) => void;
}

/** NULL / placeholder entry shared by the select-based editors. */
function nullOption(colInfo: ColumnInfo | undefined, current: string) {
  if (colInfo?.nullable) return <option value="">(NULL)</option>;
  if (current === "") {
    return (
      <option value="" disabled>
        —
      </option>
    );
  }
  return null;
}

/** In-cell editor picked from the column type: option list for enums and
 * booleans, native pickers for date/time types, textarea for long text, text
 * input otherwise. */
function CellEditor({
  driver,
  colName,
  colInfo,
  draft,
  initial,
  setDraft,
  onKeyDown,
  onCommit,
  inputRef,
  onPaste,
}: CellEditorProps) {
  const spec = cellEditorFor(driver, colInfo);
  const assignRef = (el: CellElement | null) => {
    inputRef.current = el;
  };

  if (spec.kind === "enum") {
    // A value outside the label list (renamed label, stale data) stays
    // selectable so opening the editor doesn't silently change it.
    const options =
      draft === "" || spec.values.includes(draft)
        ? spec.values
        : [draft, ...spec.values];
    return (
      <select
        ref={assignRef}
        className="dv-cell-select"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={onCommit}
        aria-label={`Editar ${colName}`}
      >
        {nullOption(colInfo, draft)}
        {options.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    );
  }

  if (spec.kind === "boolean") {
    // MySQL tinyint(1) / SQL Server bit come back as 1/0 — map them onto the
    // true/false options so the select shows the current value. An untouched
    // draft keeps its original text, so no spurious edit is recorded.
    const lower = draft.trim().toLowerCase();
    const selectValue =
      lower === "1" ? "true" : lower === "0" ? "false" : lower;
    return (
      <select
        ref={assignRef}
        className="dv-cell-select"
        value={selectValue}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={onCommit}
        aria-label={`Editar ${colName}`}
      >
        {nullOption(colInfo, selectValue)}
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }

  const inputType = nativeInputType(spec);
  const inputValue = inputType ? toInputValue(spec, draft) : null;
  if (inputType && inputValue !== null) {
    // Uncontrolled on purpose: a controlled date input would snap back to the
    // last valid value as soon as the user clears one of its segments.
    const toDraft = (value: string) =>
      toInputValue(spec, initial) === value
        ? initial
        : fromInputValue(spec, value, draft, driver);
    return (
      <input
        ref={assignRef}
        type={inputType}
        className={clsx("dv-cell-input", "is-picker", `is-${spec.kind}`)}
        defaultValue={inputValue}
        step={inputType === "number" ? 1 : hasFraction(draft) ? 0.001 : 1}
        onChange={(e) => {
          const el = e.currentTarget;
          // Half-typed value (a segment cleared): the input reports "" with
          // badInput. Keep the last valid value instead of committing NULL.
          if (el.value === "" && el.validity.badInput) return;
          setDraft(toDraft(el.value));
        }}
        onKeyDown={onKeyDown}
        onPaste={(e) => {
          onPaste?.(e);
          if (e.defaultPrevented) return;
          // Native date/time inputs ignore pasted text; accept anything the
          // picker can represent (e.g. a value copied from another cell).
          const pasted = toInputValue(
            spec,
            e.clipboardData.getData("text").trim(),
          );
          if (pasted) {
            e.preventDefault();
            e.currentTarget.value = pasted;
            setDraft(toDraft(pasted));
          }
        }}
        onBlur={onCommit}
        aria-label={`Editar ${colName}`}
        title={
          colInfo?.nullable
            ? "Vaciá el campo para dejarlo en NULL"
            : undefined
        }
      />
    );
  }

  // Any value with line breaks needs the textarea, whatever its type: an
  // <input> drops them.
  if (spec.kind === "longtext" || isMultiline(initial)) {
    const shown = toTextareaValue(initial);
    const lines = shown
      .split("\n")
      .reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 50)), 0);
    return (
      <div className="dv-cell-longtext">
        <textarea
          ref={assignRef}
          className="dv-cell-input"
          rows={Math.min(12, Math.max(3, lines))}
          value={toTextareaValue(draft)}
          onChange={(e) => setDraft(fromTextareaValue(e.target.value, initial))}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={onCommit}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          aria-label={`Editar ${colName}`}
        />
        <small>Enter confirma · Shift+Enter nueva línea · Esc cancela</small>
      </div>
    );
  }

  return (
    <input
      ref={assignRef}
      className="dv-cell-input"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      onBlur={onCommit}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      aria-label={`Editar ${colName}`}
    />
  );
}
