pub mod common;
pub mod mssql;
pub mod mysql;
mod pg_tls;
pub mod postgres;
mod tunnel;

use crate::error::{AppError, AppResult};
use crate::model::{
    ConnectionOverview, CreateIndexOptions, CreateSchemaOptions, CreateTableColumn,
    CreateTableForeignKey, CreateTableOptions, DriverKind, DropIndexOptions, DropOptions,
    PageOptions, QueryResult, RelationInfo, ResolvedConnection, SchemaInfo, TableDetails,
    TestConnectionResult,
};
use common::RowSink;

pub async fn test(conn: &ResolvedConnection) -> AppResult<TestConnectionResult> {
    match conn.driver {
        DriverKind::Postgres => postgres::test(conn).await,
        DriverKind::Mysql => mysql::test(conn).await,
        DriverKind::Mssql => mssql::test(conn).await,
    }
}

pub async fn list_schemas(conn: &ResolvedConnection) -> AppResult<Vec<SchemaInfo>> {
    match conn.driver {
        DriverKind::Postgres => postgres::list_schemas(conn).await,
        DriverKind::Mysql => mysql::list_schemas(conn).await,
        DriverKind::Mssql => mssql::list_schemas(conn).await,
    }
}

pub async fn list_relations(
    conn: &ResolvedConnection,
    schema: Option<&str>,
) -> AppResult<Vec<RelationInfo>> {
    match conn.driver {
        DriverKind::Postgres => postgres::list_relations(conn, schema).await,
        DriverKind::Mysql => mysql::list_relations(conn, schema).await,
        DriverKind::Mssql => mssql::list_relations(conn, schema).await,
    }
}

pub async fn get_connection_overview(conn: &ResolvedConnection) -> AppResult<ConnectionOverview> {
    match conn.driver {
        DriverKind::Postgres => postgres::get_connection_overview(conn).await,
        DriverKind::Mysql => mysql::get_connection_overview(conn).await,
        DriverKind::Mssql => mssql::get_connection_overview(conn).await,
    }
}

pub async fn describe_table(
    conn: &ResolvedConnection,
    schema: &str,
    name: &str,
) -> AppResult<TableDetails> {
    match conn.driver {
        DriverKind::Postgres => postgres::describe_table(conn, schema, name).await,
        DriverKind::Mysql => mysql::describe_table(conn, schema, name).await,
        DriverKind::Mssql => mssql::describe_table(conn, schema, name).await,
    }
}

/// Run an arbitrary script. `schema` overrides the default schema/database
/// for this run: `search_path` on Postgres and `USE` on MySQL. On SQL Server
/// the app's "schemas" live inside the connection's database and there's no
/// per-session default schema, so it's ignored there.
pub async fn run_query(
    conn: &ResolvedConnection,
    sql: &str,
    schema: Option<&str>,
) -> AppResult<QueryResult> {
    let schema = schema.filter(|s| !s.trim().is_empty());
    guard(async {
        match conn.driver {
            DriverKind::Postgres => postgres::run_query(conn, sql, schema).await,
            DriverKind::Mysql => mysql::run_query(conn, sql, schema).await,
            DriverKind::Mssql => mssql::run_query(conn, sql).await,
        }
    })
    .await
}

/// Turn a panic inside a driver (e.g. tiberius hits `todo!()` when a result
/// contains a `sql_variant` column) into an error, instead of leaving the
/// frontend's promise hanging forever.
async fn guard<T>(fut: impl std::future::Future<Output = AppResult<T>>) -> AppResult<T> {
    use futures::FutureExt;
    match std::panic::AssertUnwindSafe(fut).catch_unwind().await {
        Ok(result) => result,
        Err(payload) => {
            let detail = payload
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| payload.downcast_ref::<&str>().copied())
                .unwrap_or("error interno");
            Err(AppError::msg(format!(
                "El driver no pudo procesar el resultado ({detail}). \
                 Si la consulta devuelve tipos poco comunes (p. ej. sql_variant), \
                 convertilos con CAST(... AS nvarchar(max))."
            )))
        }
    }
}

/// Stream every row of `schema.name` (optionally filtered) into `sink` using a
/// single query on a single connection.
pub async fn stream_table(
    conn: &ResolvedConnection,
    schema: &str,
    name: &str,
    where_clause: Option<&str>,
    sink: &mut dyn RowSink,
) -> AppResult<()> {
    guard(async {
        match conn.driver {
            DriverKind::Postgres => {
                postgres::stream_table(conn, schema, name, where_clause, sink).await
            }
            DriverKind::Mysql => mysql::stream_table(conn, schema, name, where_clause, sink).await,
            DriverKind::Mssql => mssql::stream_table(conn, schema, name, where_clause, sink).await,
        }
    })
    .await
}

pub async fn fetch_table_data(
    conn: &ResolvedConnection,
    schema: &str,
    name: &str,
    options: &PageOptions,
) -> AppResult<QueryResult> {
    guard(async {
        match conn.driver {
            DriverKind::Postgres => postgres::fetch_table_data(conn, schema, name, options).await,
            DriverKind::Mysql => mysql::fetch_table_data(conn, schema, name, options).await,
            DriverKind::Mssql => mssql::fetch_table_data(conn, schema, name, options).await,
        }
    })
    .await
}

pub async fn create_schema(
    conn: &ResolvedConnection,
    options: &CreateSchemaOptions,
) -> AppResult<()> {
    let name = options.name.trim();
    if name.is_empty() {
        return Err(AppError::msg("El nombre no puede estar vacío"));
    }
    let sql = match conn.driver {
        DriverKind::Postgres => {
            let mut s = format!("CREATE SCHEMA {}", pg_ident(name));
            if let Some(owner) = options.owner.as_deref().filter(|s| !s.is_empty()) {
                s.push_str(&format!(" AUTHORIZATION {}", pg_ident(owner)));
            }
            s
        }
        DriverKind::Mysql => {
            let mut s = format!("CREATE DATABASE {}", my_ident(name));
            if let Some(cs) = options.charset.as_deref().filter(|s| !s.is_empty()) {
                s.push_str(&format!(" CHARACTER SET {}", quote_lit(cs)));
            }
            if let Some(co) = options.collation.as_deref().filter(|s| !s.is_empty()) {
                s.push_str(&format!(" COLLATE {}", quote_lit(co)));
            }
            s
        }
        DriverKind::Mssql => format!("CREATE SCHEMA {}", ms_ident(name)),
    };
    run_query(conn, &sql, None).await.map(|_| ())
}

pub async fn create_table(
    conn: &ResolvedConnection,
    options: &CreateTableOptions,
) -> AppResult<()> {
    if options.schema.trim().is_empty() {
        return Err(AppError::msg("Schema/Database requerido"));
    }
    if options.name.trim().is_empty() {
        return Err(AppError::msg("Nombre de tabla requerido"));
    }
    if options.columns.is_empty() {
        return Err(AppError::msg("Agregá al menos una columna"));
    }
    let sql = build_create_table_sql(
        conn.driver,
        &options.schema,
        &options.name,
        &options.columns,
        &options.foreign_keys,
    )?;
    run_query(conn, &sql, None).await.map(|_| ())?;
    for idx in options.indexes.iter() {
        create_index_inner(
            conn,
            &options.schema,
            &options.name,
            idx.name.as_deref(),
            &idx.columns,
            idx.unique,
        )
        .await?;
    }
    Ok(())
}

pub async fn create_index(
    conn: &ResolvedConnection,
    options: &CreateIndexOptions,
) -> AppResult<()> {
    create_index_inner(
        conn,
        &options.schema,
        &options.table,
        options.name.as_deref(),
        &options.columns,
        options.unique,
    )
    .await
}

async fn create_index_inner(
    conn: &ResolvedConnection,
    schema: &str,
    table: &str,
    name: Option<&str>,
    columns: &[String],
    unique: bool,
) -> AppResult<()> {
    if table.trim().is_empty() {
        return Err(AppError::msg("table requerido"));
    }
    if columns.is_empty() {
        return Err(AppError::msg("Agregá al menos una columna al índice"));
    }
    let idfn: fn(&str) -> String = match conn.driver {
        DriverKind::Postgres => pg_ident,
        DriverKind::Mysql => my_ident,
        DriverKind::Mssql => ms_ident,
    };
    let idx_name = match name.map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => idfn(n),
        None => idfn(&auto_index_name(table, columns)),
    };
    let fq_table = format!("{}.{}", idfn(schema), idfn(table));
    let cols = columns
        .iter()
        .map(|c| idfn(c))
        .collect::<Vec<_>>()
        .join(", ");
    let unique_kw = if unique { "UNIQUE " } else { "" };
    let if_not_exists = match conn.driver {
        // Only Postgres accepts IF NOT EXISTS on CREATE INDEX.
        DriverKind::Postgres => "IF NOT EXISTS ",
        _ => "",
    };
    let sql = format!(
        "CREATE {}INDEX {}{} ON {} ({})",
        unique_kw, if_not_exists, idx_name, fq_table, cols
    );
    run_query(conn, &sql, None).await.map(|_| ())
}

pub async fn drop_index(conn: &ResolvedConnection, options: &DropIndexOptions) -> AppResult<()> {
    let idfn: fn(&str) -> String = match conn.driver {
        DriverKind::Postgres => pg_ident,
        DriverKind::Mysql => my_ident,
        DriverKind::Mssql => ms_ident,
    };
    let sql = match conn.driver {
        DriverKind::Postgres => {
            let fqn = format!("{}.{}", idfn(&options.schema), idfn(&options.name));
            format!("DROP INDEX IF EXISTS {}", fqn)
        }
        DriverKind::Mysql => {
            let table = options
                .table
                .as_deref()
                .ok_or_else(|| AppError::msg("MySQL: dropIndex requiere `table`"))?;
            format!(
                "ALTER TABLE {}.{} DROP INDEX {}",
                idfn(&options.schema),
                idfn(table),
                idfn(&options.name)
            )
        }
        DriverKind::Mssql => {
            let table = options
                .table
                .as_deref()
                .ok_or_else(|| AppError::msg("SQL Server: dropIndex requiere `table`"))?;
            format!(
                "DROP INDEX {} ON {}.{}",
                idfn(&options.name),
                idfn(&options.schema),
                idfn(table)
            )
        }
    };
    run_query(conn, &sql, None).await.map(|_| ())
}

fn build_create_table_sql(
    driver: DriverKind,
    schema: &str,
    name: &str,
    columns: &[CreateTableColumn],
    foreign_keys: &[CreateTableForeignKey],
) -> AppResult<String> {
    let (ident_fn, nullable_keyword): (fn(&str) -> String, fn(bool) -> &'static str) = match driver
    {
        DriverKind::Postgres => (pg_ident, |nullable| if nullable { "" } else { "NOT NULL" }),
        DriverKind::Mysql => (my_ident, |nullable| if nullable { "" } else { "NOT NULL" }),
        // SQL Server is explicit about NULL/NOT NULL on every column.
        DriverKind::Mssql => (
            ms_ident,
            |nullable| if nullable { "NULL" } else { "NOT NULL" },
        ),
    };
    let mut col_lines = Vec::with_capacity(columns.len() + 1);
    for c in columns {
        if c.name.trim().is_empty() {
            return Err(AppError::msg("Hay una columna sin nombre"));
        }
        if c.data_type.trim().is_empty() {
            return Err(AppError::msg(format!("Falta el tipo de \"{}\"", c.name)));
        }
        let mut parts: Vec<String> = vec![ident_fn(&c.name), c.data_type.clone()];
        let nk = nullable_keyword(c.nullable);
        if !nk.is_empty() {
            parts.push(nk.to_string());
        }
        if let Some(def) = c.default.as_deref().filter(|s| !s.is_empty()) {
            parts.push(format!("DEFAULT {}", def));
        }
        col_lines.push(format!("  {}", parts.join(" ")));
    }
    let pk_cols: Vec<String> = columns
        .iter()
        .filter(|c| c.primary_key)
        .map(|c| ident_fn(&c.name))
        .collect();
    if !pk_cols.is_empty() {
        col_lines.push(format!("  PRIMARY KEY ({})", pk_cols.join(", ")));
    }
    for fk in foreign_keys {
        col_lines.push(format!("  {}", render_fk_clause(ident_fn, fk)?));
    }
    Ok(format!(
        "CREATE TABLE {}.{} (\n{}\n);",
        ident_fn(schema),
        ident_fn(name),
        col_lines.join(",\n")
    ))
}

fn render_fk_clause(ident_fn: fn(&str) -> String, fk: &CreateTableForeignKey) -> AppResult<String> {
    if fk.columns.is_empty() {
        return Err(AppError::msg("FK sin columnas locales"));
    }
    if fk.referenced_columns.len() != fk.columns.len() {
        return Err(AppError::msg(format!(
            "FK: columnas ({}) ≠ referencedColumns ({})",
            fk.columns.len(),
            fk.referenced_columns.len()
        )));
    }
    let cols = fk
        .columns
        .iter()
        .map(|c| ident_fn(c))
        .collect::<Vec<_>>()
        .join(", ");
    let ref_cols = fk
        .referenced_columns
        .iter()
        .map(|c| ident_fn(c))
        .collect::<Vec<_>>()
        .join(", ");
    let ref_table = format!(
        "{}.{}",
        ident_fn(&fk.referenced_schema),
        ident_fn(&fk.referenced_table)
    );
    let prefix = match &fk.name {
        Some(n) if !n.is_empty() => format!("CONSTRAINT {} ", ident_fn(n)),
        _ => String::new(),
    };
    let mut tail = String::new();
    if let Some(on_update) = &fk.on_update {
        if !on_update.is_empty() {
            tail.push_str(&format!(" ON UPDATE {}", on_update));
        }
    }
    if let Some(on_delete) = &fk.on_delete {
        if !on_delete.is_empty() {
            tail.push_str(&format!(" ON DELETE {}", on_delete));
        }
    }
    Ok(format!(
        "{}FOREIGN KEY ({}) REFERENCES {} ({}){}",
        prefix, cols, ref_table, ref_cols, tail
    ))
}

pub async fn drop_table(
    conn: &ResolvedConnection,
    schema: &str,
    name: &str,
    options: &DropOptions,
) -> AppResult<()> {
    let (idfn, cascade_supported): (fn(&str) -> String, bool) = match conn.driver {
        DriverKind::Postgres => (pg_ident, true),
        DriverKind::Mysql => (my_ident, false),
        DriverKind::Mssql => (ms_ident, false),
    };
    let tail = if options.cascade && cascade_supported {
        " CASCADE"
    } else {
        ""
    };
    let sql = format!(
        "DROP TABLE IF EXISTS {}.{}{}",
        idfn(schema),
        idfn(name),
        tail
    );
    run_query(conn, &sql, None).await.map(|_| ())
}

pub async fn drop_schema(
    conn: &ResolvedConnection,
    name: &str,
    options: &DropOptions,
) -> AppResult<()> {
    let sql = match conn.driver {
        DriverKind::Postgres => {
            let tail = if options.cascade { " CASCADE" } else { "" };
            format!("DROP SCHEMA IF EXISTS {}{}", pg_ident(name), tail)
        }
        DriverKind::Mysql => format!("DROP DATABASE IF EXISTS {}", my_ident(name)),
        DriverKind::Mssql => format!("DROP SCHEMA IF EXISTS {}", ms_ident(name)),
    };
    run_query(conn, &sql, None).await.map(|_| ())
}

pub async fn truncate_table(
    conn: &ResolvedConnection,
    schema: &str,
    name: &str,
    options: &DropOptions,
) -> AppResult<()> {
    let (idfn, cascade_supported): (fn(&str) -> String, bool) = match conn.driver {
        DriverKind::Postgres => (pg_ident, true),
        DriverKind::Mysql => (my_ident, false),
        DriverKind::Mssql => (ms_ident, false),
    };
    let tail = if options.cascade && cascade_supported {
        " CASCADE"
    } else {
        ""
    };
    let sql = format!("TRUNCATE TABLE {}.{}{}", idfn(schema), idfn(name), tail);
    run_query(conn, &sql, None).await.map(|_| ())
}

fn pg_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn my_ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

fn ms_ident(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

fn quote_lit(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// `idx_<table>_<cols>` capped at 60 chars, like core's `autoIndexName`
/// (MySQL rejects identifiers over 64 chars; Postgres truncates at 63).
fn auto_index_name(table: &str, columns: &[String]) -> String {
    format!("idx_{}_{}", table, columns.join("_"))
        .chars()
        .take(60)
        .collect()
}
