import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { assignRole, listRoles } from "@/server/services/entraAccessService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ roles: await listRoles() });
});

/** Entra > Roles and administrators: { employeeId, roleName }. */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const body = await req.json().catch(() => ({}));
  try {
    return NextResponse.json({ assignment: await assignRole(String(body.employeeId ?? ""), String(body.roleName ?? ""), actor) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Request failed" }, { status: 400 });
  }
});
