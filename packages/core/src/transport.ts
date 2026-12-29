import type {
  ConnectionConfig,
  ConnectionInput,
  ConnectionOverview,
  Folder,
  FolderInput,
  PageOptions,
  QueryResult,
  RelationInfo,
  SchemaInfo,
  TableDetails,
  Tag,
  TagInput,
  TestConnectionResult,
} from "./types";
import type {
  ExportDatabaseOptions,
  ExportDatabaseResult,
  ExportTableOptions,
  ExportTableResult,
} from "./export";

/**
 * Transport is the boundary between UI and the host environment.
 *
 *  - In the web app, it speaks fetch() against Next.js route handlers.
 *  - In the desktop app, it speaks `invoke()` against Tauri commands.
 *
 * Keep this interface narrow: every UI feature must go through it.
 */
export interface Transport {
  listConnections(): Promise<ConnectionConfig[]>;
  getConnection(id: string): Promise<ConnectionConfig>;
  saveConnection(input: ConnectionInput): Promise<ConnectionConfig>;
  deleteConnection(id: string): Promise<void>;
  testConnection(input: ConnectionInput): Promise<TestConnectionResult>;

  listFolders(): Promise<Folder[]>;
  saveFolder(input: FolderInput): Promise<Folder>;
  deleteFolder(id: string): Promise<void>;

  listTags(): Promise<Tag[]>;
  saveTag(input: TagInput): Promise<Tag>;
  deleteTag(id: string): Promise<void>;

  listSchemas(connectionId: string): Promise<SchemaInfo[]>;
  listRelations(connectionId: string, schema?: string): Promise<RelationInfo[]>;
  /** Server-wide snapshot for the "no schema selected" landing view. */
  getConnectionOverview(connectionId: string): Promise<ConnectionOverview>;
  describeTable(connectionId: string, schema: string, name: string): Promise<TableDetails>;

  runQuery(
    connectionId: string,
    sql: string,
    options?: RunQueryOptions,
  ): Promise<QueryResult>;
  fetchTableData(
    connectionId: string,
    schema: string,
    name: string,
    options?: PageOptions,
  ): Promise<QueryResult>;

  /**
   * Stream a whole table to disk (desktop) or to the browser as a download
   * (web). Returns stats so the UI can render "X rows · Y MB" feedback.
   */
  exportTable(
    connectionId: string,
    schema: string,
    name: string,
    options: ExportTableOptions,
  ): Promise<ExportTableResult>;

  /**
   * Dump multiple schemas to a single .sql file. Always emits SQL — other
   * formats don't roundtrip schema reliably across drivers.
   */
  exportDatabase(
    connectionId: string,
    options: ExportDatabaseOptions,
  ): Promise<ExportDatabaseResult>;

  /**
   * Create whatever the sidebar lists under "schema" for this driver:
   *  - Postgres / SQL Server → `CREATE SCHEMA …` inside the active database.
   *  - MySQL/MariaDB → `CREATE DATABASE …` (schema and database are aliases).
   * The newly created item shows up in `listSchemas` after a refresh.
   */
  createSchema(
    connectionId: string,
    options: CreateSchemaOptions,
  ): Promise<void>;

  /** Create a table inside an existing schema/database. */
  createTable(
    connectionId: string,
    options: CreateTableOptions,
  ): Promise<void>;

  /** Drop a table. `cascade` only honored by Postgres. */
  dropTable(
    connectionId: string,
    schema: string,
    name: string,
    options?: DropOptions,
  ): Promise<void>;

  /** Drop a schema (PG/MSSQL) or database (MySQL). `cascade` PG-only. */
  dropSchema(
    connectionId: string,
    name: string,
    options?: DropOptions,
  ): Promise<void>;

  /** Empty a table preserving its structure. `cascade` PG-only. */
  truncateTable(
    connectionId: string,
    schema: string,
    name: string,
    options?: DropOptions,
  ): Promise<void>;

  /** Create a secondary index on an existing table. */
  createIndex(
    connectionId: string,
    options: CreateIndexOptions,
  ): Promise<void>;

  /** Drop a secondary index. */
  dropIndex(
    connectionId: string,
    options: DropIndexOptions,
  ): Promise<void>;

  /**
   * Optional: save text the UI already has in memory (e.g. "export visible
   * rows") through a native "save as" dialog. Resolves to the saved path, or
   * null if the user cancelled. Hosts without it (the web) fall back to a
   * browser download; desktop webviews don't reliably handle those.
   */
  saveTextFile?(
    suggestedName: string,
    contents: string,
    mime: string,
  ): Promise<string | null>;
}

export interface DropOptions {
  /** Postgres: include CASCADE in the statement so dependents (views, FKs)
   * are dropped/truncated too. Ignored on MySQL and SQL Server, which don't
   * accept CASCADE on DROP TABLE / TRUNCATE. */
  cascade?: boolean;
}

export interface CreateSchemaOptions {
  name: string;
  /** MySQL only — default character set. */
  charset?: string;
  /** MySQL / SQL Server — default collation. */
  collation?: string;
  /** Postgres only — owner role for the new schema. */
  owner?: string;
}

export interface CreateTableColumn {
  name: string;
  /** Raw SQL type expression as the user typed it (e.g. `varchar(255)`,
   * `int identity(1,1)`). Driver-specific — no validation here. */
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  /** Raw default expression placed verbatim after `DEFAULT`. */
  default?: string | null;
}

export interface CreateTableForeignKey {
  /** Optional explicit constraint name. When omitted the driver picks one. */
  name?: string;
  /** Columns of the new table that point to the referenced table. */
  columns: string[];
  /** Schema of the referenced table. */
  referencedSchema: string;
  /** Referenced table name. */
  referencedTable: string;
  /** Column(s) on the referenced table — must match `columns.length`. */
  referencedColumns: string[];
  /** `RESTRICT` | `CASCADE` | `SET NULL` | `SET DEFAULT` | `NO ACTION`. */
  onUpdate?: string;
  onDelete?: string;
}

export interface CreateTableIndex {
  /** Optional explicit index name. When omitted the driver auto-generates one. */
  name?: string;
  columns: string[];
  unique?: boolean;
}

export interface CreateTableOptions {
  schema: string;
  name: string;
  columns: CreateTableColumn[];
  /** Foreign-key constraints emitted inline in the CREATE TABLE statement. */
  foreignKeys?: CreateTableForeignKey[];
  /** Secondary indexes created with separate CREATE INDEX statements right
   * after the table itself. */
  indexes?: CreateTableIndex[];
}

export interface CreateIndexOptions {
  schema: string;
  table: string;
  name?: string;
  columns: string[];
  unique?: boolean;
}

export interface DropIndexOptions {
  schema: string;
  /** Table the index belongs to. Needed by MySQL (`ALTER TABLE … DROP INDEX`)
   * but ignored by Postgres / SQL Server which use a global namespace. */
  table?: string;
  name: string;
}

export interface RunQueryOptions {
  /** Run the query against this schema. The adapter handles it
   * driver-specifically: `USE` in MySQL (schema = database), `search_path` in
   * Postgres. Ignored on SQL Server, where the app's "schema" lives inside the
   * connection's database and there's no per-session default schema. */
  schema?: string;
  /** Connect to this server database instead of the one saved in the
   * connection. Needed for administration on Postgres / SQL Server, where a
   * session is bound to one database: working inside another one, or
   * dropping/renaming the connection's own (which must run from elsewhere). */
  database?: string;
  /** Don't cut the query off after a minute (the web drivers' default):
   * VACUUM, OPTIMIZE or index rebuilds on big tables take longer. */
  noTimeout?: boolean;
  params?: unknown[];
}

export class TransportError extends Error {
  constructor(
    message: string,
    readonly code: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "TransportError";
  }
}
