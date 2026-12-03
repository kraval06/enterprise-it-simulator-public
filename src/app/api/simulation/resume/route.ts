import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { resumeSession } from "@/server/services/simulationService";

export const POST = withApiErrors(async () => {
  const actor = await requireOperator();
  try {
    return NextResponse.json({ session: await resumeSession(actor) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not resume the session" }, { status: 409 });
  }
});
