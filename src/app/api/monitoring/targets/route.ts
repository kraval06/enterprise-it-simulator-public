import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { listAlerts, supportedSensors, unmonitoredTargets } from "@/server/services/monitoringService";

/** ?deviceKind=&targetId= → sensors that target supports; ?alerts=all → alert history; otherwise unmonitored targets. */
export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const q = new URL(req.url).searchParams;
  if (q.get("alerts")) return NextResponse.json({ alerts: await listAlerts(q.get("alerts") === "all" ? {} : { status: q.get("alerts")! }) });
  if (q.get("targetId")) return NextResponse.json({ sensors: await supportedSensors(q.get("deviceKind") ?? "", q.get("targetId")!) });
  return NextResponse.json({ targets: await unmonitoredTargets() });
});
