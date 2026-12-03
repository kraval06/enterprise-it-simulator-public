import { NextRequest, NextResponse } from "next/server";
import { requireEmployee } from "@/lib/portalAuth";
import { withApiErrors } from "@/lib/api";
import { decideAccessRequest, pendingApprovalsFor } from "@/server/services/accessRequestService";

/** Requests waiting for this employee's decision as a share owner. */
export const GET = withApiErrors(async () => {
  const { operator } = await requireEmployee();
  return NextResponse.json({ approvals: await pendingApprovalsFor(operator) });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const { operator } = await requireEmployee();
  const b = await req.json().catch(() => ({}));
  if (b.decision !== "APPROVE" && b.decision !== "DENY") return NextResponse.json({ error: "decision must be APPROVE or DENY" }, { status: 400 });
  await decideAccessRequest(String(b.requestId ?? ""), b.decision, b.note ?? null, operator);
  return NextResponse.json({ approvals: await pendingApprovalsFor(operator) });
});
