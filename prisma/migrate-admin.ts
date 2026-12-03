/**
 * Brings an existing install's administrator login in line with the configured primary
 * administrator identity (MRTA_ADMIN_USERNAME / _FIRST_NAME / _LAST_NAME, default
 * `admin` / "IT Administrator"; see src/server/services/administratorAccount.ts) without
 * reseeding, and sets its password from MRTA_ADMIN_PASSWORD in the local, gitignored
 * .env. When a username other than `admin` is configured, a legacy `admin` Operator is
 * renamed in place — same id, so ticket assignments, audit history, bookmarks and
 * training attempts are preserved. If no account has the configured username, it is
 * created (this explicit command does that even when another administrator exists).
 *
 * Run with: npm run db:migrate-admin   (idempotent — safe to run repeatedly)
 */
import { PrismaClient } from "@prisma/client";
import {
  ensurePrimaryAdministrator,
  requireAdminPasswordFromEnv,
  primaryAdmin,
} from "@/server/services/administratorAccount";

try {
  process.loadEnvFile(".env");
} catch {
  // no .env file — rely on the inherited environment
}

const prisma = new PrismaClient();

async function main() {
  const password = requireAdminPasswordFromEnv();
  const result = await ensurePrimaryAdministrator({ password, syncPassword: true }, prisma);
  console.log(`Administrator account "${primaryAdmin().username}": ${result}.`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
