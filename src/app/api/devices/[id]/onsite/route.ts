import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { reconnectCable } from "@/server/services/hardwareService";

/** A visit to the desk. Reachable from Network Connections because it reports the cable's state. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  if (b.action !== "reconnect-cable") return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  try {
    await reconnectCable(id, actor);
    return NextResponse.json({ message: "Cable reconnected." });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Action failed" }, { status: 400 });
  }
});
