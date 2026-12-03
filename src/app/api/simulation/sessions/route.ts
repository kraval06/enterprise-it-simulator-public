import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { listSessions } from "@/server/services/simulationService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const sessions = (await listSessions()).map(({ summaryJson, ...s }) => {
    const summary = summaryJson ? JSON.parse(summaryJson) : null;
    return { ...s, score: summary?.performance?.score ?? null, grade: summary?.performance?.grade ?? null, resolved: summary?.productivity?.resolved ?? null, received: summary?.productivity?.received ?? s.ticketCount };
  });
  return NextResponse.json({ sessions });
});
