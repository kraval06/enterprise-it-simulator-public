import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { getSessionDetails } from "@/server/services/sessionDetailsService";

/** The "Review detailed results" data (the same the /session/[id]/details page renders). */
export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  if (!(await prisma.simulationSession.findUnique({ where: { id }, select: { id: true } }))) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }
  return NextResponse.json(await getSessionDetails(id));
});
