import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireOperator } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { timelineStream } from "@/lib/sse";
import { ticketTimeline } from "@/server/services/ticketEventService";
import { automationStatus } from "@/server/services/automationService";

/** Technician activity stream (Server-Sent Events) for one ticket. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let operatorId: string;
  try {
    operatorId = (await requireOperator()).id;
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
  const { id } = await params;
  if (!(await prisma.ticket.findUnique({ where: { id }, select: { id: true } }))) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
  return timelineStream(
    req,
    async (after) => {
      const t = await ticketTimeline(id, "staff", after);
      return t && { ...t, ticket: { ...t.ticket, automationRun: await automationStatus(id) } };
    },
    { stillAllowed: async () => !!(await prisma.operator.findFirst({ where: { id: operatorId, deletedAt: null, disabledAt: null }, select: { id: true } })) }
  );
}
