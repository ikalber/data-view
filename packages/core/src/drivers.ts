import type { ConnectionInput, DatabaseDriver } from "./types";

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
  return {
    ...input,
    name: input.name.trim(),
    host: input.host.trim(),
    database: input.database.trim(),
    username: input.username.trim(),
  };
}
