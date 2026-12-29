"use client";

import { fs } from "../font-scale";
import { useEffect, useId, useRef, useState } from "react";
import type { ConnectionConfig } from "@data-view/core";
import {
  buildCreateDatabaseSql,
  configOptionsPlan,
  parseConfigOptions,
  type ConfigOption,
} from "../admin-sql";
import { useTransport } from "../transport-context";

interface Props {
  connection: ConnectionConfig;
  /** Postgres / SQL Server: a schema inside the connection's database or a new
   * database on the server. On MySQL both are the same thing. */
  kind?: "schema" | "database";
  onClose: () => void;
  /** Called with the new schema/database name after a successful CREATE. */
  onCreated: (name: string) => void;
}

export function CreateDatabaseModal({
  connection,
  kind = "schema",
  onClose,
  onCreated,
}: Props) {
  const transport = useTransport();
  const [name, setName] = useState("");
  const [charset, setCharset] = useState("");
  const [collation, setCollation] = useState("");
  const [owner, setOwner] = useState("");
  const [encoding, setEncoding] = useState("");
  const [template, setTemplate] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<ConfigOption[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  const isMysql = connection.driver === "mysql";
  const isPostgres = connection.driver === "postgres";
  const what = isMysql ? "database" : kind;
  const isServerDatabase = !isMysql && kind === "database";

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Suggestions (owners, charsets, collations) read from the server. Optional:
  // without them the fields are still plain text inputs.
  const optionsKind = isMysql || isServerDatabase ? "database" : "schema";
  useEffect(() => {
    let cancel = false;
    const plan = configOptionsPlan(connection.driver, { kind: optionsKind, name: "" });
    transport
      .runQuery(connection.id, plan.statements[0]!, { database: plan.database })
      .then((r) => !cancel && setOptions(parseConfigOptions(r)))
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, [transport, connection.id, connection.driver, optionsKind]);
  const suggest = (field: string, parent = "") =>
    options
      .filter((o) => o.field === field && (!parent || o.parent === parent))
      .map((o) => o.value);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, running]);

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("El nombre es obligatorio");
      return;
    }
    setRunning(true);
    setError(null);
    try {
      if (isServerDatabase) {
        const sql = buildCreateDatabaseSql(isPostgres ? "postgres" : "mssql", {
          name: trimmed,
          owner: owner.trim(),
          encoding: encoding.trim(),
          template: template.trim(),
          collation: collation.trim(),
        });
        await transport.runQuery(connection.id, sql, { noTimeout: true });
        onCreated(trimmed);
        return;
      }
      await transport.createSchema(connection.id, {
        name: trimmed,
        charset: isMysql ? charset.trim() || undefined : undefined,
        collation: isMysql ? collation.trim() || undefined : undefined,
        owner: isPostgres ? owner.trim() || undefined : undefined,
      });
      onCreated(trimmed);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div
      className="dv-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div
        className="dv-modal"
        style={{ width: 420 }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2>{`Crear ${what}`}</h2>
        <div
          style={{
            fontSize: fs(12),
            color: "var(--dv-text-dim)",
            marginTop: -10,
            marginBottom: 16,
          }}
        >
          {connection.name} · {connection.driver} · {connection.host}
        </div>

        <div style={{ display: "grid", gap: 12 }}>
          <label style={{ display: "grid", gap: 4, fontSize: fs(12) }}>
            <span>Nombre del {what}</span>
            <input
              ref={inputRef}
              type="text"
              className="dv-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submit();
                }
              }}
              placeholder="mi_base"
              disabled={running}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          {isMysql && (
            <>
              <OptionalText
                label="Character set (opcional)"
                value={charset}
                onChange={setCharset}
                placeholder="utf8mb4"
                disabled={running}
                suggestions={suggest("charset")}
              />
              <OptionalText
                label="Collation (opcional)"
                value={collation}
                onChange={setCollation}
                placeholder="utf8mb4_unicode_ci"
                disabled={running}
                suggestions={suggest("collation", charset.trim())}
              />
            </>
          )}

          {isPostgres && (
            <OptionalText
              label="Owner (opcional)"
              value={owner}
              onChange={setOwner}
              placeholder="postgres"
              disabled={running}
              suggestions={suggest("owner")}
            />
          )}

          {isPostgres && isServerDatabase && (
            <>
              <OptionalText
                label="Encoding (opcional)"
                value={encoding}
                onChange={setEncoding}
                placeholder="UTF8"
                disabled={running}
              />
              <OptionalText
                label="Template (opcional) — copia el contenido de otra base"
                value={template}
                onChange={setTemplate}
                placeholder="template1"
                disabled={running}
              />
            </>
          )}

          {!isPostgres && isServerDatabase && (
            <OptionalText
              label="Collation (opcional)"
              value={collation}
              onChange={setCollation}
              placeholder="Latin1_General_100_CI_AS_SC_UTF8"
              disabled={running}
              suggestions={suggest("collation")}
            />
          )}
        </div>

        {error && (
          <div className="dv-error" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}

        <div className="dv-modal-actions">
          <button
            type="button"
            className="dv-button"
            onClick={onClose}
            disabled={running}
          >
            Cancelar
          </button>
          <button
            type="button"
            className="dv-button is-primary"
            onClick={submit}
            disabled={running || !name.trim()}
          >
            {running ? "Creando…" : "Crear"}
          </button>
        </div>
      </div>
    </div>
  );
}

function OptionalText({
  label,
  value,
  onChange,
  placeholder,
  disabled,
  suggestions = [],
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  disabled: boolean;
  suggestions?: string[];
}) {
  const listId = useId();
  return (
    <label style={{ display: "grid", gap: 4, fontSize: fs(12) }}>
      <span>{label}</span>
      <input
        type="text"
        className="dv-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        list={suggestions.length > 0 ? listId : undefined}
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
      )}
    </label>
  );
}
