import type { ConnectionConfig, ConnectionInput, DatabaseDriver } from "./types";

export function defaultPort(driver: DatabaseDriver): number {
  switch (driver) {
    case "postgres":
      return 5432;
    case "mysql":
      return 3306;
    case "mssql":
      return 1433;
  }
}

/** `ConnectionConfig.options` key behind "Verificar certificado". Off by
 * default: SSL encrypts, but self-signed certificates are accepted. */
export const VERIFY_CERTIFICATE_OPTION = "verifyCertificate";

/** `options` key with the PEM certificate(s) of a private CA (a company's, or
 * a cloud provider's bundle), trusted on top of the public ones. Only used
 * when the certificate is verified. */
export const CA_CERTIFICATE_OPTION = "caCertificate";

/** `options` keys of the SSH tunnel. The tunnel is on when `host` is present.
 * Its secrets travel apart, in `ConnectionInput.sshSecrets`. */
export const SSH_OPTIONS = {
  host: "sshHost",
  port: "sshPort",
  user: "sshUser",
  /** "password" (default) | "key" */
  auth: "sshAuth",
  /** Fingerprint the user accepted (`SHA256:…`, like OpenSSH prints it). */
  hostKey: "sshHostKey",
} as const;

export function usesSshTunnel(options: Record<string, string> | undefined): boolean {
  return options?.[SSH_OPTIONS.host] !== undefined;
}

/** Spanish error for the tunnel settings, or null. */
export function validateSshOptions(options: Record<string, string> | undefined): string | null {
  if (!options || !usesSshTunnel(options)) return null;
  if (!options[SSH_OPTIONS.host]!.trim()) return "El host SSH es obligatorio.";
  if (!options[SSH_OPTIONS.user]?.trim()) return "El usuario SSH es obligatorio.";
  const port = Number(options[SSH_OPTIONS.port] ?? 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return "El puerto SSH tiene que ser un número entre 1 y 65535.";
  }
  return null;
}

/** Do two saved connections reach the same server? */
export function sameServer(a: ConnectionConfig, b: ConnectionConfig): boolean {
  const key = (c: ConnectionConfig) =>
    JSON.stringify([
      c.driver,
      c.host.toLowerCase(),
      c.port,
      c.options?.instanceName ?? "",
      usesSshTunnel(c.options)
        ? [c.options![SSH_OPTIONS.host]!.toLowerCase(), c.options![SSH_OPTIONS.port] ?? "22"]
        : null,
    ]);
  return key(a) === key(b);
}

export function driverLabel(driver: DatabaseDriver): string {
  switch (driver) {
    case "postgres":
      return "PostgreSQL";
    case "mysql":
      return "MySQL / MariaDB";
    case "mssql":
      return "SQL Server";
  }
}

/** Pasted hosts and names often carry stray spaces, which then fail as
 * "host not found". The password is left exactly as typed. */
export function trimConnectionInput(input: ConnectionInput): ConnectionInput {
  const options = { ...input.options };
  for (const key of [SSH_OPTIONS.host, SSH_OPTIONS.user]) {
    if (typeof options[key] === "string") options[key] = options[key].trim();
  }
  return {
    ...input,
    options,
    name: input.name.trim(),
    host: input.host.trim(),
    database: input.database.trim(),
    username: input.username.trim(),
  };
}
