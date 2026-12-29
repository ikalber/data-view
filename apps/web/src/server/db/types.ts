import type {
  ColumnInfo,
  ConnectionConfig,
  ConnectionOverview,
  CreateIndexOptions,
  CreateSchemaOptions,
  CreateTableOptions,
  DropIndexOptions,
  DropOptions,
  PageOptions,
  QueryResult,
  QueryResultColumn,
  RelationInfo,
  RunQueryOptions,
  SchemaInfo,
  SshSecrets,
  TableDetails,
  TestConnectionResult,
} from "@data-view/core";
import { CA_CERTIFICATE_OPTION, VERIFY_CERTIFICATE_OPTION } from "@data-view/core";
import { rootCertificates } from "node:tls";

/** Server-side connection that includes the decrypted password. */
export interface ResolvedConnection extends ConnectionConfig {
  password: string;
  sshSecrets?: SshSecrets;
}

export function verifiesCertificate(c: ResolvedConnection): boolean {
  return c.options?.[VERIFY_CERTIFICATE_OPTION] === "true";
}

/** Certificate authorities to trust: undefined means Node's own list, which a
 * custom one is added to. */
export function trustedCas(c: ResolvedConnection): string[] | undefined {
  const pem = c.options?.[CA_CERTIFICATE_OPTION]?.trim();
  if (!pem || !verifiesCertificate(c)) return undefined;
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error(
      "El certificado de la CA no es válido: tiene que estar en formato PEM (-----BEGIN CERTIFICATE-----).",
    );
  }
  return [...rootCertificates, pem];
}

/** Node reports a host with several addresses (localhost → ::1, 127.0.0.1)
 * that refuses the connection as an AggregateError with an empty message. */
export function errorText(e: unknown): string {
  if (e instanceof AggregateError && !e.message) {
    return e.errors.map(errorText).join(" · ");
  }
  if (!(e instanceof Error)) return String(e);
  return e.message || (e as Error & { code?: string }).code || e.name;
}

export interface TableBatch {
  columns: QueryResultColumn[];
  rows: QueryResult["rows"];
}

export interface IterateTableOptions {
  schema: string;
  name: string;
  where?: string;
  /** Rows per chunk. Defaults driver-specific. */
  batchSize?: number;
}

export interface DriverAdapter {
  testConnection(conn: ResolvedConnection): Promise<TestConnectionResult>;
  listSchemas(conn: ResolvedConnection): Promise<SchemaInfo[]>;
  listRelations(conn: ResolvedConnection, schema?: string): Promise<RelationInfo[]>;
  getConnectionOverview(conn: ResolvedConnection): Promise<ConnectionOverview>;
  describeTable(conn: ResolvedConnection, schema: string, name: string): Promise<TableDetails>;
  runQuery(
    conn: ResolvedConnection,
    sql: string,
    options?: RunQueryOptions,
  ): Promise<QueryResult>;
  fetchTableData(
    conn: ResolvedConnection,
    schema: string,
    name: string,
    options?: PageOptions,
  ): Promise<QueryResult>;

  /**
   * Iterate every row of a table in chunks. The async generator MUST keep the
   * connection open until the caller stops consuming, so callers should always
   * drain the iterator (`for await … of`) and break on errors.
   *
   * The first yielded batch carries the canonical column list; subsequent
   * batches may omit / reuse it (callers should rely on the first).
   */
  iterateTable(
    conn: ResolvedConnection,
    opts: IterateTableOptions,
  ): AsyncIterable<TableBatch>;

  /**
   * Render a `CREATE TABLE` statement for the given table using the driver's
   * native dialect. Includes columns, NULL/NOT NULL, defaults, and the PRIMARY
   * KEY constraint. Foreign keys and indexes are intentionally omitted —
   * adding them needs the schema for *other* tables to already exist.
   */
  generateCreateTableSql(
    conn: ResolvedConnection,
    schema: string,
    name: string,
    columns: ColumnInfo[],
  ): string;

  createSchema(conn: ResolvedConnection, options: CreateSchemaOptions): Promise<void>;
  createTable(conn: ResolvedConnection, options: CreateTableOptions): Promise<void>;
  dropTable(
    conn: ResolvedConnection,
    schema: string,
    name: string,
    options?: DropOptions,
  ): Promise<void>;
  dropSchema(
    conn: ResolvedConnection,
    name: string,
    options?: DropOptions,
  ): Promise<void>;
  truncateTable(
    conn: ResolvedConnection,
    schema: string,
    name: string,
    options?: DropOptions,
  ): Promise<void>;
  createIndex(conn: ResolvedConnection, options: CreateIndexOptions): Promise<void>;
  dropIndex(conn: ResolvedConnection, options: DropIndexOptions): Promise<void>;
}
