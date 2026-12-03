import { NextResponse, NextRequest } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { toggleBookmark } from "@/server/services/knowledgeService";

export const POST = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const result = await toggleBookmark(id, actor);
  return NextResponse.json(result);
});
