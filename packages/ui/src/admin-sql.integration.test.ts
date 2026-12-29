// Runs the administration plans against real servers through the web adapters.
// Same env vars as sql-builders.integration.test.ts; skipped when unset.
// Everything created is prefixed with dvt_adm_.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionConfig, DatabaseDriver, QueryResult } from "@data-view/core";
import {
  buildConfigurePlan,
  buildCreateDatabaseSql,
  buildDropPlan,
  buildDropTablesPlan,
  buildMaintenancePlan,
  buildRenamePlan,
  buildTruncateAllPlan,
  configOptionsPlan,
  configValuesPlan,
  listRelationsPlan,
  maintenanceError,
  parseConfigOptions,
  parseConfigValues,
  parseRelations,
  type AdminPlan,
  type AdminTarget,
} from "./admin-sql";

const DB_DIR = new URL("../../../apps/web/src/server/db/", import.meta.url).pathname;

interface Adapter {
  runQuery(conn: unknown, sql: string): Promise<QueryResult>;
}

async function open(driver: DatabaseDriver, url: string) {
  const helpers = await import(/* @vite-ignore */ `${DB_DIR}test-helpers.ts`);
  const mod = await import(/* @vite-ignore */ `${DB_DIR}${driver}.ts`);
  const adapter = mod[`${driver}Driver`] as Adapter;
  const conn = helpers.connFromUrl(url, driver) as ConnectionConfig;
  // Mirrors what the hosts do with RunQueryOptions.database.
  const q = (sql: string, database?: string) =>
    adapter.runQuery(database ? { ...conn, database } : conn, sql);
  const run = async (plan: AdminPlan) => {
    let last: QueryResult | undefined;
    for (const s of plan.statements) {
      last = await q(s, plan.database);
      expect(maintenanceError(last)).toBeNull();
    }
    return last!;
  };
  return {
    conn,
    q,
    run,
    rels: async (t: AdminTarget) => parseRelations(await run(listRelationsPlan(driver, t))),
    config: async (t: AdminTarget) => parseConfigValues(await run(configValuesPlan(driver, t))),
    options: async (t: AdminTarget) => parseConfigOptions(await run(configOptionsPlan(driver, t))),
    count: async (from: string, database?: string) =>
      Number((await q(`SELECT COUNT(*) FROM ${from}`, database)).rows[0]![0]),
  };
}
type Session = Awaited<ReturnType<typeof open>>;
const db = (name: string): AdminTarget => ({ kind: "database", name });
const schema = (name: string): AdminTarget => ({ kind: "schema", name });

const PG_URL = process.env.DV_TEST_PG_URL;
describe.skipIf(!PG_URL)("admin plans on Postgres", () => {
  const A = "dvt_adm_A";
  const B = "dvt_adm_b";
  let s: Session;
  beforeAll(async () => {
    s = await open("postgres", PG_URL!);
    await s.q(`DROP DATABASE IF EXISTS "${A}"`);
    await s.q(`DROP DATABASE IF EXISTS "${B}"`);
    await s.q(buildCreateDatabaseSql("postgres", { name: A, encoding: "UTF8" }));
  });
  afterAll(async () => {
    await s?.q(`DROP DATABASE IF EXISTS "${A}"`);
    await s?.q(`DROP DATABASE IF EXISTS "${B}"`);
  });

  it("empties, maintains and drops tables of another database", async () => {
    await s.q(
      `CREATE SCHEMA "Ot"; CREATE TABLE "P" (id serial primary key);
       CREATE TABLE "Ot".c (id int references "P"(id));
       CREATE VIEW vw AS SELECT * FROM "P";
       INSERT INTO "P" DEFAULT VALUES; INSERT INTO "Ot".c VALUES (1)`,
      A,
    );
    const rels = await s.rels(db(A));
    expect(rels.map((r) => r.name).sort()).toEqual(["P", "c", "vw"]);
    await s.run(buildMaintenancePlan("postgres", db(A), rels, "analyze"));
    await s.run(buildMaintenancePlan("postgres", db(A), rels, "optimize"));
    await s.run(buildTruncateAllPlan("postgres", db(A), rels));
    expect(await s.count('"P"', A)).toBe(0);
    await s.q('INSERT INTO "P" DEFAULT VALUES', A);
    expect((await s.q('SELECT id FROM "P"', A)).rows[0]![0]).toBe(1); // sequence restarted
    // The view depends on the table: nothing may be dropped.
    await expect(s.run(buildDropTablesPlan("postgres", db(A), rels))).rejects.toThrow(/depend/);
    expect(await s.rels(db(A))).toHaveLength(3);
    await s.run(buildDropTablesPlan("postgres", db(A), rels, { views: true }));
    expect(await s.rels(db(A))).toEqual([]);
  });

  it("configures databases and schemas", async () => {
    const before = await s.config(db(A));
    expect(before).toMatchObject({ connection_limit: "-1", encoding: "UTF8", comment: "" });
    expect((await s.options(db(A))).map((o) => o.value)).toContain(before.owner);
    const after = { ...before, connection_limit: "7", comment: "it's" };
    await s.run(buildConfigurePlan(s.conn, db(A), before, after));
    expect(await s.config(db(A))).toEqual(after);

    await s.q('CREATE SCHEMA "dvt_adm_S"');
    try {
      const sb = await s.config(schema("dvt_adm_S"));
      await s.run(buildConfigurePlan(s.conn, schema("dvt_adm_S"), sb, { ...sb, comment: "x" }));
      expect((await s.config(schema("dvt_adm_S"))).comment).toBe("x");
      await s.run(buildRenamePlan(s.conn, schema("dvt_adm_S"), "dvt_adm_T"));
      await s.q('CREATE TABLE "dvt_adm_T".t (id int)');
      await expect(s.run(buildDropPlan(s.conn, schema("dvt_adm_T")))).rejects.toThrow();
      await s.run(buildDropPlan(s.conn, schema("dvt_adm_T"), { contents: true }));
    } finally {
      await s.q('DROP SCHEMA IF EXISTS "dvt_adm_S", "dvt_adm_T" CASCADE');
    }
  });

  it("renames and drops the connection's own database while in use", async () => {
    const own = { ...s.conn, database: A };
    const busy = s.q("SELECT pg_sleep(20)", A).catch((e: Error) => e);
    await new Promise((r) => setTimeout(r, 500));
    await s.run(buildRenamePlan(own, db(A), B, { force: true }));
    expect(await busy).toBeInstanceOf(Error);
    await s.run(buildDropPlan({ ...own, database: B }, db(B), { force: true }));
    expect(await s.count(`pg_database WHERE datname IN ('${A}', '${B}')`)).toBe(0);
  });
});

const MYSQL_URL = process.env.DV_TEST_MYSQL_URL;
describe.skipIf(!MYSQL_URL)("admin plans on MySQL", () => {
  const D = "dvt_adm_d`b";
  const I = "`dvt_adm_d``b`";
  let s: Session;
  beforeAll(async () => {
    s = await open("mysql", MYSQL_URL!);
    await s.q(`DROP DATABASE IF EXISTS ${I}`);
    await s.q(`CREATE DATABASE ${I} CHARACTER SET utf8mb4`);
  });
  afterAll(async () => {
    await s?.q(`DROP DATABASE IF EXISTS ${I}`);
  });

  it("configures charset and collation", async () => {
    const before = await s.config(db(D));
    const options = await s.options(db(D));
    expect(options).toContainEqual({
      field: "collation",
      value: "latin1_bin",
      parent: "latin1",
    });
    await s.run(
      buildConfigurePlan(s.conn, db(D), before, { charset: "latin1", collation: "latin1_bin" }),
    );
    expect(await s.config(db(D))).toEqual({ charset: "latin1", collation: "latin1_bin" });
    await s.run(
      buildConfigurePlan(s.conn, db(D), await s.config(db(D)), { charset: "utf8mb4", collation: "" }),
    );
    expect((await s.config(db(D))).charset).toBe("utf8mb4");
  });

  it("empties, maintains and drops tables linked by foreign keys", async () => {
    await s.q(
      `CREATE TABLE ${I}.a (id int auto_increment primary key);
       CREATE TABLE ${I}.b (id int, foreign key (id) references ${I}.a(id));
       CREATE VIEW ${I}.v AS SELECT * FROM ${I}.a;
       INSERT INTO ${I}.a VALUES (); INSERT INTO ${I}.b VALUES (1)`,
    );
    const rels = await s.rels(db(D));
    await s.run(buildMaintenancePlan("mysql", db(D), rels, "analyze"));
    await s.run(buildMaintenancePlan("mysql", db(D), rels, "optimize"));
    await s.run(buildTruncateAllPlan("mysql", db(D), rels));
    expect((await s.count(`${I}.a`)) + (await s.count(`${I}.b`))).toBe(0);
    await s.run(buildDropTablesPlan("mysql", db(D), rels));
    expect((await s.rels(db(D))).map((r) => r.name)).toEqual(["v"]);
    await s.run(buildDropTablesPlan("mysql", db(D), await s.rels(db(D)), { views: true }));
    expect(await s.rels(db(D))).toEqual([]);
  });

  it("drops the database", async () => {
    await s.run(buildDropPlan(s.conn, db(D)));
    await expect(s.config(db(D))).rejects.toThrow(/No se encontró/);
  });
});

const MSSQL_URL = process.env.DV_TEST_MSSQL_URL;
describe.skipIf(!MSSQL_URL)("admin plans on SQL Server", () => {
  const A = "dvt_adm_a]x";
  const IA = "[dvt_adm_a]]x]";
  const B = "dvt_adm_b";
  let s: Session;
  const cleanup = async () => {
    for (const [n, i] of [[A, IA], [B, `[${B}]`]]) {
      await s.q(
        `IF DB_ID('${n}') IS NOT NULL BEGIN ALTER DATABASE ${i} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${i}; END`,
      );
    }
  };
  const seed = async () => {
    await s.q(
      `CREATE TABLE dbo.p (id int identity(10,5) primary key, n int);
GO
CREATE TABLE ot.c (id int constraint fk_c references dbo.p(id));
CREATE TABLE dbo.plain (id int identity(1,1), n int);
CREATE TABLE dbo.log (n int);
GO
CREATE TRIGGER dbo.tr_p ON dbo.p AFTER DELETE AS INSERT INTO dbo.log VALUES (1);
GO
CREATE VIEW dbo.v AS SELECT id FROM dbo.p;
GO
INSERT INTO dbo.p (n) VALUES (1), (2); INSERT INTO ot.c VALUES (10); INSERT INTO dbo.plain (n) VALUES (1);`,
      A,
    );
  };
  beforeAll(async () => {
    s = await open("mssql", MSSQL_URL!);
    await cleanup();
    await s.q(buildCreateDatabaseSql("mssql", { name: A, collation: "Latin1_General_CI_AS" }));
    await s.q("CREATE SCHEMA ot", A);
    await seed();
  });
  afterAll(async () => {
    if (s) await cleanup();
  });

  it("truncates tables linked by foreign keys, without firing triggers", async () => {
    const rels = await s.rels(db(A));
    expect(rels).toHaveLength(5);
    await s.run(buildMaintenancePlan("mssql", db(A), rels, "analyze"));
    await s.run(buildMaintenancePlan("mssql", db(A), rels, "optimize"));
    // Only dbo: ot.c still references dbo.p, so it must roll back whole.
    const dbo = buildTruncateAllPlan("mssql", schema("dbo"), rels);
    await expect(s.run({ ...dbo, database: A })).rejects.toThrow();
    expect(await s.count("dbo.p", A)).toBe(2);
    expect(await s.count("dbo.plain", A)).toBe(1);

    await s.run(buildTruncateAllPlan("mssql", db(A), rels));
    for (const t of ["dbo.p", "ot.c", "dbo.plain", "dbo.log"]) expect(await s.count(t, A)).toBe(0);
    await s.q("INSERT INTO dbo.p (n) VALUES (1)", A);
    expect((await s.q("SELECT id FROM dbo.p", A)).rows[0]![0]).toBe(10); // reseeded
    expect(
      await s.count("sys.foreign_keys WHERE is_disabled = 0 AND is_not_trusted = 0", A),
    ).toBe(1);
    expect(await s.count("sys.triggers WHERE is_disabled = 0 AND name = 'tr_p'", A)).toBe(1);
  });

  it("drops the tables of one schema, minding outside foreign keys", async () => {
    const rels = await s.rels(db(A));
    const plan = (cascade: boolean) => ({
      ...buildDropTablesPlan("mssql", schema("dbo"), rels, { views: true, cascade }),
      database: A,
    });
    await expect(s.run(plan(false))).rejects.toThrow();
    expect(await s.rels(db(A))).toHaveLength(5);
    await s.run(plan(true));
    expect((await s.rels(db(A))).map((r) => r.name)).toEqual(["c"]);
    const dropSchema = { ...buildDropPlan(s.conn, schema("ot"), { contents: true }), database: A };
    // A procedure keeps the schema alive: its tables must survive too.
    await s.q("CREATE PROCEDURE ot.pr AS SELECT 1", A);
    await expect(s.run(dropSchema)).rejects.toThrow();
    expect((await s.rels(db(A))).map((r) => r.name)).toEqual(["c"]);
    await s.q("DROP PROCEDURE ot.pr", A);
    await s.run(dropSchema);
    expect(await s.count("sys.schemas WHERE name = 'ot'", A)).toBe(0);
  });

  it("configures, renames and drops the connection's own database", async () => {
    const own = { ...s.conn, database: A };
    const before = await s.config(db(A));
    expect(before).toMatchObject({ collation: "Latin1_General_CI_AS", access: "READ_WRITE" });
    const options = await s.options(db(A));
    expect(options.some((o) => o.field === "collation" && o.value === before.collation)).toBe(true);
    const after = {
      ...before,
      collation: "Latin1_General_BIN2",
      recovery_model: "SIMPLE",
      compatibility_level: "150",
      access: "READ_ONLY",
    };
    await s.run(buildConfigurePlan(own, db(A), before, after));
    expect(await s.config(db(A))).toEqual(after);
    await s.run(buildConfigurePlan(own, db(A), after, before));
    expect(await s.config(db(A))).toEqual(before);

    // `force` gets past other sessions (without it the server gives up after 20 s).
    const busy = s.q("WAITFOR DELAY '00:00:50'", A).catch(() => "closed");
    await new Promise((r) => setTimeout(r, 1000));
    const wanted = { ...before, collation: "Latin1_General_BIN2", access: "READ_ONLY" };
    await s.run(buildConfigurePlan(own, db(A), before, wanted, { force: true }));
    expect(await busy).toBe("closed");
    expect(await s.config(db(A))).toEqual(wanted);
    await s.run(buildConfigurePlan(own, db(A), wanted, before, { force: true }));
    expect(
      await s.count(`sys.databases WHERE name = '${A.replace("'", "''")}' AND user_access_desc = 'MULTI_USER'`),
    ).toBe(1);

    await s.run(buildRenamePlan(own, db(A), B, { force: true }));
    expect(await s.count(`sys.databases WHERE name = '${B}' AND user_access_desc = 'MULTI_USER'`)).toBe(1);
    await s.run(buildDropPlan({ ...own, database: B }, db(B), { force: true }));
    expect(await s.count(`sys.databases WHERE name = '${B}'`)).toBe(0);
  });
});
