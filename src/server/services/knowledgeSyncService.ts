import { prisma } from "@/lib/prisma";
import { maintainedArticles, type KbArticleSpec } from "@/server/knowledge/kbCatalog";

const FIELDS = ["title", "category", "symptoms", "prerequisites", "procedure", "commands", "expectedResults", "alternatives", "escalationCriteria"] as const;

function content(a: KbArticleSpec) {
  return Object.fromEntries(FIELDS.map((f) => [f, a[f] ?? null])) as Record<(typeof FIELDS)[number], string | null>;
}

/**
 * Brings the Knowledge Base up to date with `kbCatalog`: adds missing articles with the
 * next KB numbers and rewrites maintained ones whose text changed. Idempotent, additive
 * and never destructive: nothing is deleted, numbers never change, and an article
 * someone edited in the Knowledge Base app (an UPDATE_KB_ARTICLE audit entry) is left
 * exactly as they wrote it. One system audit entry records what changed.
 */
export async function ensureKnowledgeBase(): Promise<{ created: string[]; updated: string[]; keptEdited: string[] }> {
  const specs = maintainedArticles();
  const existing = await prisma.knowledgeArticle.findMany();
  const byTitle = new Map(existing.map((a) => [a.title, a]));
  const edited = new Set((await prisma.auditEvent.findMany({ where: { action: "UPDATE_KB_ARTICLE" }, select: { targetId: true } })).map((e) => e.targetId));
  let seq = existing.reduce((max, a) => Math.max(max, parseInt(a.articleId.replace("KB", ""), 10) || 0), 0);
  const created: string[] = [];
  const updated: string[] = [];
  const keptEdited: string[] = [];

  for (const spec of specs) {
    const row = byTitle.get(spec.revises ?? spec.title) ?? byTitle.get(spec.title);
    const data = content(spec);
    if (!row) {
      seq += 1;
      const articleId = `KB${String(seq).padStart(4, "0")}`;
      const a = await prisma.knowledgeArticle.create({ data: { articleId, ...data, title: spec.title, category: spec.category, symptoms: spec.symptoms, procedure: spec.procedure } });
      byTitle.set(a.title, a);
      created.push(articleId);
      continue;
    }
    if (FIELDS.every((f) => (row[f] ?? null) === data[f])) continue;
    if (edited.has(row.id)) {
      keptEdited.push(row.articleId);
      continue;
    }
    await prisma.knowledgeArticle.update({ where: { id: row.id }, data: { ...data, title: spec.title, category: spec.category, symptoms: spec.symptoms, procedure: spec.procedure, lastUpdated: new Date() } });
    byTitle.set(spec.title, row);
    updated.push(row.articleId);
  }

  if (created.length || updated.length) {
    const system = await prisma.operator.findFirst({ where: { role: "ADMIN", deletedAt: null }, orderBy: { createdAt: "asc" } });
    if (system) {
      await prisma.auditEvent.create({
        data: {
          actorId: system.id,
          actorName: "System (Knowledge Base update)",
          action: "KB_SYNC",
          targetType: "KnowledgeArticle",
          targetId: "*",
          details: `Added ${created.length} article(s)${created.length ? ` (${created[0]}–${created[created.length - 1]})` : ""}; updated ${updated.length}${updated.length ? ` (${updated.join(", ")})` : ""}.${keptEdited.length ? ` Left ${keptEdited.length} hand-edited article(s) unchanged.` : ""}`,
        },
      });
    }
  }
  return { created, updated, keptEdited };
}
