import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { assignTicket, changeStatus, validateResolution } from "@/server/services/ticketService";
import { pendingReplies } from "@/server/services/employeeConversationService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;

  const ticket = await prisma.ticket.findUnique({
    where: { id },
    include: {
      requestingEmployee: true,
      // Never `true` — the Operator row includes passwordHash.
      assignedTechnician: { select: { id: true, username: true, displayName: true, role: true } },
      affectedDevice: true,
      affectedAsset: true,
      comments: { orderBy: { createdAt: "asc" } },
      activity: { orderBy: { timestamp: "asc" } },
      kbLinks: { include: { article: true } },
    },
  });

  if (!ticket) {
    return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
  }

  const resolutionPreview = await validateResolution(ticket.resolutionCheck);

  const linkedTicket = ticket.linkedTicketId ? await prisma.ticket.findUnique({ where: { id: ticket.linkedTicketId }, select: { id: true, number: true, status: true } }) : null;
  return NextResponse.json({ ticket: { ...ticket, linkedTicket }, resolutionPreview, pendingReplies: await pendingReplies(id) });
});

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json();

  try {
    if (body.assignedTechnicianId !== undefined) {
      const ticket = await assignTicket(id, body.assignedTechnicianId, actor);
      return NextResponse.json({ ticket });
    }

    if (body.status) {
      // resolution: { cause, causeUnknown, action, verification } (structured), or resolutionNotes text.
      const ticket = await changeStatus(id, body.status, actor, body.resolution ?? body.resolutionNotes);
      return NextResponse.json({ ticket });
    }

    return NextResponse.json({ error: "No recognized update fields provided" }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 });
  }
});
