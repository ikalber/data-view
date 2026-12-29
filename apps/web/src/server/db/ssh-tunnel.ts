// SSH tunnels: a listener on 127.0.0.1 that forwards to the database through
// an SSH server, like `ssh -L`. The driver connects to it as if it were the
// database. Each operation opens its own database connection, so tunnels are
// kept for a while instead of repeating the SSH handshake every time.
import { createHash } from "node:crypto";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { Client, type ConnectConfig } from "ssh2";
import { SSH_OPTIONS, usesSshTunnel, type TestConnectionResult } from "@data-view/core";
import { errorText, type ResolvedConnection } from "./types";

const IDLE_MS = 60_000;
const CONNECT_MS = 15_000;

/** The server's fingerprint isn't the one the user accepted. */
export class SshHostKeyError extends Error {
  constructor(
    readonly fingerprint: string,
    changed: boolean,
  ) {
    super(
      changed
        ? `La huella del servidor SSH cambió: ahora es ${fingerprint}. Puede que lo hayan reinstalado, o que otro equipo se esté haciendo pasar por él. Si es un cambio esperado, editá la conexión, tocá "Probar" y aceptá la nueva.`
        : `Falta confirmar la huella del servidor SSH: ${fingerprint}. Editá la conexión, tocá "Probar" y aceptala.`,
    );
    this.name = "SshHostKeyError";
  }
}

/** What "Probar" answers when the connection fails. */
export function testFailure(e: unknown): TestConnectionResult {
  return {
    ok: false,
    message: errorText(e),
    ...(e instanceof SshHostKeyError ? { sshHostKey: e.fingerprint } : {}),
  };
}

/** Where the driver has to connect. `host` is still the real server, for the
 * certificate check. */
export interface Endpoint {
  host: string;
  port: number;
  tunneled: boolean;
}

/**
 * Run `connect` against the database, through the tunnel if there is one.
 * Only the connection itself goes inside: the tunnel stays open for as long as
 * the resulting connection does.
 */
export async function connectVia<T>(
  c: ResolvedConnection,
  connect: (to: Endpoint) => Promise<T>,
): Promise<T> {
  if (!usesSshTunnel(c.options)) {
    return connect({ host: c.host, port: c.port, tunneled: false });
  }
  const tunnel = await acquire(c);
  tunnel.forwardError = undefined;
  try {
    return await connect({ host: "127.0.0.1", port: tunnel.port, tunneled: true });
  } catch (e) {
    // The driver only sees a dropped connection; the SSH server said why.
    throw tunnel.forwardError ?? e;
  }
}

class Tunnel {
  port = 0;
  forwardError: Error | undefined;
  private readonly client = new Client();
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private idle: NodeJS.Timeout | undefined;

  constructor(
    private readonly c: ResolvedConnection,
    private readonly onClose: () => void,
  ) {
    this.server = createServer((socket) => this.forward(socket));
  }

  async open(): Promise<void> {
    try {
      await this.connectSsh();
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        // Loopback only: nobody else on the network can use the tunnel.
        this.server.listen(0, "127.0.0.1", resolve);
      });
    } catch (e) {
      this.close();
      throw e;
    }
    this.port = (this.server.address() as AddressInfo).port;
    this.touch();
  }

  /** Restart the idle countdown. */
  touch() {
    clearTimeout(this.idle);
    if (this.sockets.size > 0) return;
    this.idle = setTimeout(() => this.close(), IDLE_MS);
    this.idle.unref();
  }

  close() {
    clearTimeout(this.idle);
    this.onClose();
    this.server.close();
    for (const s of this.sockets) s.destroy();
    this.client.end();
  }

  private connectSsh(): Promise<void> {
    const o = this.c.options ?? {};
    const secrets = this.c.sshSecrets ?? {};
    const accepted = o[SSH_OPTIONS.hostKey];
    const useKey = o[SSH_OPTIONS.auth] === "key";
    if (useKey && !secrets.privateKey) {
      return Promise.reject(new Error("Falta la clave privada del túnel SSH."));
    }
    let hostKeyError: SshHostKeyError | undefined;
    const config: ConnectConfig = {
      host: o[SSH_OPTIONS.host],
      port: Number(o[SSH_OPTIONS.port] ?? 22),
      username: o[SSH_OPTIONS.user],
      readyTimeout: CONNECT_MS,
      keepaliveInterval: 15_000,
      // Runs before anything secret is sent.
      hostVerifier: (key: Buffer) => {
        const fingerprint = `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
        if (fingerprint === accepted) return true;
        hostKeyError = new SshHostKeyError(fingerprint, !!accepted);
        return false;
      },
      ...(useKey
        ? { privateKey: secrets.privateKey, passphrase: secrets.passphrase }
        : { password: secrets.password ?? "", tryKeyboard: true }),
    };
    return new Promise((resolve, reject) => {
      const fail = (e: unknown) => reject(hostKeyError ?? sshError(e));
      // Stays on after connecting: an "error" without a listener would take
      // the whole server down. "close" always follows it.
      this.client.on("error", fail);
      this.client.on("close", () => {
        fail(new Error("el servidor cerró la conexión"));
        this.close();
      });
      this.client.once("ready", () => resolve());
      // Servers with PAM often offer the password only this way.
      this.client.on("keyboard-interactive", (_name, _info, _lang, prompts, finish) =>
        finish(prompts.map((p) => (p.echo ? "" : (secrets.password ?? "")))),
      );
      try {
        this.client.connect(config);
      } catch (e) {
        // Unreadable private key or wrong passphrase.
        fail(e);
      }
    });
  }

  private forward(socket: Socket) {
    this.sockets.add(socket);
    this.touch();
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.sockets.delete(socket);
      this.touch();
    });
    const { host, port } = this.c;
    const refuse = (e: unknown) => {
      this.forwardError = new Error(
        `El servidor SSH no pudo llegar a ${host}:${port}: ${errorText(e)}`,
      );
      socket.destroy();
    };
    try {
      this.client.forwardOut("127.0.0.1", socket.remotePort ?? 0, host, port, (err, channel) => {
        if (err) return refuse(err);
        if (socket.destroyed) return channel.destroy();
        channel.on("error", () => socket.destroy());
        channel.once("close", () => socket.destroy());
        socket.once("close", () => channel.destroy());
        socket.pipe(channel).pipe(socket);
      });
    } catch (e) {
      refuse(e);
    }
  }
}

function sshError(e: unknown): Error {
  const text = errorText(e);
  if (/authentication methods failed/i.test(text)) {
    return new Error("El servidor SSH rechazó el usuario, la contraseña o la clave.");
  }
  if (/passphrase|integrity check|decrypt/i.test(text)) {
    return new Error(`No se pudo abrir la clave privada SSH: revisá la passphrase (${text}).`);
  }
  if (/privateKey/i.test(text)) {
    return new Error(`La clave privada SSH no es válida: ${text}`);
  }
  if (/timed out/i.test(text)) return new Error("Túnel SSH: el servidor no respondió a tiempo.");
  return new Error(`Túnel SSH: ${text}`);
}

const tunnels = new Map<string, { tunnel: Tunnel; ready: Promise<void> }>();

/** Every setting and secret takes part, so a tunnel is only reused by someone
 * who could have opened it. */
function tunnelKey(c: ResolvedConnection): string {
  const o = c.options ?? {};
  const parts = [
    ...Object.values(SSH_OPTIONS).map((k) => o[k] ?? ""),
    c.sshSecrets?.password ?? "",
    c.sshSecrets?.privateKey ?? "",
    c.sshSecrets?.passphrase ?? "",
    c.host,
    c.port,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

async function acquire(c: ResolvedConnection): Promise<Tunnel> {
  const key = tunnelKey(c);
  let entry = tunnels.get(key);
  if (!entry) {
    const tunnel = new Tunnel(c, () => {
      if (tunnels.get(key)?.tunnel === tunnel) tunnels.delete(key);
    });
    entry = { tunnel, ready: tunnel.open() };
    tunnels.set(key, entry);
  }
  await entry.ready;
  entry.tunnel.touch();
  return entry.tunnel;
}
