import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireOperator } from "@/lib/auth";
import { ticketTimeline } from "@/server/services/ticketEventService";
import { automationStatus } from "@/server/services/automationService";

/** Technician view of a ticket's activity timeline (all events, with internal detail) and its automation run. */
export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  const after = Number(new URL(req.url).searchParams.get("after") ?? 0) || 0;
  const timeline = await ticketTimeline(id, "staff", after);
  if (!timeline) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
  return NextResponse.json({ ...timeline, automation: await automationStatus(id) });
});
