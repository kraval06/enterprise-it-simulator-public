import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { endProcess, listProcesses } from "@/server/services/workstationService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ processes: await listProcesses(id) });
});

/** Task Manager "End task": { pid }. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  if (typeof body.pid !== "number") return NextResponse.json({ error: "pid (number) is required" }, { status: 400 });
  try {
    return NextResponse.json({ message: await endProcess(id, { pid: body.pid }, actor) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "End task failed" }, { status: 400 });
  }
});
