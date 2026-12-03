import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async () => {
  const actor = await requireOperator();
  const scenarios = await prisma.trainingScenario.findMany({
    orderBy: { difficulty: "asc" },
    include: {
      attempts: { where: { operatorId: actor.id }, orderBy: { startedAt: "desc" }, take: 5 },
    },
  });

  const relatedTicketIds = scenarios.map((s) => s.relatedTicketId).filter((id): id is string => !!id);
  const tickets = await prisma.ticket.findMany({
    where: { id: { in: relatedTicketIds } },
    select: { id: true, number: true, shortDescription: true, status: true },
  });
  const ticketById = new Map(tickets.map((t) => [t.id, t]));

  return NextResponse.json({
    scenarios: scenarios.map((s) => ({
      ...s,
      relatedTicket: s.relatedTicketId ? ticketById.get(s.relatedTicketId) ?? null : null,
    })),
  });
});
