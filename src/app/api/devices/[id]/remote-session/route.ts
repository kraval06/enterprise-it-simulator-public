import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { connectRemoteSession, disconnectRemoteSession, evaluateRemoteAccess, type RemoteSessionMode } from "@/server/services/remoteAccessService";

const modeOf = (value: unknown): RemoteSessionMode => (value === "oob" ? "oob" : "rdp");

/** Is this session still possible? Polled by an open session; not audited. */
export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  return NextResponse.json(await evaluateRemoteAccess(id, actor, modeOf(req.nextUrl.searchParams.get("mode"))));
});

/** { action: "connect" | "disconnect", mode?: "rdp" | "oob" }. A refused connection is a normal result, not an HTTP error. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  if (body.action === "connect") return NextResponse.json(await connectRemoteSession(id, actor, modeOf(body.mode)));
  if (body.action === "disconnect") {
    await disconnectRemoteSession(id, actor, modeOf(body.mode));
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: 'action must be "connect" or "disconnect"' }, { status: 400 });
});
