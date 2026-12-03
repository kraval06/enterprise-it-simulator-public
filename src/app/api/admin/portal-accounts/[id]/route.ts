import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { deletePortalAccount, resetPortalPassword } from "@/server/services/portalService";

/** PATCH { password }: set a temporary password (must change at next sign-in). */
export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  await resetPortalPassword(id, String(body.password ?? ""), actor);
  return NextResponse.json({ ok: true });
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  await deletePortalAccount(id, actor);
  return NextResponse.json({ ok: true });
});
