import { NextRequest, NextResponse } from "next/server";
import { currentSessionId, requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { changeOwnPassword } from "@/server/services/operatorService";

/** Start menu > Password: change the signed-in operator's own password. */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const body = await req.json().catch(() => ({}));
  if (typeof body.currentPassword !== "string" || typeof body.newPassword !== "string") {
    return NextResponse.json({ error: "currentPassword and newPassword are required" }, { status: 400 });
  }
  try {
    await changeOwnPassword(actor, body.currentPassword, body.newPassword, await currentSessionId());
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Password change failed" }, { status: 400 });
  }
});
