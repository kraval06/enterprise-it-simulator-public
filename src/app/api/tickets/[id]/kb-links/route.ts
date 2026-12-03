import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { linkArticleToTicket, unlinkArticleFromTicket } from "@/server/services/knowledgeService";

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json();
  if (!body.articleId) return NextResponse.json({ error: "articleId is required" }, { status: 400 });
  try {
    const link = await linkArticleToTicket(id, body.articleId, actor);
    return NextResponse.json({ link }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to link" }, { status: 400 });
  }
});

export const DELETE = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json();
  if (!body.articleId) return NextResponse.json({ error: "articleId is required" }, { status: 400 });
  await unlinkArticleFromTicket(id, body.articleId, actor);
  return NextResponse.json({ ok: true });
});
