import { NextResponse } from "next/server";
import { requireUserId } from "@/server/session";
import { fail } from "@/server/respond";
import { getConnectionWithSecret } from "@/server/connections-repo";
import { getAdapter } from "@/server/db";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    const body = (await req.json()) as {
      sql?: string;
      params?: unknown[];
      schema?: string;
      database?: string;
      noTimeout?: boolean;
    };
    if (!body.sql || typeof body.sql !== "string") {
      return NextResponse.json({ error: "sql es requerido" }, { status: 400 });
    }
    const conn = getConnectionWithSecret(userId, id);
    if (!conn) return NextResponse.json({ error: "Not found" }, { status: 404 });
    // Same server and credentials, another database of that server.
    const target =
      typeof body.database === "string" && body.database
        ? { ...conn, database: body.database }
        : conn;
    const result = await getAdapter(conn.driver).runQuery(target, body.sql, {
      schema: body.schema,
      params: body.params,
      noTimeout: body.noTimeout === true,
    });
    return NextResponse.json(result);
  } catch (e) {
    return fail(e);
  }
}
