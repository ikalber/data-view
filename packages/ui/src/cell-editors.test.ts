import { describe, expect, it } from "vitest";
import type { ColumnInfo } from "@data-view/core";
import {
  cellEditorFor,
  fromTextareaValue,
  toTextareaValue,
  fromInputValue,
  hasFraction,
  toInputValue,
  type CellEditorSpec,
} from "./cell-editors";

function col(dataType: string, extra: Partial<ColumnInfo> = {}): ColumnInfo {
  return {
    name: "c",
    dataType,
    nullable: true,
    isPrimaryKey: false,
    isUnique: false,
    ...extra,
  };
}

const DATE: CellEditorSpec = { kind: "date" };
const DT: CellEditorSpec = { kind: "datetime", withTz: false };
const DT_TZ: CellEditorSpec = { kind: "datetime", withTz: true };
const TIME: CellEditorSpec = { kind: "time", withTz: false };
const TIME_TZ: CellEditorSpec = { kind: "time", withTz: true };

describe("cellEditorFor", () => {
  it("detects date/time types across dialects", () => {
    expect(cellEditorFor("postgres", col("date"))).toEqual(DATE);
    expect(cellEditorFor("mysql", col("date"))).toEqual(DATE);
    expect(cellEditorFor("postgres", col("timestamp without time zone"))).toEqual(DT);
    expect(cellEditorFor("postgres", col("timestamp(3) with time zone"))).toEqual(DT_TZ);
    expect(cellEditorFor("mysql", col("datetime(6)"))).toEqual(DT);
    expect(
      cellEditorFor("mysql", col("timestamp on update CURRENT_TIMESTAMP")),
    ).toEqual(DT);
    expect(cellEditorFor("mssql", col("datetime2(7)"))).toEqual(DT);
    expect(cellEditorFor("mssql", col("smalldatetime"))).toEqual(DT);
    expect(cellEditorFor("mssql", col("datetimeoffset(7)"))).toEqual(DT_TZ);
    expect(cellEditorFor("postgres", col("time without time zone"))).toEqual(TIME);
    expect(cellEditorFor("postgres", col("time with time zone"))).toEqual(TIME_TZ);
    expect(cellEditorFor("mssql", col("time(7)"))).toEqual(TIME);
    expect(cellEditorFor("mysql", col("year"))).toEqual({ kind: "year" });
  });

  it("leaves arrays, intervals and text alone", () => {
    expect(cellEditorFor("postgres", col("date[]")).kind).toBe("text");
    expect(cellEditorFor("postgres", col("timestamp without time zone[]")).kind).toBe("text");
    expect(cellEditorFor("postgres", col("interval")).kind).toBe("text");
    expect(cellEditorFor("postgres", col("character varying(20)")).kind).toBe("text");
    expect(cellEditorFor("postgres", col("timestamp_kind", { enumValues: ["a"] })).kind).toBe("enum");
  });

  it("uses Postgres enum labels and MySQL enum(...) types", () => {
    expect(cellEditorFor("postgres", col("mood", { enumValues: ["sad", "ok"] }))).toEqual({
      kind: "enum",
      values: ["sad", "ok"],
    });
    expect(cellEditorFor("mysql", col("enum('a','b')"))).toEqual({
      kind: "enum",
      values: ["a", "b"],
    });
  });

  it("keeps the boolean editor", () => {
    expect(cellEditorFor("postgres", col("boolean")).kind).toBe("boolean");
    expect(cellEditorFor("mysql", col("tinyint(1)")).kind).toBe("boolean");
  });
});

describe("toInputValue", () => {
  it("maps server text to native input values", () => {
    expect(toInputValue(DATE, "2024-01-15")).toBe("2024-01-15");
    expect(toInputValue(DT, "2024-01-15 10:30:00")).toBe("2024-01-15T10:30:00");
    expect(toInputValue(DT, "2024-01-15T10:30:00.1234567")).toBe("2024-01-15T10:30:00.123");
    expect(toInputValue(DT, "2024-01-15")).toBe("2024-01-15T00:00:00");
    expect(toInputValue(DT_TZ, "2024-01-15 10:30:00-03")).toBe("2024-01-15T10:30:00");
    expect(toInputValue(DT_TZ, "2024-01-15T13:30:00.000Z")).toBe("2024-01-15T13:30:00.000");
    expect(toInputValue(TIME, "10:30")).toBe("10:30:00");
    expect(toInputValue(TIME_TZ, "10:30:00+05:30")).toBe("10:30:00");
    expect(toInputValue({ kind: "year" }, "2024")).toBe("2024");
    expect(toInputValue(DATE, "")).toBe("");
  });

  it("refuses values the picker can't show (falls back to text)", () => {
    expect(toInputValue(DATE, "0000-00-00")).toBeNull();
    expect(toInputValue(DATE, "infinity")).toBeNull();
    expect(toInputValue(DATE, "2024-01-15 BC")).toBeNull();
    expect(toInputValue(DT, "2024-01-15 10:30:00-03")).toBeNull(); // zone on a no-tz type
    expect(toInputValue(TIME, "838:59:59")).toBeNull(); // MySQL TIME range
    expect(toInputValue(TIME, "-01:00:00")).toBeNull();
  });
});

describe("fromInputValue", () => {
  it("formats per dialect and keeps the zone suffix", () => {
    expect(fromInputValue(DT, "2024-02-01T09:05", "2024-01-15 10:30:00", "postgres")).toBe(
      "2024-02-01 09:05:00",
    );
    expect(fromInputValue(DT, "2024-02-01T09:05:07.250", "", "mysql")).toBe(
      "2024-02-01 09:05:07.250",
    );
    // SQL Server: ISO `T` form, independent of SET DATEFORMAT.
    expect(fromInputValue(DT, "2024-02-01T09:05:00", "2024-01-15 10:30:00", "mssql")).toBe(
      "2024-02-01T09:05:00",
    );
    expect(
      fromInputValue(DT_TZ, "2024-02-01T09:05:00", "2024-01-15 10:30:00-03", "postgres"),
    ).toBe("2024-02-01 09:05:00-03");
    expect(
      fromInputValue(DT_TZ, "2024-02-01T09:05:00", "2024-01-15T10:30:00.1234567+02:00", "mssql"),
    ).toBe("2024-02-01T09:05:00+02:00");
    expect(fromInputValue(TIME_TZ, "08:00", "10:30:00 +05:30", "postgres")).toBe(
      "08:00:00 +05:30",
    );
    expect(fromInputValue(DATE, "2024-02-01", "", "postgres")).toBe("2024-02-01");
    expect(fromInputValue(DATE, "", "2024-01-15", "postgres")).toBe("");
  });
});

describe("hasFraction", () => {
  it("spots sub-second digits", () => {
    expect(hasFraction("2024-01-15 10:30:00.5")).toBe(true);
    expect(hasFraction("2024-01-15 10:30:00")).toBe(false);
  });
});

describe("long text", () => {
  const kind = (dataType: string) =>
    cellEditorFor("postgres", { name: "c", dataType, nullable: true } as ColumnInfo).kind;

  it("uses the textarea for free-form text types only", () => {
    for (const t of ["text", "LONGTEXT", "ntext", "jsonb", "xml", "nvarchar(max)", "varchar(1000)", "character varying"]) {
      expect(kind(t), t).toBe("longtext");
    }
    for (const t of ["varchar(255)", "character varying(50)", "char(10)", "uuid", "integer", "text[]"]) {
      expect(kind(t), t).toBe("text");
    }
  });

  it("keeps line endings", () => {
    expect(toTextareaValue("a\r\nb")).toBe("a\nb");
    expect(fromTextareaValue("a\nb", "a\r\nb")).toBe("a\r\nb");
    expect(fromTextareaValue("a\nb\nc", "a\r\nb")).toBe("a\r\nb\r\nc");
    expect(fromTextareaValue("a\nc", "a\nb")).toBe("a\nc");
  });
});
