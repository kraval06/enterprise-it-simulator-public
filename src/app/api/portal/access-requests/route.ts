import { NextRequest, NextResponse } from "next/server";
import { requireEmployee } from "@/lib/portalAuth";
import { withApiErrors } from "@/lib/api";
import { requestableShares, submitAccessRequest } from "@/server/services/accessRequestService";

export const GET = withApiErrors(async () => {
  const { employee } = await requireEmployee();
  return NextResponse.json({ shares: await requestableShares(employee.id) });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const { employee, operator } = await requireEmployee();
  const b = await req.json().catch(() => ({}));
  const r = await submitAccessRequest(operator, employee, { shareId: b.shareId, level: b.level, justification: b.justification, comments: b.comments, durationDays: b.durationDays ? Number(b.durationDays) : null });
  return NextResponse.json({ ticket: r?.ticket.number, ticketId: r?.ticket.id, status: r?.status });
});
