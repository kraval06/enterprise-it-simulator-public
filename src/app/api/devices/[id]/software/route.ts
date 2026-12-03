import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { simulateSyncLatency, simulatedSyncFailed } from "@/lib/simulatedLatency";
import { deployApp } from "@/server/services/deviceService";

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));

  if (!body.appName || typeof body.appName !== "string") {
    return NextResponse.json({ error: "appName is required" }, { status: 400 });
  }

  // Simulated deployment latency/failure (spec section 18), same pattern as manual
  // sync — see simulatedLatency.ts. ~12% failure rate: deployments fail a bit more
  // often than a plain sync in practice (disk space, conflicting versions, etc.).
  await simulateSyncLatency(800, 2200);
  const failed = simulatedSyncFailed(0.12);

  try {
    // A failed deployment is still a successful API call that recorded a real FAILED
    // installation row (same pattern as "sync" returning 200 with complianceStatus:
    // NONCOMPLIANT) — the frontend decides toast tone from `installation.status`,
    // not from HTTP status, matching how a real Intune console reports deployments.
    const installation = await deployApp(id, { appName: body.appName.trim(), status: failed ? "FAILED" : "SUCCEEDED" }, actor);
    return NextResponse.json({ installation });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Deployment failed" }, { status: 400 });
  }
});
