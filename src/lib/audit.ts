import { prisma } from "@/lib/prisma";
import type { Operator, Prisma, PrismaClient } from "@prisma/client";

export async function logAudit(params: {
  actor: Operator;
  action: string;
  targetType: string;
  targetId?: string;
  details?: string;
  success?: boolean;
  relatedId?: string;
}, db: PrismaClient | Prisma.TransactionClient = prisma) {
  const { actor, action, targetType, targetId, details, success = true, relatedId } = params;
  await db.auditEvent.create({
    data: {
      actorId: actor.id,
      actorName: actor.displayName,
      action,
      targetType,
      targetId,
      details,
      success,
      relatedId,
    },
  });
}
