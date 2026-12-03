import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { endSession } from "@/server/services/simulationService";

/** Start menu "End Session": finalizes the running session and returns its frozen
 * statistics. Requires `confirm: true` so a stray POST can't end someone's session. */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const body = await req.json().catch(() => ({}));
  if (body.confirm !== true) {
    return NextResponse.json({ error: "Ending a session requires explicit confirmation (confirm: true)." }, { status: 400 });
  }
  try {
    const stats = await endSession(actor);
    return NextResponse.json({ stats });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not end the session" }, { status: 409 });
  }
});
