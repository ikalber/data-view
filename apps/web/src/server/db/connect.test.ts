// Connection failures: no database needed.
import { createServer, type AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { getAdapter } from ".";
import { connFromUrl } from "./test-helpers";
import { errorText } from "./types";

it("gives up on a Postgres host that accepts but never answers", async () => {
  const server = createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as AddressInfo;
  try {
    const conn = connFromUrl(`postgres://u:p@127.0.0.1:${port}/x`, "postgres");
    const res = await getAdapter("postgres").testConnection(conn);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/timeout/i);
  } finally {
    server.close();
  }
}, 15_000);

it("never reports an empty error", () => {
  const refused = new AggregateError([new Error("refused ::1"), new Error("refused 127.0.0.1")]);
  expect(errorText(refused)).toBe("refused ::1 · refused 127.0.0.1");
  expect(errorText(Object.assign(new Error(""), { code: "ECONNRESET" }))).toBe("ECONNRESET");
});
