import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { getHardware, runHardwareDiagnostics } from "@/server/services/hardwareService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ hardware: await getHardware(id) });
});

/** Runs read-only OEM diagnostics. Nothing here changes hardware. */
export const POST = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const run = await runHardwareDiagnostics(id, actor);
  return NextResponse.json({ run, hardware: await getHardware(id) });
});
