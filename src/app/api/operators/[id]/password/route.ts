import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { resetOperatorPassword } from "@/server/services/operatorService";

/** Admin-only: set a new password for another administrator or technician login. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  if (typeof body.password !== "string" || !body.password) return NextResponse.json({ error: "password is required" }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, ...(await resetOperatorPassword(id, body.password, actor)) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to reset the password" }, { status: 400 });
  }
});
