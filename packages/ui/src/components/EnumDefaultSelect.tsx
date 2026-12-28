"use client";

import type { DatabaseDriver } from "@data-view/core";
import { quoteString } from "@data-view/core";
import { classifyDefault, type DefaultKind } from "../structure-sql";

const NONE = "";
const NULL = "__null__";
const EXPR = "__expr__";

interface Props {
  driver: DatabaseDriver | null;
  /** Enum labels to offer, in declaration order. */
  values: string[];
  /** Current default as an SQL expression ("" = no default). */
  expr: string;
  onChange: (expr: string) => void;
  /** The column's default before editing. Picking what it already meant
   * gives it back verbatim (`'ok'::app.mood`, `(N'ok')`…), so re-selecting
   * the same option doesn't show up as a change. */
  originalExpr?: string;
  nullable: boolean;
  disabled?: boolean;
  className?: string;
}

function selectionOf(k: DefaultKind, values: string[]): string {
  switch (k.kind) {
    case "none":
      return NONE;
    case "null":
      return NULL;
    case "literal": {
      const idx = values.indexOf(k.value);
      return idx >= 0 ? `v:${idx}` : EXPR;
    }
    default:
      return EXPR;
  }
}

/** Default-value picker for enum columns: no default, NULL or one of the
 * labels. A default that isn't one of them (an expression, a label that no
 * longer exists) stays listed so it isn't lost by just opening the editor. */
export function EnumDefaultSelect({
  driver,
  values,
  expr,
  onChange,
  originalExpr,
  nullable,
  disabled,
  className,
}: Props) {
  const current = selectionOf(classifyDefault(expr, driver), values);

  function pick(sel: string) {
    if (sel === EXPR) return;
    if (
      originalExpr !== undefined &&
      selectionOf(classifyDefault(originalExpr, driver), values) === sel
    ) {
      onChange(originalExpr);
      return;
    }
    if (sel === NONE) onChange("");
    else if (sel === NULL) onChange("NULL");
    else onChange(quoteString(values[Number(sel.slice(2))]!, driver));
  }

  return (
    <select
      className={className}
      value={current}
      disabled={disabled}
      onChange={(e) => pick(e.target.value)}
      title="Default tomado de los valores del enum"
    >
      <option value={NONE}>— sin default —</option>
      {(nullable || current === NULL) && <option value={NULL}>NULL</option>}
      {values.map((v, i) => (
        <option key={`${i}:${v}`} value={`v:${i}`}>
          {v}
        </option>
      ))}
      {current === EXPR && <option value={EXPR}>{expr.trim()}</option>}
    </select>
  );
}
