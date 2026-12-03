import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireOperator } from "@/lib/auth";
import { AutomationError, automationStatus, takeOverAutomation } from "@/server/services/automationService";

/** GET: the ticket's Automated Support run. POST { action: "take-over" }: a technician takes the ticket over. */
export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ automation: await automationStatus(id) });
});

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  if (body.action !== "take-over") return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  try {
    await takeOverAutomation(id, actor);
  } catch (err) {
    if (err instanceof AutomationError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
  return NextResponse.json({ automation: await automationStatus(id) });
});
