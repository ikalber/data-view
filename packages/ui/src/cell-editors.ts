/**
 * Picks the in-cell editor for a column (enum/boolean select, native
 * date/time pickers…) and converts between the grid's string values and what
 * the native `<input>` types accept. Kept free of React so it can be
 * unit-tested.
 *
 * Invariant: a value the picker can't represent exactly (MySQL zero dates,
 * `infinity`, TIME over 24h, BC dates…) makes `toInputValue` return null and
 * the grid falls back to the plain text editor, so nothing is ever silently
 * rewritten.
 */
import type { ColumnInfo, DatabaseDriver } from "@data-view/core";
import { isBooleanType, parseEnumValues } from "./grid-sql";

type Driver = DatabaseDriver | null | undefined;

export type CellEditorSpec =
  | { kind: "enum"; values: string[] }
  | { kind: "boolean" }
  | { kind: "date" }
  | { kind: "datetime"; withTz: boolean }
  | { kind: "time"; withTz: boolean }
  | { kind: "year" }
  | { kind: "longtext" }
  | { kind: "text" };

/** Enum labels: Postgres ones come from describeTable, MySQL ones are
 * parsed out of `enum('a','b')`. */
export function enumValuesOf(col: ColumnInfo | undefined): string[] | null {
  if (!col) return null;
  if (col.enumValues && col.enumValues.length > 0) return col.enumValues;
  return parseEnumValues(col.dataType);
}

// Prefix matches: MySQL appends attributes (`timestamp on update …`), Postgres
// spells out precision and zone (`timestamp(3) with time zone`). Alternation
// order matters — `datetime2` must be tried before `datetime`.
const DATETIME_TYPE_RE =
  /^(timestamptz|timestamp|smalldatetime|datetime2|datetimeoffset|datetime)\b/;
const TIME_TYPE_RE = /^(timetz|time)\b/;
const WITH_TZ_RE = /^(timestamptz|timetz|datetimeoffset)\b|\bwith time zone\b/;

export function cellEditorFor(
  driver: Driver,
  col: ColumnInfo | undefined,
): CellEditorSpec {
  if (!col) return { kind: "text" };
  const values = enumValuesOf(col);
  if (values) return { kind: "enum", values };
  if (isBooleanType(driver, col.dataType)) return { kind: "boolean" };

  const dt = col.dataType.trim().toLowerCase();
  // Arrays (`date[]`) are edited as their text literal.
  if (dt.endsWith("]")) return { kind: "text" };
  if (/^date\b/.test(dt)) return { kind: "date" };
  if (DATETIME_TYPE_RE.test(dt)) {
    return { kind: "datetime", withTz: WITH_TZ_RE.test(dt) };
  }
  if (TIME_TYPE_RE.test(dt)) {
    return { kind: "time", withTz: WITH_TZ_RE.test(dt) };
  }
  if (driver !== "postgres" && driver !== "mssql" && /^year\b/.test(dt)) {
    return { kind: "year" };
  }
  return { kind: isLongTextType(dt) ? "longtext" : "text" };
}

/** Types meant for free-form text, edited in a textarea. Short VARCHARs keep
 * the single-line input; 255 is the usual "just a string" length. */
function isLongTextType(dt: string): boolean {
  if (/^(tinytext|text|mediumtext|longtext|ntext|citext|jsonb?|xml)\b/.test(dt)) {
    return true;
  }
  const m = /^(?:n?varchar|character varying)\b(?:\s*\(\s*(\d+|max)\s*\))?/.exec(dt);
  if (!m) return false;
  return m[1] === undefined || m[1] === "max" || Number(m[1]) > 255;
}

export function isMultiline(value: string): boolean {
  return /[\r\n]/.test(value);
}

/** What a textarea shows for a value: browsers turn CRLF and CR into LF. */
export function toTextareaValue(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

/** The textarea's text → the string stored in the edit buffer. Undoing every
 * change gives back `initial` untouched, and CRLF texts stay CRLF. */
export function fromTextareaValue(text: string, initial: string): string {
  if (text === toTextareaValue(initial)) return initial;
  return initial.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
}

/** `2024-01-15`, `2024-01-15 10:30`, `2024-01-15T10:30:00.123456-03:00`… */
const DATETIME_VALUE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:([T ])(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(\s*)(.*)$/;
/** `10:30`, `10:30:00.1234567`, `10:30:00+02`… */
const TIME_VALUE_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(\s*)(.*)$/;
/** Zone suffixes the servers print: `Z`, `-03`, `+05:30`, `+0530`. */
const TZ_SUFFIX_RE = /^(Z|[+-]\d{2}(:?\d{2})?)$/i;

interface TemporalParts {
  date: string | null;
  /** `HH:MM:SS`, seconds defaulted to 00. */
  time: string | null;
  /** Fraction digits without the dot ("" when absent). */
  frac: string;
  /** Separator between date and time as printed ("T" or " "). */
  sep: string;
  /** Whitespace before the zone suffix, kept so the literal round-trips. */
  gap: string;
  suffix: string;
}

function validDate(y: string, m: string, d: string): boolean {
  const yy = Number(y);
  const mm = Number(m);
  const dd = Number(d);
  return yy >= 1 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
}

function validTime(h: string, m: string, s: string | undefined): boolean {
  return Number(h) <= 23 && Number(m) <= 59 && (s === undefined || Number(s) <= 59);
}

function parseTemporal(
  kind: "date" | "datetime" | "time",
  value: string,
): TemporalParts | null {
  const v = value.trim();
  if (kind === "time") {
    const m = TIME_VALUE_RE.exec(v);
    if (!m) return null;
    const [, h, mi, s, frac, gap, suffix] = m;
    if (!validTime(h!, mi!, s)) return null;
    return {
      date: null,
      time: `${h}:${mi}:${s ?? "00"}`,
      frac: frac ?? "",
      sep: "",
      gap: gap ?? "",
      suffix: suffix ?? "",
    };
  }
  const m = DATETIME_VALUE_RE.exec(v);
  if (!m) return null;
  const [, y, mo, d, sep, h, mi, s, frac, gap, suffix] = m;
  if (!validDate(y!, mo!, d!)) return null;
  if (h !== undefined && !validTime(h, mi!, s)) return null;
  return {
    date: `${y}-${mo}-${d}`,
    time: h !== undefined ? `${h}:${mi}:${s ?? "00"}` : null,
    frac: frac ?? "",
    sep: sep ?? "",
    gap: gap ?? "",
    suffix: suffix ?? "",
  };
}

/** Native inputs go down to milliseconds; extra digits are truncated. */
function inputFraction(frac: string): string {
  return frac ? `.${frac.slice(0, 3).padEnd(3, "0")}` : "";
}

function suffixAllowed(spec: CellEditorSpec, suffix: string): boolean {
  if (suffix === "") return true;
  const withTz =
    (spec.kind === "datetime" || spec.kind === "time") && spec.withTz;
  return withTz && TZ_SUFFIX_RE.test(suffix);
}

/**
 * The grid's string value → the `value` of the native input, or null when the
 * picker can't show it (the caller then falls back to a text input).
 */
export function toInputValue(spec: CellEditorSpec, value: string): string | null {
  if (value.trim() === "") return "";
  switch (spec.kind) {
    case "date": {
      const p = parseTemporal("date", value);
      if (!p || p.time !== null || p.suffix !== "") return null;
      return p.date;
    }
    case "datetime": {
      const p = parseTemporal("datetime", value);
      if (!p || !suffixAllowed(spec, p.suffix)) return null;
      return `${p.date}T${p.time ?? "00:00:00"}${inputFraction(p.frac)}`;
    }
    case "time": {
      const p = parseTemporal("time", value);
      if (!p || !suffixAllowed(spec, p.suffix)) return null;
      return `${p.time}${inputFraction(p.frac)}`;
    }
    case "year":
      return /^\d{4}$/.test(value.trim()) ? value.trim() : null;
    default:
      return null;
  }
}

/** Whether the value carries sub-second digits (the input then needs a
 * millisecond step to show and keep them). */
export function hasFraction(value: string): boolean {
  return /\d{2}:\d{2}:\d{2}\.\d/.test(value);
}

/**
 * The native input's new `value` → the string stored in the edit buffer.
 * `previous` is the value being replaced: its zone suffix (timestamptz,
 * datetimeoffset, timetz) and date/time separator are carried over, since the
 * native pickers have no notion of a zone.
 */
export function fromInputValue(
  spec: CellEditorSpec,
  inputValue: string,
  previous: string,
  driver: Driver,
): string {
  if (inputValue === "") return "";
  switch (spec.kind) {
    case "datetime": {
      const next = parseTemporal("datetime", inputValue);
      if (!next || next.time === null) return inputValue;
      const prev = parseTemporal("datetime", previous);
      // SQL Server reads `YYYY-MM-DD hh:mm:ss` per SET DATEFORMAT for
      // datetime/smalldatetime; the ISO `T` form is unambiguous everywhere.
      const sep = driver === "mssql" ? "T" : prev?.sep || " ";
      const zone =
        spec.withTz && prev && prev.suffix ? `${prev.gap}${prev.suffix}` : "";
      const frac = next.frac ? `.${next.frac}` : "";
      return `${next.date}${sep}${next.time}${frac}${zone}`;
    }
    case "time": {
      const next = parseTemporal("time", inputValue);
      if (!next) return inputValue;
      const prev = parseTemporal("time", previous);
      const zone =
        spec.withTz && prev && prev.suffix ? `${prev.gap}${prev.suffix}` : "";
      const frac = next.frac ? `.${next.frac}` : "";
      return `${next.time}${frac}${zone}`;
    }
    default:
      return inputValue;
  }
}

/** HTML input `type` for the picker-based editors. */
export function nativeInputType(
  spec: CellEditorSpec,
): "date" | "datetime-local" | "time" | "number" | null {
  switch (spec.kind) {
    case "date":
      return "date";
    case "datetime":
      return "datetime-local";
    case "time":
      return "time";
    case "year":
      return "number";
    default:
      return null;
  }
}
