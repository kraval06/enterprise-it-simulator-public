import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { reopenPortalTicket } from "@/server/services/portalService";

/** The requester reopens their own Resolved ticket: { reason }. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { operator, employee } = await requireEmployee();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  return NextResponse.json({ ticket: await reopenPortalTicket(operator, employee, id, String(body.reason ?? "")) });
});
