import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { addComment } from "@/server/services/ticketService";
import { ConversationError, sendMessageToRequester } from "@/server/services/employeeConversationService";

/** INTERNAL = work note. CUSTOMER = message to the requester, who replies on their own
 * (scheduled server-side); awaitReply also moves an actionable ticket to Pending User. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json();

  if (!body.body) {
    return NextResponse.json({ error: "body is required" }, { status: 400 });
  }

  if (body.visibility === "CUSTOMER") {
    try {
      const result = await sendMessageToRequester(id, String(body.body), actor, { awaitReply: body.awaitReply === true });
      return NextResponse.json({ comment: result.comment, replyExpected: !!result.reply, noReplyReason: result.noReplyReason }, { status: 201 });
    } catch (err) {
      if (err instanceof ConversationError) return NextResponse.json({ error: err.message }, { status: 400 });
      throw err;
    }
  }

  const comment = await addComment(id, { authorType: "TECHNICIAN", authorName: actor.displayName, body: body.body, visibility: "INTERNAL" }, actor);
  return NextResponse.json({ comment }, { status: 201 });
});
