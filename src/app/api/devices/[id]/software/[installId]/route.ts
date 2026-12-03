import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { uninstallApp } from "@/server/services/deviceService";

export const DELETE = withApiErrors(async (_req: Request, { params }: { params: Promise<{ id: string; installId: string }> }) => {
  const actor = await requireOperator();
  const { installId } = await params;
  try {
    const result = await uninstallApp(installId, actor);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Uninstall failed" }, { status: 400 });
  }
});
