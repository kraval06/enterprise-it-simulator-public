import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { updateArticle, deleteArticle } from "@/server/services/knowledgeService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const article = await prisma.knowledgeArticle.findUnique({
    where: { id },
    include: {
      bookmarks: { where: { operatorId: actor.id } },
      ticketLinks: { include: { ticket: { select: { id: true, number: true, shortDescription: true, status: true } } } },
    },
  });
  if (!article) return NextResponse.json({ error: "Article not found" }, { status: 404 });
  return NextResponse.json({ article: { ...article, isBookmarked: article.bookmarks.length > 0 } });
});

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json();
  const article = await updateArticle(id, body, actor);
  return NextResponse.json({ article });
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  await deleteArticle(id, actor);
  return NextResponse.json({ ok: true });
});
