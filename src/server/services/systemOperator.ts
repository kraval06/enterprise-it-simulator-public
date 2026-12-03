import { prisma } from "@/lib/prisma";
import { hashPassword } from "@/lib/auth";
import { AUTOMATION_NAME, AUTOMATION_USERNAME } from "@/lib/automationIdentity";
import type { Operator } from "@prisma/client";

const SYSTEM_USERNAME = "system.monitor";

/** The seeded pseudo-operator used as the actor for every auto-generated ticket, the
 * fault it applies, and automatic ticket transitions. Never used to log in (isSystem
 * hides it from operator UIs). */
export async function ensureSystemOperator(): Promise<Operator> {
  const existing = await prisma.operator.findUnique({ where: { username: SYSTEM_USERNAME } });
  if (existing) return existing;
  const passwordHash = await hashPassword(`not-a-real-login-${Math.random().toString(36).slice(2)}`);
  return prisma.operator.create({
    data: { username: SYSTEM_USERNAME, passwordHash, displayName: "System Monitoring", role: "TECHNICIAN", isSystem: true },
  });
}

/** The "Automated Support" identity the automation executor acts as (same rules as above). */
export async function ensureAutomationOperator(): Promise<Operator> {
  const existing = await prisma.operator.findUnique({ where: { username: AUTOMATION_USERNAME } });
  if (existing) return existing;
  const passwordHash = await hashPassword(`not-a-real-login-${Math.random().toString(36).slice(2)}`);
  try {
    return await prisma.operator.create({ data: { username: AUTOMATION_USERNAME, passwordHash, displayName: AUTOMATION_NAME, role: "TECHNICIAN", isSystem: true } });
  } catch {
    return prisma.operator.findUniqueOrThrow({ where: { username: AUTOMATION_USERNAME } }); // created concurrently
  }
}
