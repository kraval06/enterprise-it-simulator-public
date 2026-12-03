import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { getActiveSimulationSession } from "@/server/services/simulationService";
import { listMajorIncidents } from "@/server/services/majorIncidentService";

export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const scope = req.nextUrl.searchParams.get("scope");
  const session = scope === "all" ? null : await getActiveSimulationSession();
  return NextResponse.json({ incidents: await listMajorIncidents(session ? { sessionId: session.id } : {}) });
});
