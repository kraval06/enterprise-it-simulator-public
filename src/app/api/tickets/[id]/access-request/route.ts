import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { accessRequestForStaff, decideAccessRequest, fulfillAccessRequest, pendingApprovalsFor } from "@/server/services/accessRequestService";
import { prisma } from "@/lib/prisma";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  return NextResponse.json({ request: await accessRequestForStaff((await params).id, actor), myApprovals: (await pendingApprovalsFor(actor)).length });
});

/** { action: "approve" | "deny", note } (owner, or administrator with a reason) | { action: "fulfill" } (approved requests only). */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const ticketId = (await params).id;
  const r = await prisma.accessRequest.findUnique({ where: { ticketId } });
  if (!r) return NextResponse.json({ error: "This ticket isn't an access request." }, { status: 404 });
  const b = await req.json().catch(() => ({}));
  if (b.action === "approve" || b.action === "deny") await decideAccessRequest(r.id, b.action === "approve" ? "APPROVE" : "DENY", b.note ?? null, actor);
  else if (b.action === "fulfill") {
    const res = await fulfillAccessRequest(r.id, actor);
    return NextResponse.json({ request: await accessRequestForStaff(ticketId, actor), result: res });
  } else return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  return NextResponse.json({ request: await accessRequestForStaff(ticketId, actor) });
});
