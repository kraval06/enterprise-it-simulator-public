import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { launchRemoteApp, listRemoteApps } from "@/server/services/remoteAppService";

/** GET → the computer's launchable apps; GET ?launch=<key> → what starting that app does. */
export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  const launch = req.nextUrl.searchParams.get("launch");
  if (!launch) return NextResponse.json({ apps: await listRemoteApps(id) });
  try {
    return NextResponse.json({ launch: await launchRemoteApp(id, launch) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Launch failed" }, { status: 400 });
  }
});
