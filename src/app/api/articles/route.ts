import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createArticle } from "@/server/services/knowledgeService";

export const GET = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q")?.trim();
  const category = searchParams.get("category") ?? undefined;
  const bookmarkedOnly = searchParams.get("bookmarked") === "true";

  const articles = await prisma.knowledgeArticle.findMany({
    where: {
      AND: [
        q ? { OR: [{ title: { contains: q } }, { symptoms: { contains: q } }, { category: { contains: q } }] } : {},
        category ? { category } : {},
        bookmarkedOnly ? { bookmarks: { some: { operatorId: actor.id } } } : {},
      ],
    },
    include: { bookmarks: { where: { operatorId: actor.id } } },
    orderBy: { articleId: "asc" },
    take: 500,
  });

  return NextResponse.json({
    articles: articles.map((a) => ({ ...a, isBookmarked: a.bookmarks.length > 0, bookmarks: undefined })),
  });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json();
  if (!body.title || !body.category || !body.symptoms || !body.procedure) {
    return NextResponse.json({ error: "title, category, symptoms, and procedure are required" }, { status: 400 });
  }
  const article = await createArticle(body, actor);
  return NextResponse.json({ article }, { status: 201 });
});
