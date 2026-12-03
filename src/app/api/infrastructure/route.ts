import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { INFRA_FIXES } from "@/lib/infrastructure";
import { applyInfraFix, listInfrastructure, renewCertificate, setInfraServiceRunning } from "@/server/services/infrastructureService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ resources: await listInfrastructure(), fixes: INFRA_FIXES });
});

/** { action: "start" | "stop", serviceId } | { action: "maintain", resourceId, fixId } | { action: "renew", certificateId } */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const b = await req.json().catch(() => ({}));
  try {
    let message: string;
    if (b.action === "start" || b.action === "stop") message = (await setInfraServiceRunning(String(b.serviceId ?? ""), b.action === "start", actor)).message;
    else if (b.action === "maintain") message = (await applyInfraFix(String(b.resourceId ?? ""), String(b.fixId ?? ""), actor)).message;
    else if (b.action === "renew") message = (await renewCertificate(String(b.certificateId ?? ""), actor)).message;
    else return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    return NextResponse.json({ message, resources: await listInfrastructure() });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Action failed" }, { status: 400 });
  }
});
