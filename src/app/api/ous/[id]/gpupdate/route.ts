import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { simulateGpUpdate } from "@/server/services/gpoService";

export const POST = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  const report = await simulateGpUpdate(id);
  return NextResponse.json({ report });
});
