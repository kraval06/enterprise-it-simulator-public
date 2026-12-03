import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createTicket } from "@/server/services/ticketService";
import { isSupportedCheck } from "@/server/services/resolutionValidator";
import { getActiveSimulationSession } from "@/server/services/simulationService";
import { listTicketQueue } from "@/server/services/ticketQueueService";

/** Ticket queue — see listTicketQueue() for the filters. */
export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const p = new URL(req.url).searchParams;
  const tickets = await listTicketQueue({
    q: p.get("q") ?? undefined,
    status: p.get("status") ?? undefined,
    priority: p.get("priority") || undefined,
    category: p.get("category") || undefined,
    requestingEmployeeId: p.get("requestingEmployeeId") || undefined,
    assignedTechnicianId: p.get("assignedTechnicianId") || undefined,
    session: p.get("session") === "all" ? "all" : "current",
  });
  return NextResponse.json({ tickets });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const body = await req.json();

  const required = ["type", "shortDescription", "description", "category", "priority", "impact", "urgency", "requestingEmployeeId"];
  for (const field of required) {
    if (!body[field]) {
      return NextResponse.json({ error: `${field} is required` }, { status: 400 });
    }
  }

  if (body.resolutionCheck && !isSupportedCheck(body.resolutionCheck)) {
    return NextResponse.json({ error: "resolutionCheck is not a supported check" }, { status: 400 });
  }

  const ticket = await createTicket(
    {
      type: body.type,
      shortDescription: body.shortDescription,
      description: body.description,
      category: body.category,
      subcategory: body.subcategory,
      priority: body.priority,
      impact: body.impact,
      urgency: body.urgency,
      requestingEmployeeId: body.requestingEmployeeId,
      affectedDeviceId: body.affectedDeviceId,
      affectedAssetId: body.affectedAssetId,
      location: body.location,
      resolutionCheck: body.resolutionCheck,
      slaHours: body.slaHours ?? 24,
      sessionId: (await getActiveSimulationSession())?.id,
    },
    actor
  );

  return NextResponse.json({ ticket }, { status: 201 });
});
