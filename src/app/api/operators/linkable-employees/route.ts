import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { linkableEmployees } from "@/server/services/operatorService";

/** Active employees without a staff login, for "link an existing employee". */
export const GET = withApiErrors(async () => {
  await requireOperator("ADMIN");
  return NextResponse.json({ employees: await linkableEmployees() });
});
