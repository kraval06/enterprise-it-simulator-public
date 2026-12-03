import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { restartSimulation } from "@/server/services/simulationService";

/** Service Desk "Restart Simulation" — admin only (denials are audit-logged by
 * requireOperator). Ends the running session (its results are kept) and starts a fresh
 * one. Requires an explicit `confirm: true` so a stray or replayed POST can't. */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json().catch(() => ({}));
  if (body.confirm !== true) {
    return NextResponse.json({ error: "Restarting requires explicit confirmation (confirm: true)." }, { status: 400 });
  }
  try {
    const summary = await restartSimulation(actor, { ticketCount: body.ticketCount, difficulty: body.difficulty });
    return NextResponse.json({ summary });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Restart failed" }, { status: 409 });
  }
});
