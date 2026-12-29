"use client";

import { fs } from "../font-scale";
import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import {
  CA_CERTIFICATE_OPTION,
  defaultPort,
  driverLabel,
  SSH_OPTIONS,
  trimConnectionInput,
  usesSshTunnel,
  validateSshOptions,
  VERIFY_CERTIFICATE_OPTION,
  type ConnectionInput,
  type DatabaseDriver,
  type Folder,
  type SshSecrets,
  type Tag,
  type TestConnectionResult,
} from "@data-view/core";
import { useTransport } from "../transport-context";

interface Props {
  folders: Folder[];
  tags: Tag[];
  initial?: Partial<ConnectionInput> & {
    id?: string;
    folderId?: string | null;
    tagIds?: string[];
  };
  onCancel: () => void;
  onSaved: (id: string) => void;
}

const DRIVERS: DatabaseDriver[] = ["postgres", "mysql", "mssql"];

/** Port to show after switching driver: follow the new driver's default
 * unless the user had typed a custom port (e.g. a Docker-mapped 15432). */
export function portAfterDriverChange(
  prevDriver: DatabaseDriver,
  nextDriver: DatabaseDriver,
  port: number,
): number {
  if (!Number.isInteger(port) || port <= 0 || port === defaultPort(prevDriver)) {
    return defaultPort(nextDriver);
  }
  return port;
}

/** Spanish error for the fields we can check client-side, or null. */
export function validateConnectionInput(form: ConnectionInput): string | null {
  if (!form.name.trim()) return "El nombre es obligatorio.";
  if (!form.host.trim()) return "El host es obligatorio.";
  if (!Number.isInteger(form.port) || form.port < 1 || form.port > 65535) {
    return "El puerto tiene que ser un número entre 1 y 65535.";
  }
  return validateSshOptions(form.options);
}

export function ConnectionForm({ folders, tags, initial, onCancel, onSaved }: Props) {
  const transport = useTransport();
  const [form, setForm] = useState<ConnectionInput>({
    name: initial?.name ?? "Nueva conexión",
    driver: initial?.driver ?? "postgres",
    host: initial?.host ?? "localhost",
    port: initial?.port ?? defaultPort(initial?.driver ?? "postgres"),
    database: initial?.database ?? "",
    username: initial?.username ?? "",
    password: initial?.password ?? "",
    ssl: initial?.ssl ?? false,
    options: initial?.options ?? {},
    folderId: initial?.folderId ?? null,
    tagIds: initial?.tagIds ?? [],
    id: initial?.id,
  });
  const [test, setTest] = useState<TestConnectionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped on every edit so a "Probar" still in flight doesn't report its
  // result for a config the user has since changed.
  const testSeqRef = useRef(0);

  // Changes build on the current state, not on the last render: a certificate
  // or key read from a file arrives later, when other fields may have changed.
  function change(next: (f: ConnectionInput) => Partial<ConnectionInput>) {
    setForm((f) => ({ ...f, ...next(f) }));
    testSeqRef.current += 1;
    setTest(null);
  }

  function update<K extends keyof ConnectionInput>(key: K, value: ConnectionInput[K]) {
    change(() => ({ [key]: value }));
  }

  /** Set or (with undefined) remove driver options. */
  function updateOptions(changes: Record<string, string | undefined>) {
    change((f) => {
      const options = { ...f.options };
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete options[key];
        else options[key] = value;
      }
      return { options };
    });
  }

  function updateSshSecret(key: keyof SshSecrets, value: string) {
    change((f) => ({ sshSecrets: { ...f.sshSecrets, [key]: value } }));
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  function toggleTag(id: string) {
    setForm((f) => {
      const current = f.tagIds ?? [];
      const next = current.includes(id)
        ? current.filter((t) => t !== id)
        : [...current, id];
      return { ...f, tagIds: next };
    });
  }

  /** The user trusts the SSH server's fingerprint: keep it and test again. */
  function acceptHostKey(fingerprint: string) {
    const next = {
      ...form,
      options: { ...form.options, [SSH_OPTIONS.hostKey]: fingerprint },
    };
    setForm(next);
    void handleTest(next);
  }

  async function handleTest(form: ConnectionInput) {
    const invalid = validateConnectionInput(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    const seq = ++testSeqRef.current;
    try {
      const res = await transport.testConnection(trimConnectionInput(form));
      if (seq === testSeqRef.current) setTest(res);
    } catch (e) {
      if (seq === testSeqRef.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    const invalid = validateConnectionInput(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (usesSshTunnel(form.options) && !form.options?.[SSH_OPTIONS.hostKey]) {
        // Without an accepted fingerprint the saved connection couldn't be
        // used. An unreachable server doesn't prevent saving, though.
        const res = await transport.testConnection(trimConnectionInput(form)).catch(() => null);
        if (res?.sshHostKey) {
          setTest(res);
          return;
        }
      }
      const saved = await transport.saveConnection(trimConnectionInput(form));
      onSaved(saved.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const options = form.options ?? {};
  const ssh = usesSshTunnel(options);
  const sshKeyAuth = options[SSH_OPTIONS.auth] === "key";
  const hadSsh = usesSshTunnel(initial?.options);
  const selectedTagIds = new Set(form.tagIds ?? []);

  return (
    <div className="dv-modal-backdrop" role="dialog" aria-modal>
      <div className="dv-modal">
        <h2>{initial?.id ? "Editar conexión" : "Nueva conexión"}</h2>

        <div className="dv-form-row">
          <label>Nombre</label>
          <input
            className="dv-input"
            value={form.name}
            onChange={(e) => update("name", e.target.value)}
          />
        </div>
        <div className="dv-form-row">
          <label>Motor</label>
          <select
            className="dv-select"
            value={form.driver}
            onChange={(e) => {
              const driver = e.target.value as DatabaseDriver;
              setForm((f) => ({
                ...f,
                driver,
                port: portAfterDriverChange(f.driver, driver, f.port),
              }));
              testSeqRef.current += 1;
              setTest(null);
            }}
          >
            {DRIVERS.map((d) => (
              <option key={d} value={d}>
                {driverLabel(d)}
              </option>
            ))}
          </select>
        </div>
        <div className="dv-form-row">
          <label>Host</label>
          <input
            className="dv-input"
            value={form.host}
            onChange={(e) => update("host", e.target.value)}
          />
        </div>
        <div className="dv-form-row">
          <label>Puerto</label>
          <input
            className="dv-input"
            type="number"
            value={form.port}
            onChange={(e) => update("port", Number(e.target.value))}
          />
        </div>
        <div className="dv-form-row">
          <label>Base de datos</label>
          <input
            className="dv-input"
            value={form.database}
            onChange={(e) => update("database", e.target.value)}
          />
        </div>
        <div className="dv-form-row">
          <label>Usuario</label>
          <input
            className="dv-input"
            value={form.username}
            onChange={(e) => update("username", e.target.value)}
          />
        </div>
        <div className="dv-form-row">
          <label>Contraseña</label>
          <input
            className="dv-input"
            type="password"
            value={form.password ?? ""}
            onChange={(e) => update("password", e.target.value)}
            // The saved password never reaches the UI; leaving this blank
            // keeps it.
            placeholder={initial?.id ? "Sin cambios" : undefined}
            autoComplete="new-password"
          />
        </div>
        <div className="dv-form-row">
          <label>SSL</label>
          <input
            type="checkbox"
            checked={!!form.ssl}
            onChange={(e) => update("ssl", e.target.checked)}
          />
        </div>
        {form.ssl && (
          <div className="dv-form-row">
            <label htmlFor="dv-verify-certificate">Verificar certificado</label>
            <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                id="dv-verify-certificate"
                type="checkbox"
                checked={options[VERIFY_CERTIFICATE_OPTION] === "true"}
                onChange={(e) =>
                  updateOptions({
                    [VERIFY_CERTIFICATE_OPTION]: e.target.checked ? "true" : undefined,
                  })
                }
              />
              <span className="dv-text-mute" style={{ fontSize: fs(12) }}>
                Rechaza certificados autofirmados o de otro host.
              </span>
            </span>
          </div>
        )}
        {form.ssl && options[VERIFY_CERTIFICATE_OPTION] === "true" && (
          <PemField
            label="Certificado CA"
            value={options[CA_CERTIFICATE_OPTION] ?? ""}
            onChange={(v) => updateOptions({ [CA_CERTIFICATE_OPTION]: v || undefined })}
            onError={setError}
            accept=".pem,.crt,.cer"
            placeholder="Opcional. Solo si el certificado es de una autoridad propia o de tu proveedor (por ejemplo, Amazon RDS)."
          />
        )}
        <div className="dv-form-row">
          <label htmlFor="dv-ssh">Túnel SSH</label>
          <input
            id="dv-ssh"
            type="checkbox"
            checked={ssh}
            onChange={(e) =>
              updateOptions(
                e.target.checked
                  ? { [SSH_OPTIONS.host]: "", [SSH_OPTIONS.port]: "22", [SSH_OPTIONS.user]: "" }
                  : Object.fromEntries(Object.values(SSH_OPTIONS).map((k) => [k, undefined])),
              )
            }
          />
        </div>
        {ssh && (
          <fieldset className="dv-form-group">
            <legend className="dv-text-mute">
              Host y puerto de arriba son los que ve el servidor SSH.
            </legend>
            <div className="dv-form-row">
              <label htmlFor="dv-ssh-host">Host SSH</label>
              <input
                id="dv-ssh-host"
                className="dv-input"
                value={options[SSH_OPTIONS.host] ?? ""}
                // Another server has another fingerprint.
                onChange={(e) =>
                  updateOptions({
                    [SSH_OPTIONS.host]: e.target.value,
                    [SSH_OPTIONS.hostKey]: undefined,
                  })
                }
              />
            </div>
            <div className="dv-form-row">
              <label htmlFor="dv-ssh-port">Puerto SSH</label>
              <input
                id="dv-ssh-port"
                className="dv-input"
                type="number"
                value={options[SSH_OPTIONS.port] ?? "22"}
                onChange={(e) =>
                  updateOptions({
                    [SSH_OPTIONS.port]: e.target.value,
                    [SSH_OPTIONS.hostKey]: undefined,
                  })
                }
              />
            </div>
            <div className="dv-form-row">
              <label htmlFor="dv-ssh-user">Usuario SSH</label>
              <input
                id="dv-ssh-user"
                className="dv-input"
                value={options[SSH_OPTIONS.user] ?? ""}
                onChange={(e) => updateOptions({ [SSH_OPTIONS.user]: e.target.value })}
                autoComplete="off"
              />
            </div>
            <div className="dv-form-row">
              <label htmlFor="dv-ssh-auth">Autenticación</label>
              <select
                id="dv-ssh-auth"
                className="dv-select"
                value={sshKeyAuth ? "key" : "password"}
                onChange={(e) => updateOptions({ [SSH_OPTIONS.auth]: e.target.value })}
              >
                <option value="password">Contraseña</option>
                <option value="key">Clave privada</option>
              </select>
            </div>
            {sshKeyAuth && (
              <PemField
                label="Clave privada"
                value={form.sshSecrets?.privateKey ?? ""}
                onChange={(v) => updateSshSecret("privateKey", v)}
                onError={setError}
                placeholder={
                  hadSsh ? "Sin cambios" : "Pegá el contenido de la clave (por ejemplo, ~/.ssh/id_ed25519)."
                }
              />
            )}
            <div className="dv-form-row">
              <label htmlFor="dv-ssh-secret">{sshKeyAuth ? "Passphrase" : "Contraseña SSH"}</label>
              <input
                id="dv-ssh-secret"
                className="dv-input"
                type="password"
                value={form.sshSecrets?.[sshKeyAuth ? "passphrase" : "password"] ?? ""}
                onChange={(e) =>
                  updateSshSecret(sshKeyAuth ? "passphrase" : "password", e.target.value)
                }
                placeholder={hadSsh ? "Sin cambios" : sshKeyAuth ? "Si la clave tiene" : undefined}
                autoComplete="new-password"
              />
            </div>
            {options[SSH_OPTIONS.hostKey] && (
              <div className="dv-form-row">
                <label>Huella aceptada</label>
                <code className="dv-fingerprint">{options[SSH_OPTIONS.hostKey]}</code>
              </div>
            )}
          </fieldset>
        )}
        <div className="dv-form-row">
          <label>Carpeta</label>
          <select
            className="dv-select"
            value={form.folderId ?? ""}
            onChange={(e) =>
              update("folderId", e.target.value ? e.target.value : null)
            }
          >
            <option value="">Sin carpeta</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
        <div className="dv-form-row dv-form-row-stack">
          <label>Etiquetas</label>
          {tags.length === 0 ? (
            <span className="dv-text-mute" style={{ fontSize: fs(12) }}>
              Aún no hay etiquetas. Creá algunas desde "Gestionar".
            </span>
          ) : (
            <div className="dv-tag-cloud">
              {tags.map((t) => {
                const selected = selectedTagIds.has(t.id);
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={clsx(
                      "dv-tag dv-tag-toggle",
                      `is-${t.color}`,
                      selected && "is-selected",
                    )}
                    onClick={() => toggleTag(t.id)}
                    aria-pressed={selected}
                  >
                    {selected ? "✓ " : ""}
                    {t.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {test?.sshHostKey ? (
          <div className="dv-host-key" role="alert">
            <strong>
              {options[SSH_OPTIONS.hostKey]
                ? "La huella del servidor SSH cambió"
                : "Primera conexión a este servidor SSH"}
            </strong>
            <code className="dv-fingerprint">{test.sshHostKey}</code>
            <span>
              {options[SSH_OPTIONS.hostKey]
                ? "Puede que lo hayan reinstalado, o que otro equipo se esté haciendo pasar por él. Aceptala solo si sabés que cambió."
                : "Comprobá que sea la de tu servidor antes de aceptarla. Todavía no se envió ninguna contraseña."}
            </span>
            <button
              type="button"
              className="dv-button"
              disabled={busy}
              onClick={() => acceptHostKey(test.sshHostKey!)}
            >
              Aceptar huella y probar
            </button>
          </div>
        ) : test && (
          <div
            className={test.ok ? "dv-status-ok" : "dv-status-fail"}
            style={{ fontSize: fs(12), marginTop: 8 }}
          >
            {test.ok ? "✓" : "✗"} {test.message}
            {test.latencyMs != null && ` (${test.latencyMs}ms)`}
          </div>
        )}
        {error && <div className="dv-error">{error}</div>}

        <div className="dv-modal-actions">
          <button className="dv-button" onClick={onCancel} disabled={busy}>
            Cancelar
          </button>
          <button className="dv-button" onClick={() => handleTest(form)} disabled={busy}>
            Probar
          </button>
          <button className="dv-button is-primary" onClick={handleSave} disabled={busy}>
            Guardar
          </button>
        </div>
      </div>
    </div>
  );
}

/** Certificate or key: paste it, or load it from its file. */
function PemField({
  label,
  value,
  onChange,
  onError,
  placeholder,
  accept,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onError: (message: string) => void;
  placeholder: string;
  accept?: string;
}) {
  const id = useId();
  return (
    <div className="dv-form-row dv-form-row-stack">
      <label htmlFor={id}>{label}</label>
      <div className="dv-pem">
        <textarea
          id={id}
          className="dv-input"
          rows={4}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
        />
        <label className="dv-button">
          Elegir archivo…
          <input
            type="file"
            accept={accept}
            onChange={async (e) => {
              const input = e.currentTarget;
              const file = input.files?.[0];
              // So picking the same file again fires another change.
              input.value = "";
              if (!file) return;
              if (file.size > 1024 * 1024) {
                onError(`"${file.name}" es demasiado grande para ser un certificado o una clave.`);
                return;
              }
              onChange(await file.text());
            }}
          />
        </label>
      </div>
    </div>
  );
}
