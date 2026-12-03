import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { addInvestigationNote, getMajorIncident, identifyRootCause, publishCommunication, setIncidentStatus, takeOwnership, type IncidentStatus } from "@/server/services/majorIncidentService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ incident: await getMajorIncident(id) });
});

/** { action: "own" | "note" | "identify" | "status" | "communicate", ... } */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  try {
    let message = "Saved.";
    let correct: boolean | undefined;
    switch (b.action) {
      case "own":
        await takeOwnership(id, actor);
        message = "You own this incident.";
        break;
      case "note":
        await addInvestigationNote(id, String(b.body ?? ""), actor);
        break;
      case "identify": {
        const r = await identifyRootCause(id, { resourceId: String(b.resourceId ?? ""), component: String(b.component ?? ""), explanation: b.explanation }, actor);
        message = r.message;
        correct = r.correct;
        break;
      }
      case "status":
        await setIncidentStatus(id, b.status as IncidentStatus, actor);
        message = `Status changed to ${b.status}.`;
        break;
      case "communicate": {
        const r = await publishCommunication(id, String(b.body ?? ""), actor);
        message = `Update sent to ${r.recipients} employee(s).`;
        break;
      }
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
    return NextResponse.json({ message, correct, incident: await getMajorIncident(id) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Action failed" }, { status: 400 });
  }
});
