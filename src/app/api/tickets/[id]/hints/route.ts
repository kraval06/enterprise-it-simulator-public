import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { getTicketHints, getRevealedLevels, redactHints, revealHint } from "@/server/services/ticketHintService";

type Ctx = { params: Promise<{ id: string }> };

async function respond(id: string) {
  const revealed = await getRevealedLevels(id);
  return NextResponse.json({ revealed, hints: redactHints(await getTicketHints(id), revealed) });
}

export const GET = withApiErrors(async (_req: NextRequest, { params }: Ctx) => {
  await requireOperator();
  const { id } = await params;
  if (!(await prisma.ticket.findUnique({ where: { id }, select: { id: true } }))) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
  return respond(id);
});

/** Reveal the next hint level — recorded for session statistics. Body: { level }. */
export const POST = withApiErrors(async (req: NextRequest, { params }: Ctx) => {
  const actor = await requireOperator();
  const { id } = await params;
  if (!(await prisma.ticket.findUnique({ where: { id }, select: { id: true } }))) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  try {
    await revealHint(id, Number(body.level), actor);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not reveal hint" }, { status: 400 });
  }
  return respond(id);
});
