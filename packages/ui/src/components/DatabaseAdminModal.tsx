"use client";

import { fs } from "../font-scale";
import { useEffect, useMemo, useState } from "react";
import type { ConnectionConfig } from "@data-view/core";
import { useTransport } from "../transport-context";
import {
  buildConfigurePlan,
  buildDropPlan,
  buildDropTablesPlan,
  buildMaintenancePlan,
  buildRenamePlan,
  buildTruncateAllPlan,
  configFields,
  configNeedsExclusive,
  configOptionsPlan,
  configValuesPlan,
  isConnectionDatabase,
  listRelationsPlan,
  maintenanceDatabase,
  maintenanceError,
  parseConfigOptions,
  parseConfigValues,
  parseRelations,
  type AdminAction,
  type AdminPlan,
  type AdminRelation,
  type AdminTarget,
  type ConfigOption,
  type ConfigValues,
} from "../admin-sql";
import { ConfirmDialog } from "./ConfirmDialog";

interface Props {
  connection: ConnectionConfig;
  action: AdminAction;
  target: AdminTarget;
  onClose: () => void;
  /** Called after success. `newName` is set for renames. */
  onDone: (newName?: string) => void | Promise<void>;
}

const NEEDS_TABLES: AdminAction[] = ["analyze", "optimize", "truncate-all", "drop-tables"];

const TITLES: Record<AdminAction, string> = {
  configure: "Configurar",
  rename: "Renombrar",
  analyze: "Actualizar estadísticas de",
  optimize: "Optimizar tablas de",
  "truncate-all": "Vaciar todas las tablas de",
  "drop-tables": "Eliminar todas las tablas de",
  drop: "Eliminar",
};

const CONFIRM_LABELS: Record<AdminAction, string> = {
  configure: "Guardar",
  rename: "Renombrar",
  analyze: "Actualizar",
  optimize: "Optimizar",
  "truncate-all": "Vaciar tablas",
  "drop-tables": "Eliminar tablas",
  drop: "Eliminar",
};

export function DatabaseAdminModal({ connection, action, target, onClose, onDone }: Props) {
  const transport = useTransport();
  const { driver } = connection;
  const [relations, setRelations] = useState<AdminRelation[] | null>(null);
  const [before, setBefore] = useState<ConfigValues | null>(null);
  const [values, setValues] = useState<ConfigValues>({});
  const [options, setOptions] = useState<ConfigOption[]>([]);
  const [newName, setNewName] = useState(target.name);
  const [views, setViews] = useState(false);
  const [cascade, setCascade] = useState(false);
  const [force, setForce] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const needsTables = NEEDS_TABLES.includes(action);
  const isOwnDatabase = isConnectionDatabase(connection, target);

  useEffect(() => {
    let cancel = false;
    const run = (plan: AdminPlan) =>
      transport.runQuery(connection.id, plan.statements[0]!, { database: plan.database });
    async function load() {
      if (needsTables) {
        const list = parseRelations(await run(listRelationsPlan(driver, target)));
        if (!cancel) setRelations(list);
      } else if (action === "configure") {
        const [current, opts] = await Promise.all([
          run(configValuesPlan(driver, target)).then(parseConfigValues),
          run(configOptionsPlan(driver, target)).then(parseConfigOptions),
        ]);
        if (cancel) return;
        setBefore(current);
        setValues(current);
        setOptions(opts);
      }
    }
    load().catch((e) => !cancel && setLoadError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancel = true;
    };
  }, [transport, connection.id, driver, action, target, needsTables]);

  // Builders throw on invalid input (e.g. a non-numeric limit).
  const { plan, planError } = useMemo((): { plan: AdminPlan | null; planError: string | null } => {
    try {
      const rels = relations ?? [];
      switch (action) {
        case "analyze":
        case "optimize":
          return { plan: buildMaintenancePlan(driver, target, rels, action), planError: null };
        case "truncate-all":
          return { plan: buildTruncateAllPlan(driver, target, rels, { cascade }), planError: null };
        case "drop-tables":
          return {
            plan: buildDropTablesPlan(driver, target, rels, { views, cascade }),
            planError: null,
          };
        case "drop":
          return {
            plan: buildDropPlan(connection, target, { force, contents: cascade }),
            planError: null,
          };
        case "rename": {
          const name = newName.trim();
          if (!name || name === target.name) return { plan: null, planError: null };
          return { plan: buildRenamePlan(connection, target, name, { force }), planError: null };
        }
        case "configure":
          return {
            plan: before ? buildConfigurePlan(connection, target, before, values, { force }) : null,
            planError: null,
          };
      }
    } catch (e) {
      return { plan: null, planError: e instanceof Error ? e.message : String(e) };
    }
  }, [action, before, cascade, connection, driver, force, newName, relations, target, values, views]);

  async function execute() {
    if (!plan) return;
    let done = 0;
    try {
      for (const sql of plan.statements) {
        const result = await transport.runQuery(connection.id, sql, {
          database: plan.database,
          // These go through whole tables; the rest is quick or stuck.
          noTimeout: needsTables,
        });
        const failed = maintenanceError(result);
        if (failed) throw new Error(failed);
        done += 1;
      }
    } catch (e) {
      if (action !== "configure" || done === 0) throw e;
      // Some changes are already in: compare against what the server has now,
      // so retrying only sends the ones that are missing.
      const current = configValuesPlan(driver, target);
      await transport
        .runQuery(connection.id, current.statements[0]!, { database: current.database })
        .then((r) => setBefore(parseConfigValues(r)))
        .catch(() => undefined);
      throw new Error(
        `Se aplicaron ${done} de ${plan.statements.length} cambios. Falló el siguiente: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
    await onDone(action === "rename" ? newName.trim() : undefined);
  }

  const tableCount = relations?.filter((r) => r.kind === "table").length ?? 0;
  const viewCount = (relations?.length ?? 0) - tableCount;
  const destructive = action === "drop" || action === "drop-tables" || action === "truncate-all";
  const sessionsToggle = target.kind === "database" && driver !== "mysql";
  const loading = !loadError && ((needsTables && !relations) || (action === "configure" && !before));

  return (
    <ConfirmDialog
      title={`${TITLES[action]} ${
        action === "configure" || action === "rename" || action === "drop" ? `${target.kind} ` : ""
      }${target.name}`}
      message={describe()}
      confirmText={destructive ? target.name : undefined}
      confirmLabel={CONFIRM_LABELS[action]}
      destructive={destructive}
      confirmDisabled={loading || !!loadError || !plan || plan.statements.length === 0}
      onCancel={onClose}
      onConfirm={execute}
    >
      <div style={{ display: "grid", gap: 12, marginBottom: 14 }}>
        {loading && <div style={{ fontSize: fs(13), color: "var(--dv-text-dim)" }}>Cargando…</div>}
        {(loadError || planError) && <div className="dv-error">{loadError ?? planError}</div>}

        {action === "rename" && (
          <label style={{ display: "grid", gap: 4, fontSize: fs(12) }}>
            <span>Nombre nuevo</span>
            <input
              className="dv-input"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              autoFocus
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        )}

        {action === "configure" && before && renderConfigFields()}

        {action === "drop-tables" && viewCount > 0 && (
          <Check
            label={`Eliminar también las views (${viewCount})`}
            checked={views}
            onChange={setViews}
          />
        )}
        {(action === "drop-tables" || action === "truncate-all") && driver === "postgres" && (
          <Check
            label="CASCADE"
            checked={cascade}
            onChange={setCascade}
            hint={
              action === "drop-tables"
                ? "Borra también lo que dependa de estas tablas (views, foreign keys), aunque esté en otro schema."
                : "Vacía también las tablas de otros schemas que las referencien por foreign key."
            }
          />
        )}
        {action === "drop-tables" && driver === "mssql" && target.kind === "schema" && (
          <Check
            label="Eliminar foreign keys externas"
            checked={cascade}
            onChange={setCascade}
            hint="Borra las foreign keys de otros schemas que apunten a estas tablas."
          />
        )}
        {action === "drop" && target.kind === "schema" && (
          <Check
            label={driver === "postgres" ? "CASCADE" : "Eliminar también sus tablas y views"}
            checked={cascade}
            onChange={setCascade}
            hint={
              driver === "postgres"
                ? "Borra también su contenido y todo lo que dependa de él. Sin esto, solo se borra si está vacío."
                : "Sin esto, solo se borra si está vacío."
            }
          />
        )}
        {((sessionsToggle && (action === "drop" || action === "rename")) ||
          (action === "configure" &&
            before &&
            configNeedsExclusive(driver, target, before, values))) && (
          <Check
            label="Cerrar las conexiones activas"
            checked={force}
            onChange={setForce}
            hint="Si alguien está conectado a la base, el servidor rechaza la operación."
          />
        )}

        {plan && plan.statements.length > 0 && (
          <details style={{ fontSize: fs(12) }}>
            <summary style={{ cursor: "pointer", color: "var(--dv-text-dim)" }}>
              Ver SQL{plan.database ? ` (se ejecuta en ${plan.database})` : ""}
            </summary>
            <pre
              className="dv-mono"
              style={{
                margin: "8px 0 0",
                padding: 10,
                maxHeight: 200,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                background: "var(--dv-panel-2)",
                borderRadius: 4,
              }}
            >
              {plan.statements.join("\n\n")}
            </pre>
          </details>
        )}
      </div>
    </ConfirmDialog>
  );

  function describe(): React.ReactNode {
    const count = `${tableCount} ${tableCount === 1 ? "tabla" : "tablas"}`;
    const empty = relations && tableCount === 0 && (action !== "drop-tables" || viewCount === 0);
    if (needsTables && !relations) return null;
    if (empty) return "No hay tablas.";
    switch (action) {
      case "drop":
        return (
          <>
            Esto borra <code>{target.name}</code>
            {target.kind === "database" && (
              <>
                {" "}
                con <strong>todo su contenido</strong>
              </>
            )}
            . La acción no se puede deshacer.
            {isOwnDatabase && (
              <div style={{ marginTop: 8 }}>
                Es la base configurada en esta conexión: después de borrarla, la conexión va a{" "}
                {maintenanceDatabase(driver) ? (
                  <>
                    apuntar a <code>{maintenanceDatabase(driver)}</code>.
                  </>
                ) : (
                  "quedar sin base por defecto."
                )}
              </div>
            )}
          </>
        );
      case "drop-tables":
        return (
          <>
            Esto borra <strong>{count} y todos sus datos</strong>. El {target.kind} queda creado. La
            acción no se puede deshacer.
            {driver === "mysql" && (
              <div style={{ marginTop: 8 }}>
                Las foreign keys de otras bases que apunten a estas tablas no se verifican.
              </div>
            )}
          </>
        );
      case "truncate-all":
        return (
          <>
            Esto borra <strong>todas las filas de {count}</strong> y reinicia los autoincrementales.
            La estructura se mantiene. La acción no se puede deshacer.
          </>
        );
      case "analyze":
        return `Recalcula las estadísticas que usa el planificador de consultas (${count}).`;
      case "optimize":
        return `Recupera espacio y reorganiza ${count}. En tablas grandes puede tardar y bloquear escrituras.`;
      case "rename":
        return isOwnDatabase
          ? "Es la base configurada en esta conexión: la conexión se actualiza con el nombre nuevo."
          : null;
      case "configure":
        return null;
    }
  }

  function renderConfigFields() {
    return configFields(driver, target).map((f) => {
      const value = values[f.key] ?? "";
      const set = (next: string) =>
        setValues((prev) => {
          const out = { ...prev, [f.key]: next };
          // A collation belongs to one charset: fall back to its default.
          for (const other of configFields(driver, target)) {
            if (other.dependsOn === f.key) out[other.key] = "";
          }
          return out;
        });
      const choices =
        f.options ??
        options
          .filter((o) => o.field === f.key && (!f.dependsOn || o.parent === values[f.dependsOn]))
          .map((o) => ({ value: o.value, label: o.value }));
      return (
        <label key={f.key} style={{ display: "grid", gap: 4, fontSize: fs(12) }}>
          <span>{f.label}</span>
          {f.input === "select" ? (
            <select className="dv-select" value={value} onChange={(e) => set(e.target.value)}>
              {/* Keeps the current value selectable even if it isn't listed. */}
              {!choices.some((c) => c.value === value) && (
                <option value={value}>{value || "(por defecto)"}</option>
              )}
              {choices.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="dv-input"
              type={f.input === "number" ? "number" : "text"}
              value={value}
              disabled={f.input === "readonly"}
              style={f.input === "readonly" ? { opacity: 0.6 } : undefined}
              onChange={(e) => set(e.target.value)}
            />
          )}
          {f.hint && <span style={{ color: "var(--dv-text-dim)" }}>{f.hint}</span>}
        </label>
      );
    });
  }
}

function Check({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: fs(12) }}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ marginTop: 2 }}
      />
      <span>
        <span style={{ fontWeight: 500 }}>{label}</span>
        {hint && <div style={{ color: "var(--dv-text-dim)", marginTop: 2 }}>{hint}</div>}
      </span>
    </label>
  );
}
