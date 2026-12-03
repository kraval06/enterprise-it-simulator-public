import { NextResponse, NextRequest } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { startAttempt } from "@/server/services/trainingService";

export const POST = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const attempt = await startAttempt(id, actor);
  return NextResponse.json({ attempt }, { status: 201 });
});
