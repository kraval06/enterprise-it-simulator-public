import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { createPortalTicket, listOwnTickets } from "@/server/services/portalService";

export const GET = withApiErrors(async () => {
  const { employee } = await requireEmployee();
  return NextResponse.json({ tickets: await listOwnTickets(employee.id) });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const { operator, employee } = await requireEmployee();
  const body = await req.json().catch(() => ({}));
  return NextResponse.json({ ticket: await createPortalTicket(operator, employee, body) }, { status: 201 });
});
