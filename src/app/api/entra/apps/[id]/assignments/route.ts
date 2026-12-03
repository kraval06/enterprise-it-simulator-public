import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { assignApp } from "@/server/services/entraAccessService";

/** { employeeId } or { groupId }. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  try {
    return NextResponse.json({ assignment: await assignApp(id, { employeeId: body.employeeId || undefined, groupId: body.groupId || undefined }, actor) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Request failed" }, { status: 400 });
  }
});
