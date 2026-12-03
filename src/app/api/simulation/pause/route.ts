import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { pauseSession } from "@/server/services/simulationService";

export const POST = withApiErrors(async () => {
  const actor = await requireOperator();
  try {
    return NextResponse.json({ session: await pauseSession(actor) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not pause the session" }, { status: 409 });
  }
});
