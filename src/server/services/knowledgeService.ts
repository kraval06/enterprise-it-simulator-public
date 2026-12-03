import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { nextArticleId } from "@/server/services/idGenerator";
import type { Operator } from "@prisma/client";

export async function createArticle(
  input: {
    title: string;
    category: string;
    symptoms: string;
    prerequisites?: string;
    procedure: string;
    commands?: string;
    expectedResults?: string;
    alternatives?: string;
    escalationCriteria?: string;
    isDraft?: boolean;
  },
  actor: Operator
) {
  const articleId = await nextArticleId();
  const article = await prisma.knowledgeArticle.create({
    data: { articleId, ...input },
  });
  await logAudit({ actor, action: "CREATE_KB_ARTICLE", targetType: "KnowledgeArticle", targetId: article.id, details: `${article.articleId}: ${article.title}` });
  return article;
}

export async function updateArticle(
  id: string,
  input: Partial<{
    title: string;
    category: string;
    symptoms: string;
    prerequisites: string | null;
    procedure: string;
    commands: string | null;
    expectedResults: string | null;
    alternatives: string | null;
    escalationCriteria: string | null;
    isDraft: boolean;
  }>,
  actor: Operator
) {
  const article = await prisma.knowledgeArticle.update({
    where: { id },
    data: { ...input, lastUpdated: new Date() },
  });
  await logAudit({ actor, action: "UPDATE_KB_ARTICLE", targetType: "KnowledgeArticle", targetId: id, details: article.articleId });
  return article;
}

export async function deleteArticle(id: string, actor: Operator) {
  const article = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id } });
  await prisma.knowledgeArticle.delete({ where: { id } });
  await logAudit({ actor, action: "DELETE_KB_ARTICLE", targetType: "KnowledgeArticle", targetId: id, details: `${article.articleId}: ${article.title}` });
}

export async function toggleBookmark(articleId: string, actor: Operator) {
  const existing = await prisma.articleBookmark.findUnique({ where: { operatorId_articleId: { operatorId: actor.id, articleId } } });
  if (existing) {
    await prisma.articleBookmark.delete({ where: { id: existing.id } });
    return { bookmarked: false };
  }
  await prisma.articleBookmark.create({ data: { operatorId: actor.id, articleId } });
  return { bookmarked: true };
}

export async function linkArticleToTicket(ticketId: string, articleId: string, actor: Operator) {
  const existing = await prisma.ticketKnowledgeLink.findUnique({ where: { ticketId_articleId: { ticketId, articleId } } });
  if (existing) throw new Error("This article is already linked to this ticket.");
  const link = await prisma.ticketKnowledgeLink.create({ data: { ticketId, articleId } });
  const article = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: articleId } });
  await logAudit({ actor, action: "LINK_KB_ARTICLE", targetType: "Ticket", targetId: ticketId, details: `Linked ${article.articleId}: ${article.title}` });
  return link;
}

export async function unlinkArticleFromTicket(ticketId: string, articleId: string, actor: Operator) {
  await prisma.ticketKnowledgeLink.delete({ where: { ticketId_articleId: { ticketId, articleId } } });
  await logAudit({ actor, action: "UNLINK_KB_ARTICLE", targetType: "Ticket", targetId: ticketId, details: articleId });
}

/** Pre-fills a new draft KB article from a resolved ticket's own description and resolution notes. */
export async function convertTicketToDraftArticle(ticketId: string, actor: Operator) {
  const ticket = await prisma.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    include: { activity: { orderBy: { timestamp: "asc" } } },
  });
  if (!["RESOLVED", "CLOSED"].includes(ticket.status)) {
    throw new Error("Only resolved or closed tickets can be converted into a draft article.");
  }

  const articleId = await nextArticleId();
  const procedureSteps = ticket.activity.map((a) => `- ${a.action.replaceAll("_", " ")}${a.details ? `: ${a.details}` : ""}`).join("\n");

  const article = await prisma.knowledgeArticle.create({
    data: {
      articleId,
      title: `Draft: ${ticket.shortDescription}`,
      category: ticket.category,
      symptoms: ticket.description,
      procedure: `${ticket.resolutionNotes ?? "(resolution notes not recorded)"}\n\nActivity log from ${ticket.number}:\n${procedureSteps}`,
      isDraft: true,
    },
  });
  await prisma.ticketKnowledgeLink.create({ data: { ticketId, articleId: article.id } });
  await logAudit({ actor, action: "CONVERT_TICKET_TO_KB_DRAFT", targetType: "Ticket", targetId: ticketId, details: `Created draft ${article.articleId} from ${ticket.number}` });
  return article;
}
