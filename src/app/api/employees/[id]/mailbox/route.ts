import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { enableMailboxArchive, getMailbox, removeMailboxForwarding, setMailboxDelegate } from "@/server/services/deviceIssueService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ mailbox: await getMailbox(id) });
});

/** { action: "enable-archive" | "remove-forwarding" | "add-delegate" | "remove-delegate", username? } */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  try {
    if (b.action === "enable-archive") await enableMailboxArchive(id, actor);
    else if (b.action === "remove-forwarding") await removeMailboxForwarding(id, actor);
    else if (b.action === "add-delegate" || b.action === "remove-delegate") await setMailboxDelegate(id, String(b.username ?? ""), b.action === "add-delegate", actor);
    else return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    return NextResponse.json({ mailbox: await getMailbox(id) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Mailbox change failed" }, { status: 400 });
  }
});
