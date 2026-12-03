import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { getSystemTools, runMaintenance } from "@/server/services/deviceIssueService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json(await getSystemTools(id));
});

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  try {
    const r = await runMaintenance(id, String(b.op ?? ""), actor);
    return NextResponse.json({ ...r, ...(await getSystemTools(id)) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Maintenance failed" }, { status: 400 });
  }
});
