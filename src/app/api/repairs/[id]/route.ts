import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { cancelWorkOrder, getWorkOrder, partsForWorkOrder, performOnSiteRepair, recordDiagnosis, reservePart, runHardwareDiagnostics, verifyRepair } from "@/server/services/hardwareService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ workOrder: await getWorkOrder(id), parts: await partsForWorkOrder(id) });
});

/** { action: "diagnostics" | "diagnose" | "reserve" | "repair" | "verify" | "cancel", ... } */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  try {
    let message = "Done.";
    let passed: boolean | undefined;
    switch (b.action) {
      case "diagnostics": {
        const wo = await getWorkOrder(id);
        const run = await runHardwareDiagnostics(wo.deviceId, actor, id);
        message = run.passed ? "Diagnostics passed." : "Diagnostics found problems.";
        break;
      }
      case "diagnose":
        await recordDiagnosis(id, String(b.findings ?? ""), actor);
        message = "Diagnosis recorded.";
        break;
      case "reserve":
        await reservePart(id, String(b.partId ?? ""), actor);
        message = "Part reserved.";
        break;
      case "repair":
        await performOnSiteRepair(id, actor);
        message = "On-site repair done. Run post-repair diagnostics.";
        break;
      case "verify": {
        const r = await verifyRepair(id, actor);
        message = r.message;
        passed = r.passed;
        break;
      }
      case "cancel":
        await cancelWorkOrder(id, actor);
        message = "Work order cancelled.";
        break;
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
    return NextResponse.json({ message, passed, workOrder: await getWorkOrder(id), parts: await partsForWorkOrder(id) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Action failed" }, { status: 400 });
  }
});
