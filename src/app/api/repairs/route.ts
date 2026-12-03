import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createWorkOrder, listWorkOrders } from "@/server/services/hardwareService";
import { getActiveSimulationSession } from "@/server/services/simulationService";

export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const q = req.nextUrl.searchParams;
  const session = q.get("scope") === "all" || q.get("ticketId") || q.get("deviceId") ? null : await getActiveSimulationSession();
  return NextResponse.json({ workOrders: await listWorkOrders({ sessionId: session?.id, ticketId: q.get("ticketId") ?? undefined, deviceId: q.get("deviceId") ?? undefined }) });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const b = await req.json().catch(() => ({}));
  try {
    const workOrder = await createWorkOrder({ deviceId: String(b.deviceId ?? ""), ticketId: b.ticketId ?? null, componentKind: String(b.componentKind ?? ""), repairType: b.repairType === "SERVICE" ? "SERVICE" : "REPLACE", faultDescription: String(b.faultDescription ?? "") }, actor);
    return NextResponse.json({ workOrder }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not create the work order" }, { status: 400 });
  }
});
