import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { checkForUpdates, getUpdateState, installUpdates, setUpdatesPaused } from "@/server/services/windowsUpdateService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ updates: await getUpdateState(id) });
});

/** Settings > Windows Update: { action: "check" | "install" | "pause" | "resume", kbs?, days? }. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  try {
    switch (body.action) {
      case "check":
        return NextResponse.json({ updates: await checkForUpdates(id, actor) });
      case "install":
        return NextResponse.json({ updates: await installUpdates(id, Array.isArray(body.kbs) ? body.kbs.map(String) : "all", actor) });
      case "pause": {
        const days = Number(body.days ?? 7);
        if (![7, 14, 21, 28, 35].includes(days)) return NextResponse.json({ error: "days must be 7, 14, 21, 28 or 35" }, { status: 400 });
        return NextResponse.json({ updates: await setUpdatesPaused(id, days, actor) });
      }
      case "resume":
        return NextResponse.json({ updates: await setUpdatesPaused(id, null, actor) });
      default:
        return NextResponse.json({ error: "action must be one of: check, install, pause, resume" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Windows Update failed" }, { status: 409 });
  }
});
