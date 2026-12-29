import { describe, expect, it } from "vitest";
import type { ConnectionConfig, QueryResult } from "@data-view/core";
import {
  buildConfigurePlan,
  buildCreateDatabaseSql,
  buildDropPlan,
  buildDropTablesPlan,
  buildRenamePlan,
  buildTruncateAllPlan,
  connectionsUsingDatabase,
  listRelationsPlan,
  maintenanceError,
  parseRelations,
  type AdminRelation,
} from "./admin-sql";
import { buildDatabaseMenu } from "./components/database-menu";

const pg = { driver: "postgres" as const, database: "app", username: "u" };
const ms = { driver: "mssql" as const, database: "app", username: "sa" };
const my = { driver: "mysql" as const, database: "app", username: "root" };
const db = (name: string) => ({ kind: "database" as const, name });
const schema = (name: string) => ({ kind: "schema" as const, name });

const rels: AdminRelation[] = [
  { schema: "s", name: "a", kind: "table" },
  { schema: "s", name: 'b"x', kind: "table" },
  { schema: "s", name: "v", kind: "view" },
];

function result(columns: string[], rows: QueryResult["rows"], truncated = false): QueryResult {
  return {
    columns: columns.map((name) => ({ name, dataType: "text" })),
    rows,
    rowCount: rows.length,
    affectedRows: null,
    durationMs: 0,
    truncated,
  };
}

describe("drop / rename a database", () => {
  it("leaves the connection's own database to drop it", () => {
    expect(buildDropPlan(pg, db("app")).database).toBe("postgres");
    expect(buildDropPlan(ms, db("app")).database).toBe("master");
    expect(buildRenamePlan(pg, db("app"), "x").database).toBe("postgres");
    // Postgres logs into a database named like the user when none is set.
    expect(buildDropPlan({ ...pg, database: "" }, db("u")).database).toBe("postgres");
  });

  it("stays on the connection's database for any other one", () => {
    expect(buildDropPlan(pg, db("other"))).toEqual({
      statements: ['DROP DATABASE "other"'],
      database: undefined,
    });
    expect(buildDropPlan(my, db("app")).database).toBeUndefined();
  });

  it("runs DROP DATABASE as its own statement (it can't be in a transaction)", () => {
    const { statements } = buildDropPlan(pg, db("o'x"), { force: true });
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("datname = 'o''x'");
    expect(statements[1]).toBe(`DROP DATABASE "o'x"`);
  });

  it("only cascades on request", () => {
    expect(buildDropPlan(pg, schema("s")).statements).toEqual(['DROP SCHEMA "s"']);
    expect(buildDropPlan(pg, schema("s"), { contents: true }).statements).toEqual([
      'DROP SCHEMA "s" CASCADE',
    ]);
  });

  it("recognizes SQL Server's own database whatever the case", () => {
    expect(buildDropPlan({ ...ms, database: "App" }, db("app")).database).toBe("master");
    expect(buildDropPlan({ ...pg, database: "App" }, db("app")).database).toBeUndefined();
  });

  it("rejects renames the engine doesn't have", () => {
    expect(() => buildRenamePlan(my, db("a"), "b")).toThrow();
    expect(() => buildRenamePlan(ms, schema("a"), "b")).toThrow();
  });
});

describe("bulk table actions", () => {
  it("quotes names and leaves views alone unless asked", () => {
    const only = buildDropTablesPlan("postgres", schema("s"), rels).statements[0]!;
    expect(only).toBe(
      `SET LOCAL lock_timeout = '30s';\nDROP TABLE IF EXISTS "s"."a", "s"."b""x";`,
    );
    const all = buildDropTablesPlan("postgres", schema("s"), rels, { views: true, cascade: true });
    expect(all.statements[0]).toMatch(/^SET LOCAL.*\nDROP VIEW IF EXISTS "s"."v" CASCADE;\nDROP TABLE/);
  });

  it("connects to the target database when it isn't a schema", () => {
    expect(buildTruncateAllPlan("postgres", db("other"), rels).database).toBe("other");
    expect(buildTruncateAllPlan("mysql", db("other"), rels).database).toBeUndefined();
    expect(listRelationsPlan("mssql", db("other")).database).toBe("other");
  });

  it("does nothing without tables", () => {
    expect(buildTruncateAllPlan("mssql", schema("s"), []).statements).toEqual([]);
    expect(buildDropTablesPlan("mysql", db("s"), [rels[2]!]).statements).toEqual([]);
  });

  it("refuses to act on a truncated list", () => {
    expect(() => parseRelations(result(["s", "n", "k"], [], true))).toThrow(/demasiadas/);
  });

  it("surfaces MySQL maintenance errors reported as rows", () => {
    const cols = ["Table", "Op", "Msg_type", "Msg_text"];
    expect(maintenanceError(result(cols, [["a.b", "analyze", "status", "OK"]]))).toBeNull();
    expect(maintenanceError(result(cols, [["a.b", "analyze", "Error", "no existe"]]))).toBe(
      "a.b: no existe",
    );
  });
});

describe("create / configure", () => {
  it("uses template0 when only the encoding is given", () => {
    expect(buildCreateDatabaseSql("postgres", { name: "x", encoding: "LATIN1" })).toBe(
      `CREATE DATABASE "x" TEMPLATE "template0" ENCODING 'LATIN1'`,
    );
  });

  it("rejects collations that aren't a plain name", () => {
    expect(() =>
      buildCreateDatabaseSql("mssql", { name: "x", collation: "a; DROP DATABASE y" }),
    ).toThrow();
  });

  it("only emits what changed", () => {
    const before = { owner: "u", connection_limit: "-1", comment: "" };
    expect(buildConfigurePlan(pg, db("app"), before, before).statements).toEqual([]);
    expect(
      buildConfigurePlan(pg, db("app"), before, { ...before, comment: "it's" }).statements,
    ).toEqual([`COMMENT ON DATABASE "app" IS 'it''s';`]);
    expect(() =>
      buildConfigurePlan(pg, db("app"), before, { ...before, connection_limit: "x" }),
    ).toThrow();
  });
});

describe("buildDatabaseMenu", () => {
  const labels = (...args: Parameters<typeof buildDatabaseMenu>) =>
    buildDatabaseMenu(...args).map((i) => i.label ?? "-");
  const h = { onAction: () => {}, onOpen: () => {} };

  it("never offers changes on system databases", () => {
    expect(labels("mysql", db("mysql"), true, h)).toEqual(["Abrir"]);
  });

  it("offers rename only where the engine supports it", () => {
    expect(labels("postgres", schema("s"), false, h)).toContain("Renombrar…");
    expect(labels("mysql", db("s"), false, h)).not.toContain("Renombrar…");
  });
});

describe("connectionsUsingDatabase", () => {
  const conn = (id: string, extra: Partial<ConnectionConfig> = {}): ConnectionConfig => ({
    id,
    name: id,
    driver: "postgres",
    host: "db.local",
    port: 5432,
    database: "app",
    username: "u",
    folderId: null,
    tagIds: [],
    createdAt: "",
    updatedAt: "",
    ...extra,
  });
  const ids = (all: ConnectionConfig[], from: ConnectionConfig, name = "app") =>
    connectionsUsingDatabase(all, from, db(name)).map((c) => c.id);

  it("finds every connection to that database, even from another one", () => {
    const admin = conn("admin", { database: "postgres" });
    const all = [
      admin,
      conn("same"),
      conn("other-user", { host: "DB.local", username: "reader" }),
      conn("by-username", { database: "", username: "app" }),
      conn("other-db", { database: "app2" }),
      conn("other-host", { host: "db2.local" }),
      conn("other-port", { port: 5433 }),
      conn("mysql", { driver: "mysql" }),
    ];
    expect(ids(all, admin)).toEqual(["same", "other-user", "by-username"]);
  });

  it("tells apart the same address behind different SSH servers", () => {
    const via = (sshHost: string) => ({ options: { sshHost, sshUser: "u" } });
    const all = [conn("direct"), conn("a", via("a")), conn("a22", { options: { sshHost: "A", sshPort: "22" } }), conn("b", via("b"))];
    expect(ids(all, all[1]!)).toEqual(["a", "a22"]);
    expect(ids(all, all[0]!)).toEqual(["direct"]);
  });
});
