// SQL behind the database administration actions (create / configure / rename /
// empty / drop / maintenance). Pure builders: the UI runs the resulting plan
// through `transport.runQuery`, so web and desktop share the same behaviour.
import type { ConnectionConfig, DatabaseDriver, QueryResult } from "@data-view/core";
import { quoteIdentStrict, quoteString, sameServer } from "@data-view/core";

/**
 * What an action applies to. On MySQL a schema *is* a database, so targets are
 * always `database`. On Postgres / SQL Server `schema` lives inside the
 * connection's database, while `database` is any database of the server.
 */
export interface AdminTarget {
  kind: "database" | "schema";
  name: string;
}

export type AdminAction =
  | "configure"
  | "rename"
  | "analyze"
  | "optimize"
  | "truncate-all"
  | "drop-tables"
  | "drop";

/** Statements run one by one, each on its own session. */
export interface AdminPlan {
  statements: string[];
  /** Database to connect to; omitted = the connection's own. */
  database?: string;
}

export interface AdminRelation {
  schema: string;
  name: string;
  kind: "table" | "view" | "materialized_view";
}

type ConnRef = Pick<ConnectionConfig, "driver" | "database" | "username">;

/** The target a sidebar entry stands for. */
export function sidebarTarget(driver: DatabaseDriver, name: string): AdminTarget {
  return { kind: driver === "mysql" ? "database" : "schema", name };
}

export function supportsRename(driver: DatabaseDriver, target: AdminTarget): boolean {
  // MySQL has no RENAME DATABASE; SQL Server can't rename schemas.
  return driver === "postgres" || (driver === "mssql" && target.kind === "database");
}

/** Is `target` the database the saved connection logs into? */
export function isConnectionDatabase(conn: ConnRef, target: AdminTarget): boolean {
  if (target.kind !== "database") return false;
  // Postgres falls back to a database named like the user.
  const own = conn.database || (conn.driver === "postgres" ? conn.username : "");
  // SQL Server resolves database names with the server's collation, which is
  // case-insensitive practically always.
  return conn.driver === "mssql"
    ? own.toLowerCase() === target.name.toLowerCase()
    : own === target.name;
}

/** Saved connections that log into `target`, on the server `conn` reaches. */
export function connectionsUsingDatabase(
  all: ConnectionConfig[],
  conn: ConnectionConfig,
  target: AdminTarget,
): ConnectionConfig[] {
  return all.filter((c) => sameServer(c, conn) && isConnectionDatabase(c, target));
}

/** Always-present database to run from / fall back to. */
export function maintenanceDatabase(driver: DatabaseDriver): string {
  return driver === "postgres" ? "postgres" : driver === "mssql" ? "master" : "";
}

/** A database can't be dropped or renamed by a session connected to it. */
function outsideDatabase(conn: ConnRef, target: AdminTarget): string | undefined {
  if (conn.driver === "mysql") return undefined;
  return isConnectionDatabase(conn, target) || !conn.database
    ? maintenanceDatabase(conn.driver)
    : undefined;
}

/** Where the *contents* of the target can be reached from. */
function insideDatabase(driver: DatabaseDriver, target: AdminTarget): string | undefined {
  return driver !== "mysql" && target.kind === "database" ? target.name : undefined;
}

/** The bulk actions lock every table. Give up if another session holds one
 * instead of waiting for it (forever on Postgres / SQL Server, a year on
 * MySQL). Limits the wait, not how long the work itself takes. */
const LOCK_WAIT_SECONDS = 30;
const PG_LOCK_WAIT = `SET LOCAL lock_timeout = '${LOCK_WAIT_SECONDS}s';`;
const MYSQL_LOCK_WAIT = `SET SESSION lock_wait_timeout = ${LOCK_WAIT_SECONDS};`;

const PG_USER_SCHEMAS = `n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'`;

// ── Contents ──────────────────────────────────────────────────────────────

/** Lists the tables and views the bulk actions work on. */
export function listRelationsPlan(driver: DatabaseDriver, target: AdminTarget): AdminPlan {
  const name = quoteString(target.name, driver);
  let sql: string;
  switch (driver) {
    case "postgres":
      // Extension members (e.g. PostGIS' spatial_ref_sys) can't be dropped.
      sql = `SELECT n.nspname AS schema_name, c.relname AS name,
       CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' ELSE 'table' END AS kind
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm')
  AND ${target.kind === "schema" ? `n.nspname = ${name}` : PG_USER_SCHEMAS}
  AND NOT EXISTS (SELECT 1 FROM pg_depend d
                  WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
ORDER BY 1, 2`;
      break;
    case "mysql":
      sql = `SELECT table_schema AS schema_name, table_name AS name,
       CASE WHEN table_type = 'VIEW' THEN 'view' ELSE 'table' END AS kind
FROM information_schema.tables
WHERE table_schema = ${name} AND table_type <> 'SEQUENCE'
ORDER BY table_name`;
      break;
    case "mssql":
      sql = `SELECT SCHEMA_NAME(o.schema_id) AS schema_name, o.name AS name,
       CASE WHEN o.type = 'V' THEN 'view' ELSE 'table' END AS kind
FROM sys.objects o
WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0${
        target.kind === "schema" ? `\n  AND SCHEMA_NAME(o.schema_id) = ${name}` : ""
      }
ORDER BY 1, 2`;
      break;
  }
  return { statements: [sql], database: insideDatabase(driver, target) };
}

export function parseRelations(result: QueryResult): AdminRelation[] {
  if (result.truncated) {
    // Acting on a partial list would silently leave tables behind.
    throw new Error("Hay demasiadas tablas para esta acción; usá el editor SQL.");
  }
  return result.rows.map((r) => ({
    schema: String(r[0]),
    name: String(r[1]),
    kind: String(r[2]) as AdminRelation["kind"],
  }));
}

function relationNames(
  driver: DatabaseDriver,
  relations: AdminRelation[],
  kind: AdminRelation["kind"],
): string[] {
  return relations
    .filter((r) => r.kind === kind)
    .map((r) => `${quoteIdentStrict(driver, r.schema)}.${quoteIdentStrict(driver, r.name)}`);
}

/** DROP every table (optionally the views too), keeping the container. */
export function buildDropTablesPlan(
  driver: DatabaseDriver,
  target: AdminTarget,
  relations: AdminRelation[],
  opts: { views?: boolean; cascade?: boolean } = {},
): AdminPlan {
  const database = insideDatabase(driver, target);
  const tables = relationNames(driver, relations, "table");
  const views = opts.views ? relationNames(driver, relations, "view") : [];
  const matviews = opts.views ? relationNames(driver, relations, "materialized_view") : [];
  if (tables.length + views.length + matviews.length === 0) return { statements: [], database };

  if (driver === "mssql") {
    return { statements: [mssqlDropScript(target, opts)], database };
  }
  const lines: string[] = [];
  const tail = driver === "postgres" && opts.cascade ? " CASCADE" : "";
  if (views.length) lines.push(`DROP VIEW IF EXISTS ${views.join(", ")}${tail};`);
  if (matviews.length) {
    lines.push(`DROP MATERIALIZED VIEW IF EXISTS ${matviews.join(", ")}${tail};`);
  }
  if (tables.length) lines.push(`DROP TABLE IF EXISTS ${tables.join(", ")}${tail};`);
  if (driver === "mysql") {
    // Tables reference each other in any order.
    lines.unshift(MYSQL_LOCK_WAIT, "SET FOREIGN_KEY_CHECKS = 0;");
    lines.push("SET FOREIGN_KEY_CHECKS = 1;");
  } else {
    lines.unshift(PG_LOCK_WAIT);
  }
  // One script: Postgres runs it as a single transaction (all or nothing) and
  // MySQL needs the session variable to apply to the DROP.
  return { statements: [lines.join("\n")], database };
}

/** Remove every row of every table, keeping the structure. */
export function buildTruncateAllPlan(
  driver: DatabaseDriver,
  target: AdminTarget,
  relations: AdminRelation[],
  opts: { cascade?: boolean } = {},
): AdminPlan {
  const database = insideDatabase(driver, target);
  const tables = relationNames(driver, relations, "table");
  if (tables.length === 0) return { statements: [], database };
  switch (driver) {
    case "postgres":
      return {
        statements: [
          `${PG_LOCK_WAIT}\nTRUNCATE TABLE ${tables.join(", ")} RESTART IDENTITY${opts.cascade ? " CASCADE" : ""};`,
        ],
        database,
      };
    case "mysql":
      return {
        statements: [
          [
            MYSQL_LOCK_WAIT,
            "SET FOREIGN_KEY_CHECKS = 0;",
            ...tables.map((t) => `TRUNCATE TABLE ${t};`),
            "SET FOREIGN_KEY_CHECKS = 1;",
          ].join("\n"),
        ],
        database,
      };
    case "mssql":
      return { statements: [mssqlTruncateScript(target)], database };
  }
}

function mssqlScope(target: AdminTarget, alias: string): string {
  return target.kind === "schema"
    ? `SCHEMA_NAME(${alias}.schema_id) = ${quoteString(target.name, "mssql")}`
    : "1 = 1";
}

const msName = (alias: string) =>
  `QUOTENAME(SCHEMA_NAME(${alias}.schema_id)) + N'.' + QUOTENAME(${alias}.name)`;

const MSSQL_SCRIPT_HEAD = `SET XACT_ABORT ON;
SET LOCK_TIMEOUT ${LOCK_WAIT_SECONDS * 1000};
DECLARE @sql nvarchar(max) = N'';`;
const MSSQL_SCRIPT_TAIL = `BEGIN TRANSACTION;
EXEC sp_executesql @sql;
COMMIT TRANSACTION;`;

/** SQL Server refuses to drop a table referenced by a foreign key whatever
 * the order, so the keys go first. Keys coming from outside the schema are
 * only dropped with `cascade`; otherwise the script fails and rolls back. */
function mssqlDropScript(
  target: AdminTarget,
  opts: { views?: boolean; cascade?: boolean; dropSchema?: boolean },
): string {
  const parts = [MSSQL_SCRIPT_HEAD];
  if (opts.views) {
    parts.push(`SELECT @sql += N'DROP VIEW ' + ${msName("v")} + N';'
FROM sys.views v WHERE v.is_ms_shipped = 0 AND ${mssqlScope(target, "v")};`);
  }
  parts.push(
    `SELECT @sql += N'ALTER TABLE ' + ${msName("p")} + N' DROP CONSTRAINT ' + QUOTENAME(fk.name) + N';'
FROM sys.foreign_keys fk
JOIN sys.tables p ON p.object_id = fk.parent_object_id
JOIN sys.tables r ON r.object_id = fk.referenced_object_id
WHERE ${mssqlScope(target, "r")}${opts.cascade ? "" : ` AND ${mssqlScope(target, "p")}`};`,
    `SELECT @sql += N'DROP TABLE ' + ${msName("t")} + N';'
FROM sys.tables t WHERE t.is_ms_shipped = 0 AND ${mssqlScope(target, "t")};`,
  );
  if (opts.dropSchema) {
    parts.push(`SET @sql += N'DROP SCHEMA ' + QUOTENAME(${quoteString(target.name, "mssql")}) + N';';`);
  }
  parts.push(MSSQL_SCRIPT_TAIL);
  return parts.join("\n");
}

/** TRUNCATE is rejected on tables referenced by a foreign key, so those get a
 * DELETE with their incoming keys and triggers paused. Only what was enabled
 * is paused, and each key gets back its previous trusted state. */
function mssqlTruncateScript(target: AdminTarget): string {
  const scope = mssqlScope(target, "t");
  const referenced = `EXISTS (SELECT 1 FROM sys.foreign_keys x WHERE x.referenced_object_id = t.object_id)`;
  const keys = (action: string) => `SELECT @sql += N'ALTER TABLE ' + ${msName("p")} + ${action} + QUOTENAME(fk.name) + N';'
FROM sys.foreign_keys fk
JOIN sys.tables p ON p.object_id = fk.parent_object_id
JOIN sys.tables t ON t.object_id = fk.referenced_object_id
WHERE fk.is_disabled = 0 AND ${scope};`;
  const triggers = (verb: string) => `SELECT @sql += N'${verb} TRIGGER ' + QUOTENAME(SCHEMA_NAME(t.schema_id)) + N'.' + QUOTENAME(g.name) + N' ON ' + ${msName("t")} + N';'
FROM sys.triggers g
JOIN sys.tables t ON t.object_id = g.parent_id
WHERE g.is_disabled = 0 AND ${referenced} AND ${scope};`;
  return [
    MSSQL_SCRIPT_HEAD,
    keys("N' NOCHECK CONSTRAINT '"),
    triggers("DISABLE"),
    `SELECT @sql += CASE WHEN ${referenced} THEN N'DELETE FROM ' ELSE N'TRUNCATE TABLE ' END + ${msName("t")} + N';'
FROM sys.tables t WHERE t.is_ms_shipped = 0 AND ${scope};`,
    `SELECT @sql += N'DBCC CHECKIDENT (' + QUOTENAME(${msName("t")}, '''') + N', RESEED, '
  + CONVERT(nvarchar(40), CONVERT(decimal(38, 0), i.seed_value) - CONVERT(decimal(38, 0), i.increment_value)) + N') WITH NO_INFOMSGS;'
FROM sys.identity_columns i
JOIN sys.tables t ON t.object_id = i.object_id
WHERE i.last_value IS NOT NULL AND ${referenced} AND ${scope};`,
    triggers("ENABLE"),
    keys(
      "CASE WHEN fk.is_not_trusted = 1 THEN N' WITH NOCHECK' ELSE N' WITH CHECK' END + N' CHECK CONSTRAINT '",
    ),
    MSSQL_SCRIPT_TAIL,
  ].join("\n");
}

// ── Maintenance ───────────────────────────────────────────────────────────

export function buildMaintenancePlan(
  driver: DatabaseDriver,
  target: AdminTarget,
  relations: AdminRelation[],
  action: "analyze" | "optimize",
): AdminPlan {
  const database = insideDatabase(driver, target);
  const tables = relationNames(driver, relations, "table");
  if (tables.length === 0) return { statements: [], database };
  const list = tables.join(", ");
  switch (driver) {
    case "postgres":
      return {
        statements: [action === "analyze" ? `ANALYZE ${list};` : `VACUUM (ANALYZE) ${list};`],
        database,
      };
    case "mysql":
      return {
        statements: [action === "analyze" ? `ANALYZE TABLE ${list};` : `OPTIMIZE TABLE ${list};`],
        database,
      };
    case "mssql":
      return {
        statements: tables.map((t) =>
          action === "analyze" ? `UPDATE STATISTICS ${t};` : `ALTER INDEX ALL ON ${t} REBUILD;`,
        ),
        database,
      };
  }
}

/** MySQL reports ANALYZE / OPTIMIZE failures as rows, not as errors. */
export function maintenanceError(result: QueryResult): string | null {
  const type = result.columns.findIndex((c) => c.name.toLowerCase() === "msg_type");
  const text = result.columns.findIndex((c) => c.name.toLowerCase() === "msg_text");
  if (type < 0 || text < 0) return null;
  const errors = result.rows
    .filter((r) => String(r[type]).toLowerCase() === "error")
    .map((r) => `${String(r[0])}: ${String(r[text])}`);
  return errors.length ? errors.join("\n") : null;
}

// ── Create / rename / drop ────────────────────────────────────────────────

export interface CreateDatabaseOptions {
  name: string;
  /** Postgres. */
  owner?: string;
  encoding?: string;
  template?: string;
  /** SQL Server. */
  collation?: string;
}

/** CREATE DATABASE for Postgres / SQL Server (MySQL goes through
 * `transport.createSchema`). */
export function buildCreateDatabaseSql(
  driver: "postgres" | "mssql",
  o: CreateDatabaseOptions,
): string {
  const parts = [`CREATE DATABASE ${quoteIdentStrict(driver, o.name)}`];
  if (driver === "postgres") {
    if (o.owner) parts.push(`OWNER ${quoteIdentStrict(driver, o.owner)}`);
    // template1 only accepts its own encoding; template0 takes any.
    const template = o.template || (o.encoding ? "template0" : "");
    if (template) parts.push(`TEMPLATE ${quoteIdentStrict(driver, template)}`);
    if (o.encoding) parts.push(`ENCODING ${quoteString(o.encoding, driver)}`);
  } else if (o.collation) {
    parts.push(`COLLATE ${bareWord(o.collation, "Collation")}`);
  }
  return parts.join(" ");
}

/** T-SQL takes collation names unquoted: only let plain names through. */
function bareWord(value: string, label: string): string {
  if (!/^\w+$/.test(value)) throw new Error(`${label} inválida: ${value}`);
  return value;
}

function pgTerminateSessions(database: string): string {
  return `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
WHERE datname = ${quoteString(database, "postgres")} AND pid <> pg_backend_pid()`;
}

/** Run `body` alone on the database; on failure let the other users back in. */
function mssqlExclusive(name: string, body: string, after = ""): string {
  const db = quoteIdentStrict("mssql", name);
  return `BEGIN TRY
  ALTER DATABASE ${db} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
  ${body}${after ? `\n  ${after}` : ""}
END TRY
BEGIN CATCH
  IF DB_ID(${quoteString(name, "mssql")}) IS NOT NULL
    ALTER DATABASE ${db} SET MULTI_USER;
  THROW;
END CATCH`;
}

export function buildRenamePlan(
  conn: ConnRef,
  target: AdminTarget,
  newName: string,
  opts: { force?: boolean } = {},
): AdminPlan {
  const { driver } = conn;
  if (!supportsRename(driver, target)) {
    throw new Error("Este motor no permite renombrar este objeto.");
  }
  const from = quoteIdentStrict(driver, target.name);
  const to = quoteIdentStrict(driver, newName);
  if (target.kind === "schema") {
    return { statements: [`ALTER SCHEMA ${from} RENAME TO ${to}`] };
  }
  const database = outsideDatabase(conn, target);
  if (driver === "postgres") {
    const rename = `ALTER DATABASE ${from} RENAME TO ${to}`;
    return {
      statements: opts.force ? [pgTerminateSessions(target.name), rename] : [rename],
      database,
    };
  }
  const rename = `ALTER DATABASE ${from} MODIFY NAME = ${to};`;
  return {
    statements: [
      opts.force
        ? mssqlExclusive(target.name, rename, `ALTER DATABASE ${to} SET MULTI_USER;`)
        : rename,
    ],
    database,
  };
}

export function buildDropPlan(
  conn: ConnRef,
  target: AdminTarget,
  opts: {
    /** Close other sessions first (database targets, Postgres / SQL Server). */
    force?: boolean;
    /** Drop a schema along with what it contains. */
    contents?: boolean;
  } = {},
): AdminPlan {
  const { driver } = conn;
  const id = quoteIdentStrict(driver, target.name);
  if (target.kind === "schema") {
    if (driver === "mssql") {
      // One transaction: if the schema can't go (it still has procedures or
      // types, say), its tables must not be lost either.
      return {
        statements: [
          opts.contents
            ? mssqlDropScript(target, { views: true, cascade: true, dropSchema: true })
            : `DROP SCHEMA ${id}`,
        ],
      };
    }
    return { statements: [`DROP SCHEMA ${id}${opts.contents ? " CASCADE" : ""}`] };
  }
  const database = outsideDatabase(conn, target);
  const drop = `DROP DATABASE ${id}`;
  if (!opts.force || driver === "mysql") return { statements: [drop], database };
  return {
    statements:
      driver === "postgres"
        ? [pgTerminateSessions(target.name), drop]
        : [mssqlExclusive(target.name, `${drop};`)],
    database,
  };
}

// ── Configuration ─────────────────────────────────────────────────────────

export interface ConfigField {
  key: string;
  label: string;
  /** `select` options come from `configOptionsPlan`, or `options` if fixed. */
  input: "select" | "text" | "number" | "readonly";
  options?: { value: string; label: string }[];
  /** Options depend on the value of this other field. */
  dependsOn?: string;
  hint?: string;
}

export type ConfigValues = Record<string, string>;
export interface ConfigOption {
  field: string;
  value: string;
  parent: string;
}

export function configFields(driver: DatabaseDriver, target: AdminTarget): ConfigField[] {
  if (driver === "mysql") {
    const hint = "Se aplica a las tablas nuevas; las existentes conservan la suya.";
    return [
      { key: "charset", label: "Character set", input: "select" },
      { key: "collation", label: "Collation", input: "select", dependsOn: "charset", hint },
    ];
  }
  const owner: ConfigField = { key: "owner", label: "Owner", input: "select" };
  if (driver === "postgres") {
    const comment: ConfigField = { key: "comment", label: "Comentario", input: "text" };
    if (target.kind === "schema") return [owner, comment];
    return [
      owner,
      {
        key: "connection_limit",
        label: "Límite de conexiones",
        input: "number",
        hint: "-1 = sin límite.",
      },
      comment,
      { key: "encoding", label: "Encoding", input: "readonly" },
      { key: "collation", label: "Collation", input: "readonly" },
    ];
  }
  if (target.kind === "schema") return [owner];
  return [
    owner,
    {
      key: "collation",
      label: "Collation",
      input: "select",
      hint: "Requiere que no haya otras conexiones a la base.",
    },
    {
      key: "recovery_model",
      label: "Recovery model",
      input: "select",
      options: ["FULL", "SIMPLE", "BULK_LOGGED"].map((v) => ({ value: v, label: v })),
    },
    {
      key: "compatibility_level",
      label: "Nivel de compatibilidad",
      input: "number",
      hint: "160 = 2022 · 150 = 2019 · 140 = 2017 · 130 = 2016",
    },
    {
      key: "access",
      label: "Acceso",
      input: "select",
      options: [
        { value: "READ_WRITE", label: "Lectura y escritura" },
        { value: "READ_ONLY", label: "Solo lectura" },
      ],
    },
  ];
}

/** One row whose column names are the field keys. */
export function configValuesPlan(driver: DatabaseDriver, target: AdminTarget): AdminPlan {
  const name = quoteString(target.name, driver);
  switch (driver) {
    case "mysql":
      return {
        statements: [
          `SELECT default_character_set_name AS charset, default_collation_name AS collation
FROM information_schema.schemata WHERE schema_name = ${name}`,
        ],
      };
    case "postgres":
      return {
        statements: [
          target.kind === "schema"
            ? `SELECT pg_get_userbyid(nspowner) AS owner,
       COALESCE(obj_description(oid, 'pg_namespace'), '') AS comment
FROM pg_namespace WHERE nspname = ${name}`
            : `SELECT pg_get_userbyid(datdba) AS owner, datconnlimit AS connection_limit,
       COALESCE(shobj_description(oid, 'pg_database'), '') AS comment,
       pg_encoding_to_char(encoding) AS encoding, datcollate AS collation
FROM pg_database WHERE datname = ${name}`,
        ],
      };
    case "mssql":
      return {
        statements: [
          target.kind === "schema"
            ? `SELECT USER_NAME(principal_id) AS owner FROM sys.schemas WHERE name = ${name}`
            : `SELECT SUSER_SNAME(owner_sid) AS owner, collation_name AS collation,
       recovery_model_desc AS recovery_model, compatibility_level,
       CASE WHEN is_read_only = 1 THEN 'READ_ONLY' ELSE 'READ_WRITE' END AS access
FROM sys.databases WHERE name = ${name}`,
        ],
      };
  }
}

/** Do these changes need the database to have no other sessions? */
export function configNeedsExclusive(
  driver: DatabaseDriver,
  target: AdminTarget,
  before: ConfigValues,
  after: ConfigValues,
): boolean {
  return (
    driver === "mssql" &&
    target.kind === "database" &&
    (after.collation !== before.collation || after.access !== before.access)
  );
}

/** Rows of (field, value, parent) feeding the selects. */
export function configOptionsPlan(driver: DatabaseDriver, target: AdminTarget): AdminPlan {
  switch (driver) {
    case "mysql":
      return {
        statements: [
          `SELECT 'charset' AS field, character_set_name AS value, '' AS parent
FROM information_schema.character_sets
UNION ALL
SELECT 'collation', collation_name, character_set_name
FROM information_schema.collations WHERE character_set_name IS NOT NULL
ORDER BY 1, 2`,
        ],
      };
    case "postgres":
      return {
        statements: [
          `SELECT 'owner' AS field, rolname::text AS value, '' AS parent
FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 2`,
        ],
      };
    case "mssql":
      return {
        statements: [
          target.kind === "schema"
            ? `SELECT 'owner' AS field, name AS value, '' AS parent
FROM sys.database_principals
WHERE type IN ('S', 'U', 'G', 'R') AND name NOT IN ('public', 'guest', 'sys', 'INFORMATION_SCHEMA')
ORDER BY name`
            : `SELECT 'owner' AS field, name COLLATE DATABASE_DEFAULT AS value, '' AS parent
FROM sys.server_principals WHERE type IN ('S', 'U') AND name NOT LIKE '##%'
UNION ALL
SELECT 'collation', name COLLATE DATABASE_DEFAULT, '' FROM sys.fn_helpcollations()
ORDER BY 1, 2`,
        ],
      };
  }
}

export function parseConfigValues(result: QueryResult): ConfigValues {
  const row = result.rows[0];
  if (!row) throw new Error("No se encontró la base de datos (¿la borraron?).");
  return Object.fromEntries(
    result.columns.map((c, i) => [c.name.toLowerCase(), row[i] == null ? "" : String(row[i])]),
  );
}

export function parseConfigOptions(result: QueryResult): ConfigOption[] {
  return result.rows.map((r) => ({
    field: String(r[0]),
    value: String(r[1]),
    parent: String(r[2] ?? ""),
  }));
}

/** Only what changed between `before` and `after`. */
export function buildConfigurePlan(
  conn: ConnRef,
  target: AdminTarget,
  before: ConfigValues,
  after: ConfigValues,
  /** SQL Server: close the other sessions when a change needs it. */
  opts: { force?: boolean } = {},
): AdminPlan {
  const { driver } = conn;
  const id = quoteIdentStrict(driver, target.name);
  const changed = (key: string) => (after[key] ?? "") !== (before[key] ?? "");
  const value = (key: string) => (after[key] ?? "").trim();
  const integer = (key: string, label: string, min: number) => {
    const n = Number(value(key));
    if (!value(key) || !Number.isInteger(n) || n < min) throw new Error(`${label}: número inválido`);
    return n;
  };
  const out: string[] = [];

  if (driver === "mysql") {
    if (changed("charset") || changed("collation")) {
      let sql = `ALTER DATABASE ${id} CHARACTER SET ${quoteString(value("charset"), driver)}`;
      if (value("collation")) sql += ` COLLATE ${quoteString(value("collation"), driver)}`;
      out.push(sql);
    }
    return { statements: out };
  }

  if (driver === "postgres") {
    const what = `${target.kind === "schema" ? "SCHEMA" : "DATABASE"} ${id}`;
    if (changed("connection_limit")) {
      const n = integer("connection_limit", "Límite de conexiones", -1);
      out.push(`ALTER ${what} CONNECTION LIMIT ${n};`);
    }
    if (changed("comment")) {
      const text = value("comment");
      out.push(`COMMENT ON ${what} IS ${text ? quoteString(text, driver) : "NULL"};`);
    }
    // Last: giving the object away can take away the right to alter it.
    if (changed("owner")) {
      out.push(`ALTER ${what} OWNER TO ${quoteIdentStrict(driver, value("owner"))};`);
    }
    // A single script is a single transaction.
    return { statements: out.length ? [out.join("\n")] : [] };
  }

  const changeOwner = () => {
    if (!changed("owner")) return;
    const scope = target.kind === "schema" ? "SCHEMA" : "DATABASE";
    out.push(
      `ALTER AUTHORIZATION ON ${scope}::${id} TO ${quoteIdentStrict(driver, value("owner"))};`,
    );
  };
  if (target.kind === "schema") {
    changeOwner();
    return { statements: out };
  }
  const wait = opts.force ? "ROLLBACK IMMEDIATE" : "NO_WAIT";
  // A read-only database rejects the other changes.
  if (changed("access") && value("access") === "READ_WRITE") {
    out.push(`ALTER DATABASE ${id} SET READ_WRITE WITH ${wait};`);
  }
  if (changed("collation")) {
    const collate = `ALTER DATABASE ${id} COLLATE ${bareWord(value("collation"), "Collation")};`;
    out.push(
      opts.force
        ? mssqlExclusive(target.name, collate, `ALTER DATABASE ${id} SET MULTI_USER;`)
        : collate,
    );
  }
  if (changed("recovery_model")) {
    out.push(
      `ALTER DATABASE ${id} SET RECOVERY ${bareWord(value("recovery_model"), "Recovery model")} WITH NO_WAIT;`,
    );
  }
  if (changed("compatibility_level")) {
    const n = integer("compatibility_level", "Nivel de compatibilidad", 80);
    out.push(`ALTER DATABASE ${id} SET COMPATIBILITY_LEVEL = ${n};`);
  }
  changeOwner();
  if (changed("access") && value("access") === "READ_ONLY") {
    out.push(`ALTER DATABASE ${id} SET READ_ONLY WITH ${wait};`);
  }
  return { statements: out, database: outsideDatabase(conn, target) };
}
