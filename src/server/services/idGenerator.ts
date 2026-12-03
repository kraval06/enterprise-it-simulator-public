import { prisma } from "@/lib/prisma";
import type { Prisma, PrismaClient } from "@prisma/client";
import { allHostnamePrefixes, org } from "@/lib/org";

/** Generates the next sequential ticket number for the given type, e.g. INC0001001 / REQ0001001. */
export async function nextTicketNumber(type: "INC" | "REQ", db: PrismaClient | Prisma.TransactionClient = prisma): Promise<string> {
  const latest = await db.ticket.findFirst({
    where: { type },
    orderBy: { number: "desc" },
  });
  const lastSeq = latest ? parseInt(latest.number.slice(3), 10) : 1000;
  const nextSeq = lastSeq + 1;
  return `${type}${String(nextSeq).padStart(7, "0")}`;
}

/** Generates the next sequential employee number, e.g. EMP10042. */
export async function nextEmployeeNumber(): Promise<string> {
  const latest = await prisma.employee.findFirst({
    orderBy: { employeeNumber: "desc" },
  });
  const lastSeq = latest ? parseInt(latest.employeeNumber.replace("EMP", ""), 10) : 10000;
  return `EMP${lastSeq + 1}`;
}

/** Generates the next sequential KB article ID, e.g. KB0051. */
export async function nextArticleId(): Promise<string> {
  const latest = await prisma.knowledgeArticle.findFirst({
    orderBy: { articleId: "desc" },
  });
  const lastSeq = latest ? parseInt(latest.articleId.replace("KB", ""), 10) : 0;
  return `KB${String(lastSeq + 1).padStart(4, "0")}`;
}

/**
 * The next asset tag, e.g. MRTA-AST-00201. Existing tags are never changed (they're printed
 * on the hardware); new ones use the current hostname prefix and continue the one number
 * sequence shared by every prefix the organization has used. Tags in any other format
 * (e.g. a test's TEST-SPARE-…) don't count.
 */
export async function nextAssetTag(db: PrismaClient | Prisma.TransactionClient = prisma): Promise<string> {
  const o = org();
  const prefixes = allHostnamePrefixes(o).map((p) => `${p}-AST-`);
  const tags = await db.asset.findMany({ where: { OR: prefixes.map((p) => ({ assetTag: { startsWith: p } })) }, select: { assetTag: true } });
  const lastSeq = tags.reduce((max, t) => {
    const m = /-AST-(\d+)$/.exec(t.assetTag);
    return m && prefixes.some((p) => t.assetTag.startsWith(p)) ? Math.max(max, Number(m[1])) : max;
  }, 0);
  return `${o.hostnamePrefix}-AST-${String(lastSeq + 1).padStart(5, "0")}`;
}

/** Human-readable, unique simulation session identifier, e.g. SIM-20261102-7KQ4XM.
 * Deliberately random (not sequential) — it identifies a run, not an ordering. */
export function generateSessionCode(now: Date = new Date()): string {
  const date = now.toISOString().slice(0, 10).replaceAll("-", "");
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase();
  return `SIM-${date}-${suffix}`;
}
