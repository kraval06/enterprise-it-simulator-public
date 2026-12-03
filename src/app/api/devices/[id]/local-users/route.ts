import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { setLocalAdmin, setLocalUserEnabled } from "@/server/services/localUserService";

/** Settings > Accounts > Other users: { username, enabled? , isLocalAdmin? }. */
export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  if (typeof body.username !== "string" || (typeof body.enabled !== "boolean" && typeof body.isLocalAdmin !== "boolean")) {
    return NextResponse.json({ error: "username and enabled or isLocalAdmin (boolean) are required" }, { status: 400 });
  }
  try {
    let user;
    if (typeof body.enabled === "boolean") user = await setLocalUserEnabled(id, body.username, body.enabled, actor);
    if (typeof body.isLocalAdmin === "boolean") user = await setLocalAdmin(id, body.username, body.isLocalAdmin, actor);
    return NextResponse.json({ user });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 });
  }
});
