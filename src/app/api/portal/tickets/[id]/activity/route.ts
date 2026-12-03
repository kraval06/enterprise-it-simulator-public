import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { ownTicketTimeline } from "@/server/services/portalService";

/** Live Technician Activity (snapshot): the employee's own ticket only. ?after=<event id> */
export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { employee } = await requireEmployee();
  const { id } = await params;
  const after = Number(new URL(req.url).searchParams.get("after") ?? 0) || 0;
  return NextResponse.json(await ownTicketTimeline(employee.id, id, after));
});
