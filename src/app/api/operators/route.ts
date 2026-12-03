import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { listOperators, createOperator } from "@/server/services/operatorService";
import { STAFF_JOB_TITLES } from "@/server/services/staffProvisioningService";

export const GET = withApiErrors(async () => {
  await requireOperator("ADMIN");
  return NextResponse.json({ operators: await listOperators(), jobTitles: STAFF_JOB_TITLES });
});

/** Creates a staff login and provisions its employee identity (see staffProvisioningService). */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json().catch(() => ({}));
  if (typeof body.username !== "string" || typeof body.password !== "string" || !body.username || !body.password) {
    return NextResponse.json({ error: "username and password are required" }, { status: 400 });
  }
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  try {
    const operator = await createOperator(
      { username: body.username, password: body.password, role: body.role === "ADMIN" ? "ADMIN" : "TECHNICIAN", firstName: str(body.firstName), lastName: str(body.lastName), displayName: str(body.displayName), jobTitle: str(body.jobTitle), linkEmployeeId: str(body.linkEmployeeId) ?? null },
      actor
    );
    return NextResponse.json({ operator }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to create operator" }, { status: 400 });
  }
});
