import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { deletionImpact } from "@/server/services/operatorService";

/** What deleting this login would change (ticket counts for the confirmation dialog). */
export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator("ADMIN");
  const { id } = await params;
  try {
    return NextResponse.json(await deletionImpact(id));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Not found" }, { status: 404 });
  }
});
