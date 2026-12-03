import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { getGeneratorStatus, setGeneratorEnabled, setWorkloadSettings, resetWorkloadSettings } from "@/lib/ticketGeneratorScheduler";
import { getActiveSimulationSession } from "@/server/services/simulationService";

export const GET = withApiErrors(async () => {
  await requireOperator("ADMIN");
  return NextResponse.json({ state: await getGeneratorStatus(), session: await getActiveSimulationSession() });
});

/** Body: { enabled?: boolean } | { difficulty, settings } (one difficulty's workload
 * settings) | { resetWorkload: true }. */
export const PATCH = withApiErrors(async (req: Request) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json();
  try {
    if (typeof body.enabled === "boolean") await setGeneratorEnabled(body.enabled, actor);
    if (body.difficulty && body.settings) await setWorkloadSettings(body.difficulty, body.settings, actor);
    if (body.resetWorkload === true) await resetWorkloadSettings(actor);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 });
  }
  return NextResponse.json({ state: await getGeneratorStatus(), session: await getActiveSimulationSession() });
});
