import { NextRequest, NextResponse } from "next/server";
import { AuthError } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { requireEmployee } from "@/lib/portalAuth";
import { timelineStream } from "@/lib/sse";
import { ownTicketTimeline } from "@/server/services/portalService";

/**
 * Live Technician Activity stream (Server-Sent Events) for the employee's own ticket.
 * Ownership is checked before streaming and on every poll (ownTicketTimeline); the
 * session is re-checked periodically so a sign-out or account block ends the stream.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let auth: Awaited<ReturnType<typeof requireEmployee>>;
  try {
    auth = await requireEmployee();
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
  const { id } = await params;
  try {
    await ownTicketTimeline(auth.employee.id, id, Number.MAX_SAFE_INTEGER);
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
  const sessionId = auth.session.id;
  return timelineStream(req, (after) => ownTicketTimeline(auth.employee.id, id, after).catch(() => null), {
    stillAllowed: async () => !!(await prisma.session.findFirst({ where: { id: sessionId, expiresAt: { gt: new Date() } }, select: { id: true } })),
  });
}
