"use client";

import { useEffect, useState } from "react";
import type { ConnectionConfig, ConnectionOverview } from "@data-view/core";
import type { AdminAction, AdminTarget } from "../admin-sql";
import { useTransport } from "../transport-context";
import { formatBytes, formatUptime, shortServerVersion } from "../format";
import { ContextMenu } from "./ContextMenu";
import { buildDatabaseMenu } from "./database-menu";

interface Props {
  connection: ConnectionConfig;
  /** Callback when the user clicks a database in the list. */
  onSelectDatabase?: (name: string) => void;
  /** Enables the per-database administration menu. */
  onAdminAction?: (action: AdminAction, target: AdminTarget) => void;
  onCreateDatabase?: () => void;
  /** Bumped after a change on the server so the list reloads. */
  refreshToken?: number;
}

export function ConnectionOverviewPane({
  connection,
  onSelectDatabase,
  onAdminAction,
  onCreateDatabase,
  refreshToken = 0,
}: Props) {
  const transport = useTransport();
  const [data, setData] = useState<ConnectionOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    name: string;
    isSystem: boolean;
  } | null>(null);

  useEffect(() => {
    let cancel = false;
    setLoading(true);
    setError(null);
    transport
      .getConnectionOverview(connection.id)
      .then((d) => !cancel && setData(d))
      .catch((e) => !cancel && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => !cancel && setLoading(false));
    return () => {
      cancel = true;
    };
  }, [connection.id, connection.database, transport, refreshToken]);

  // The overview lists server databases on every driver (pg_database,
  // sys.databases, SHOW DATABASES).
  const dbLabel = "Database";
  // Only on MySQL is a database the same thing as the sidebar's "schema",
  // so only there can a row be opened. Postgres / SQL Server connections are
  // bound to one database: opening another one as a schema showed nothing.
  const canOpen = connection.driver === "mysql" && !!onSelectDatabase;
  const databases = data?.databases ?? [];
  const userDatabases = databases.filter((d) => !d.isSystem);
  const maxSize = databases.reduce((m, d) => Math.max(m, d.sizeBytes ?? 0), 0);

  return (
    <div className="dv-page">
      <div className="dv-page-eyebrow">
        <span>Workspace</span>
        <span className="sep">/</span>
        <span style={{ color: "var(--dv-text-dim)" }}>conexión</span>
      </div>
      <div className="dv-page-header">
        <div>
          <h1 className="dv-page-title">{connection.name}</h1>
          <div className="dv-page-subtitle" style={{ marginTop: 6 }}>
            {connection.driver} · {connection.host}:{connection.port}
            {connection.database ? ` · ${connection.database}` : ""}
          </div>
        </div>
      </div>

      {error && (
        <div className="dv-error" style={{ marginTop: 16 }}>
          {error}
        </div>
      )}

      <div className="dv-stats-grid">
        <Stat
          label="Versión"
          value={loading ? "—" : shortServerVersion(data?.serverVersion).split(",")[0] ?? "—"}
          sub={data?.currentUser ? `como ${data.currentUser}` : connection.username}
        />
        <Stat
          label={`${dbLabel}s`}
          value={loading ? "—" : String(databases.length)}
          sub={
            userDatabases.length !== databases.length
              ? `${userDatabases.length} de usuario`
              : "sin sistema"
          }
        />
        <Stat
          label="Tamaño total"
          value={loading ? "—" : formatBytes(data?.totalSizeBytes)}
          sub={
            data?.totalSizeBytes != null && databases.length > 0
              ? `${dbLabel.toLowerCase()}s sumadas`
              : "sin datos"
          }
        />
        <Stat
          label="Uptime"
          value={loading ? "—" : formatUptime(data?.uptimeSeconds)}
          sub={
            data?.activeConnections != null
              ? `${data.activeConnections}${
                  data.maxConnections ? `/${data.maxConnections}` : ""
                } sesiones`
              : "sin datos"
          }
        />
      </div>

      <div className="dv-card" style={{ marginTop: 16 }}>
        <div className="dv-card-header">
          <div>
            <div className="dv-card-title">{dbLabel}s</div>
            <div className="dv-card-sub">
              {loading
                ? "Cargando…"
                : `${databases.length} ${dbLabel.toLowerCase()}${
                    databases.length === 1 ? "" : "s"
                  } visibles${
                    canOpen
                      ? " · clic para abrir"
                      : " · para explorar otra base, creá una conexión que apunte a ella"
                  }`}
            </div>
          </div>
          {onCreateDatabase && (
            <div className="dv-card-actions">
              <button className="dv-button" onClick={onCreateDatabase}>
                Crear database
              </button>
            </div>
          )}
        </div>
        <div className="dv-card-body is-tight">
          {!loading && databases.length === 0 && !error && (
            <div className="dv-empty">Sin {dbLabel.toLowerCase()}s para mostrar.</div>
          )}
          {databases.length > 0 && (
            <div className="dv-rel-table is-db">
              <div className="dv-rel-table-head">
                <div>Nombre</div>
                <div className="is-num">Tablas</div>
                <div className="is-num">Tamaño</div>
                <div className="is-num">Distribución</div>
              </div>
              {databases.map((d) => {
                const pct =
                  maxSize > 0 && d.sizeBytes != null
                    ? Math.max(2, Math.round((d.sizeBytes / maxSize) * 100))
                    : 0;
                // Without "open" a system database has nothing to offer.
                const hasMenu = !!onAdminAction && (canOpen || !d.isSystem);
                const openMenu = (x: number, y: number) =>
                  setMenu({ x, y, name: d.name, isSystem: d.isSystem });
                const isCurrent = data?.currentDatabase === d.name;
                return (
                  <div
                    key={d.name}
                    className={`dv-rel-table-row${canOpen ? "" : " is-static"}`}
                    onClick={canOpen ? () => onSelectDatabase?.(d.name) : undefined}
                    onContextMenu={
                      hasMenu
                        ? (e) => {
                            e.preventDefault();
                            openMenu(e.clientX, e.clientY);
                          }
                        : undefined
                    }
                  >
                    <div className="dv-rel-name">
                      <span className="dv-table-row-icon">⛁</span>
                      <span style={{ fontWeight: 500 }}>{d.name}</span>
                      {isCurrent && <span className="dv-rel-kind">activa</span>}
                      {d.isSystem && <span className="dv-rel-kind">sistema</span>}
                      {d.details && (
                        <span className="dv-rel-kind" style={{ opacity: 0.7 }}>
                          {d.details}
                        </span>
                      )}
                      {hasMenu && (
                        <button
                          type="button"
                          className="dv-icon-button"
                          // Negative margin: don't make these rows taller than the rest.
                          style={{ margin: "-8px 0 -8px auto" }}
                          title="Administrar"
                          aria-label={`Administrar ${d.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            const r = e.currentTarget.getBoundingClientRect();
                            openMenu(r.left, r.bottom + 4);
                          }}
                        >
                          ⋯
                        </button>
                      )}
                    </div>
                    <div className="is-num dv-mono">
                      {d.relationCount != null ? d.relationCount.toLocaleString() : "—"}
                    </div>
                    <div className="is-num dv-mono">{formatBytes(d.sizeBytes)}</div>
                    <div className="dv-rel-bar">
                      <div style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="dv-card" style={{ marginTop: 16 }}>
        <div className="dv-card-header">
          <div>
            <div className="dv-card-title">Servidor</div>
            <div className="dv-card-sub">Detalle de la conexión activa.</div>
          </div>
        </div>
        <div className="dv-card-body">
          <dl className="dv-meta-grid">
            <Meta label="Host" value={`${connection.host}:${connection.port}`} mono />
            <Meta label="Usuario" value={data?.currentUser ?? connection.username} mono />
            <Meta
              label="Default DB"
              value={data?.currentDatabase ?? connection.database ?? "—"}
              mono
            />
            <Meta label="SSL" value={connection.ssl ? "activo" : "desactivado"} />
            <Meta
              label="Hora servidor"
              value={data?.serverTime ? new Date(data.serverTime).toLocaleString() : "—"}
            />
            <Meta
              label="Versión completa"
              value={shortServerVersion(data?.serverVersion)}
              wide
            />
          </dl>
        </div>
      </div>

      {menu && onAdminAction && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildDatabaseMenu(
            connection.driver,
            { kind: "database", name: menu.name },
            menu.isSystem,
            {
              onAction: onAdminAction,
              onOpen: canOpen ? () => onSelectDatabase?.(menu.name) : undefined,
            },
          )}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="dv-stats-cell">
      <div className="dv-stats-label">{label}</div>
      <div className="dv-stats-value">{value}</div>
      <div className="dv-stats-sub">{sub}</div>
    </div>
  );
}

function Meta({
  label,
  value,
  mono,
  wide,
}: {
  label: string;
  value: string;
  mono?: boolean;
  wide?: boolean;
}) {
  return (
    <div className={`dv-meta-cell${wide ? " is-wide" : ""}`}>
      <div className="dv-meta-label">{label}</div>
      <div className={`dv-meta-value${mono ? " dv-mono" : ""}`}>{value}</div>
    </div>
  );
}
