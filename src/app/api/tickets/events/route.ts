import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { recentLifecycleEvents } from "@/server/services/ticketLifecycleService";

/** Automatic resolve/reopen/close transitions since `since` — polled by the desktop
 * to show notifications wherever the technician happens to be working. */
export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const raw = new URL(req.url).searchParams.get("since");
  const since = raw ? new Date(raw) : new Date(Date.now() - 10_000);
  if (Number.isNaN(since.getTime())) return NextResponse.json({ error: "Invalid since" }, { status: 400 });
  const events = await recentLifecycleEvents(since);
  return NextResponse.json({
    now: new Date().toISOString(),
    events: events.map((e) => ({ id: e.id, action: e.action, details: e.details, timestamp: e.timestamp, ticket: e.ticket })),
  });
});
