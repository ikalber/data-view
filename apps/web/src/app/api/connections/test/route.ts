import { NextResponse } from "next/server";
import { trimConnectionInput, type ConnectionInput } from "@data-view/core";
import { requireUserId } from "@/server/session";
import { fail } from "@/server/respond";
import { validateInput, withSavedSecrets } from "@/server/connections-repo";
import { getAdapter } from "@/server/db";

export async function POST(req: Request) {
  try {
    const userId = await requireUserId();
    const body = (await req.json()) as ConnectionInput;
    try {
      validateInput(body);
    } catch (e) {
      return fail(e, 400);
    }
    const input = trimConnectionInput(body);

    // Editing a saved connection: the form never carries the stored secrets,
    // so reuse them when left blank — but test the form's host/port/db/user/ssl,
    // not the saved ones, so "Probar" reflects what the user is about to save.
    const secrets = withSavedSecrets(userId, input);
    if (!secrets) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const resolved = {
      ...input,
      id: input.id ?? "draft",
      ssl: !!input.ssl,
      options: input.options ?? {},
      ...secrets,
      folderId: input.folderId ?? null,
      tagIds: input.tagIds ?? [],
      createdAt: "",
      updatedAt: "",
    };

    const result = await getAdapter(input.driver).testConnection(resolved);
    return NextResponse.json(result);
  } catch (e) {
    return fail(e);
  }
}
