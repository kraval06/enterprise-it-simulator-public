import { NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { portalOverview } from "@/server/services/portalService";

export const GET = withApiErrors(async () => {
  const { operator, employee } = await requireEmployee({ allowPendingPasswordChange: true });
  if (operator.mustChangePassword) return NextResponse.json({ mustChangePassword: true, displayName: employee.displayName, username: operator.username });
  return NextResponse.json({ mustChangePassword: false, ...(await portalOverview(employee.id)) });
});
