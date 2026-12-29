// The SSH side runs against a server started by the test itself. To also go
// through a real one, with databases whose certificate is signed by a private
// CA, set DV_TEST_SSH_* and DV_TEST_CA (see README).
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server as NetServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ssh2, { type Server as SshServer } from "ssh2";
import type { DatabaseDriver, SshSecrets } from "@data-view/core";
import { getAdapter } from ".";
import { connectVia, SshHostKeyError } from "./ssh-tunnel";
import { collectBatches, connFromUrl } from "./test-helpers";
import type { ResolvedConnection } from "./types";

const { Server, utils } = ssh2;

const rsaKey = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  }).privateKey;

const listen = async (s: NetServer | SshServer) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};

describe("ssh tunnel", () => {
  const hostKey = rsaKey();
  const userKey = utils.generateKeyPairSync("ed25519", {
    passphrase: "frase larga",
    cipher: "aes256-ctr",
    rounds: 4,
  });
  const parsed = utils.parseKey(hostKey);
  if (parsed instanceof Error) throw parsed;
  const fingerprint = `SHA256:${createHash("sha256").update(parsed.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
  let sshPort = 0;
  let echoPort = 0;
  let logins = 0;
  let passwordsSeen = 0;
  let passwordMethod: "password" | "keyboard-interactive" = "password";
  const clients = new Set<{ end(): void }>();
  let sshServer: SshServer;
  // Stands in for the database.
  const echo = createServer((s) => s.on("error", () => undefined).pipe(s));

  beforeAll(async () => {
    echoPort = await listen(echo);
    sshServer = new Server({ hostKeys: [hostKey] }, (client) => {
      clients.add(client);
      client.on("error", () => undefined);
      client.on("close", () => clients.delete(client));
      client.on("authentication", (ctx) => {
        if (ctx.method === "publickey") {
          const key = utils.parseKey(userKey.public);
          if (key instanceof Error) throw key;
          const ok =
            ctx.key.data.equals(key.getPublicSSH()) &&
            (!ctx.signature || key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true);
          return ok ? ctx.accept() : ctx.reject();
        }
        if (ctx.method === "password" && passwordMethod === "password") {
          passwordsSeen++;
          return ctx.password === "bien" ? ctx.accept() : ctx.reject();
        }
        if (ctx.method === "keyboard-interactive" && passwordMethod === "keyboard-interactive") {
          return ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) =>
            answers[0] === "bien" ? ctx.accept() : ctx.reject(),
          );
        }
        ctx.reject([passwordMethod, "publickey"]);
      });
      client.on("ready", () => {
        logins++;
        client.on("tcpip", (accept, reject, info) => {
          const to = connect(info.destPort, info.destIP);
          to.once("connect", () => {
            const channel = accept();
            channel.on("error", () => undefined);
            to.pipe(channel).pipe(to);
          });
          to.once("error", () => reject());
        });
      });
    });
    sshPort = await listen(sshServer);
  });

  afterAll(() => {
    sshServer.close();
    echo.close();
    for (const c of clients) c.end();
  });

  const conn = (
    options: Record<string, string> = {},
    sshSecrets: SshSecrets = { password: "bien" },
    port = echoPort,
  ): ResolvedConnection => ({
    ...connFromUrl(`postgres://u:p@127.0.0.1:${port}/x`, "postgres"),
    options: {
      sshHost: "127.0.0.1",
      sshPort: String(sshPort),
      sshUser: "tester",
      sshHostKey: fingerprint,
      ...options,
    },
    sshSecrets,
  });

  /** Sends a word through the tunnel and waits for the echo. */
  const ping = (c: ResolvedConnection) =>
    connectVia(
      c,
      (to) =>
        new Promise<string>((resolve, reject) => {
          const s = connect(to.port, to.host, () => s.write("hola"));
          s.once("data", (d) => {
            resolve(d.toString());
            s.destroy();
          });
          s.once("error", reject);
          s.once("close", () => reject(new Error("closed")));
        }),
    );

  it("forwards with a password and shares one session", async () => {
    const before = logins;
    const words = await Promise.all([ping(conn()), ping(conn()), ping(conn())]);
    expect(words).toEqual(["hola", "hola", "hola"]);
    expect(await ping(conn())).toBe("hola");
    expect(logins - before).toBe(1);
  });

  it("reconnects after the server drops the session", async () => {
    await ping(conn());
    const before = logins;
    for (const c of clients) c.end();
    await new Promise((r) => setTimeout(r, 200));
    expect(await ping(conn())).toBe("hola");
    expect(logins - before).toBe(1);
  });

  it("accepts an encrypted private key and explains a bad passphrase", async () => {
    const key = { privateKey: userKey.private, passphrase: "frase larga" };
    expect(await ping(conn({ sshAuth: "key" }, key))).toBe("hola");
    await expect(ping(conn({ sshAuth: "key" }, { ...key, passphrase: "otra" }))).rejects.toThrow(
      /passphrase/,
    );
    await expect(ping(conn({ sshAuth: "key" }, {}))).rejects.toThrow(/Falta la clave/);
    await expect(ping(conn({ sshAuth: "key" }, { privateKey: "basura" }))).rejects.toThrow(
      /clave privada SSH no es válida/,
    );
  });

  it("answers keyboard-interactive password prompts", async () => {
    passwordMethod = "keyboard-interactive";
    try {
      expect(await ping(conn({ sshUser: "pam" }))).toBe("hola");
    } finally {
      passwordMethod = "password";
    }
  });

  it("never reuses a tunnel for someone with the wrong password", async () => {
    await ping(conn());
    await expect(ping(conn({}, { password: "mal" }))).rejects.toThrow(/rechazó/);
  });

  it("sends nothing secret until the fingerprint is accepted", async () => {
    const before = passwordsSeen;
    const unknown = await getAdapter("postgres").testConnection(conn({ sshHostKey: "" }));
    expect(unknown).toMatchObject({ ok: false, sshHostKey: fingerprint });
    expect(unknown.message).toMatch(/Falta confirmar/);
    const changed = await ping(conn({ sshHostKey: "SHA256:otra" })).catch((e) => e);
    expect(changed).toBeInstanceOf(SshHostKeyError);
    expect(changed.message).toMatch(/cambió/);
    expect(passwordsSeen).toBe(before);
  });

  it.each(["postgres", "mysql", "mssql"] as DatabaseDriver[])(
    "says when the SSH server can't reach the database (%s)",
    async (driver) => {
      const c = { ...conn({}, undefined, 1), driver };
      const res = await getAdapter(driver).testConnection(c);
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/El servidor SSH no pudo llegar a 127\.0\.0\.1:1/);
    },
  );
});

const env = process.env;
const pem = (path: string | undefined) => (path ? readFileSync(path, "utf8") : "");
const REAL: Array<[DatabaseDriver, string | undefined, string | undefined]> = [
  ["postgres", env.DV_TEST_SSH_PG_URL, env.DV_TEST_CA_PG_URL],
  ["mysql", env.DV_TEST_SSH_MYSQL_URL, env.DV_TEST_CA_MYSQL_URL],
  ["mssql", env.DV_TEST_SSH_MSSQL_URL, env.DV_TEST_CA_MSSQL_URL],
];

describe.each(REAL)("%s", (driver, sshUrl, directUrl) => {
  const adapter = getAdapter(driver);
  const verified = { verifyCertificate: "true", caCertificate: pem(env.DV_TEST_CA) };

  const checkCertificate = async (c: ResolvedConnection) => {
    const test = (options: Record<string, string>) =>
      adapter.testConnection({ ...c, ssl: true, options: { ...c.options, ...options } });
    expect(await test(verified)).toMatchObject({ ok: true });
    // Without the CA, or for another host, it has to be rejected.
    expect((await test({ verifyCertificate: "true" })).ok).toBe(false);
    expect((await test({ ...verified, caCertificate: "no es un pem" })).message).toMatch(/PEM/);
  };

  it.skipIf(!directUrl || !env.DV_TEST_CA)("verifies against a private CA", async () => {
    const c = connFromUrl(directUrl!, driver);
    await checkCertificate(c);
    await checkCertificate({ ...c, host: "localhost" });
    // Same server under a name the certificate doesn't have (127.0.0.2).
    const other = { ...c, host: "127.0.0.2", ssl: true, options: verified };
    expect((await adapter.testConnection(other)).ok).toBe(false);
  });

  it.skipIf(!sshUrl || !env.DV_TEST_SSH_URL)("works through a real SSH server", async () => {
    const ssh = new URL(env.DV_TEST_SSH_URL!);
    const c = connFromUrl(sshUrl!, driver);
    c.options = { sshHost: ssh.hostname, sshPort: ssh.port, sshUser: ssh.username };
    c.sshSecrets = { password: decodeURIComponent(ssh.password) };
    const first = await adapter.testConnection(c);
    expect(first.sshHostKey).toMatch(/^SHA256:/);
    c.options.sshHostKey = first.sshHostKey!;
    expect(await adapter.testConnection(c)).toMatchObject({ ok: true });
    const res = await Promise.all([1, 2, 3].map((n) => adapter.runQuery(c, `SELECT ${n} AS n`)));
    expect(res.map((r) => r.rows)).toEqual([[[1]], [[2]], [[3]]]);
    const [schema, name] = driver === "mssql" ? ["sys", "objects"] : ["information_schema", "TABLES"];
    const table = driver === "postgres" ? name!.toLowerCase() : name!;
    const batches = await collectBatches(adapter, c, { schema: schema!, name: table, batchSize: 20 });
    expect(batches.length).toBeGreaterThan(1);
    if (env.DV_TEST_CA) {
      await checkCertificate(c);
      // The host name is the database's, not the tunnel's.
      const wrong = { ...c, ssl: true, options: { ...c.options, ...verified } };
      if (env.DV_TEST_SSH_ALIAS) {
        const alias = await adapter.testConnection({ ...wrong, host: env.DV_TEST_SSH_ALIAS });
        expect(alias.ok).toBe(false);
      }
    }
  });
});
