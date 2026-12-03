import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { assessAction } from "@/server/services/mistakeService";

/** What the confirmation dialog says before a risky change. Changes nothing. */
export const POST = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const b = await req.json().catch(() => ({}));
  return NextResponse.json(await assessAction(String(b.action ?? ""), Array.isArray(b.targetIds) ? b.targetIds.map(String) : []));
});
