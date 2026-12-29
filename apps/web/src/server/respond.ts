import { NextResponse } from "next/server";
import { errorText } from "./db/types";
import { UnauthorizedError } from "./session";

export function fail(e: unknown, fallbackStatus = 500): NextResponse {
  if (e instanceof UnauthorizedError) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json(
    { error: errorText(e) },
    { status: fallbackStatus },
  );
}
