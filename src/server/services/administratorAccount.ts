import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import type { Prisma, PrismaClient } from "@prisma/client";
import { distinguishedName, emailFor } from "@/lib/org";

/**
 * The primary administrator account — one identity used in two places:
 *  - the `Operator` login (username/password/role), and
 *  - a matching `Employee` record so the administrator also appears in the Employee
 *    Directory / ADUC / Entra like every other member of IT staff.
 *
 * The password is never hardcoded: it is read from MRTA_ADMIN_PASSWORD, which lives in
 * the gitignored `.env` (see `.env.example`). It's hashed with the same bcrypt cost the
 * rest of the app uses (src/lib/auth.ts hashPassword) and never logged or returned.
 *
 * The identity is a generic, fictional one by default: `admin`, "IT Administrator" (the
 * same administrator the Spring baseline has). A local install can choose its own with
 * MRTA_ADMIN_USERNAME / MRTA_ADMIN_FIRST_NAME / MRTA_ADMIN_LAST_NAME in `.env`; an
 * existing database whose administrator has another username must set them, or startup
 * leaves its administrator alone and says so (it never creates a second one).
 *
 * When a different username is configured, `npm run db:migrate-admin` renames a database's
 * `admin` login in place (same Operator id), so ticket assignments, audit events,
 * bookmarks and training attempts all stay attached.
 */

export const DEFAULT_ADMIN_USERNAME = "admin";
export const DEFAULT_ADMIN_FIRST_NAME = "IT";
export const DEFAULT_ADMIN_LAST_NAME = "Administrator";
export const LEGACY_ADMIN_USERNAME = "admin";
export const ADMIN_PASSWORD_ENV = "MRTA_ADMIN_PASSWORD";

export type AdminIdentity = { username: string; firstName: string; lastName: string; displayName: string };

function envValue(name: string): string | null {
  const v = process.env[name]?.trim();
  return v ? v : null;
}

/** The configured primary administrator (read on each call: `.env` may be loaded after this module). */
export function primaryAdmin(): AdminIdentity {
  const firstName = envValue("MRTA_ADMIN_FIRST_NAME") ?? DEFAULT_ADMIN_FIRST_NAME;
  const lastName = envValue("MRTA_ADMIN_LAST_NAME") ?? DEFAULT_ADMIN_LAST_NAME;
  return { username: envValue("MRTA_ADMIN_USERNAME") ?? DEFAULT_ADMIN_USERNAME, firstName, lastName, displayName: `${firstName} ${lastName}` };
}

const BCRYPT_ROUNDS = 10; // matches src/lib/auth.ts hashPassword()

type Db = Prisma.TransactionClient | PrismaClient;

/** Reads the local administrator password from the environment (never from source). */
export function readAdminPasswordFromEnv(): string | null {
  const value = process.env[ADMIN_PASSWORD_ENV];
  return value && value.length > 0 ? value : null;
}

export function requireAdminPasswordFromEnv(): string {
  const value = readAdminPasswordFromEnv();
  if (!value) {
    throw new Error(
      `${ADMIN_PASSWORD_ENV} is not set. Add it to your local, gitignored .env file (see .env.example) before seeding or migrating the administrator account.`
    );
  }
  return value;
}

export type AdminMigrationResult = "created" | "migrated" | "merged" | "password-updated" | "unchanged" | "kept-existing";

/**
 * Idempotently makes the primary administrator account match the expected identity.
 *
 * (`primary` below is the configured username. The two legacy steps apply only when it isn't `admin`, and only on
 * the explicit path, `syncPassword`: startup never renames, merges or deletes an account.)
 *  - legacy `admin` exists, `primary` doesn't → rename the legacy row in place (keeps its
 *    id and therefore every relationship), set the display name, set the new password
 *    hash, sign out its existing sessions, and rewrite the historical display-name
 *    strings (audit actorName, ticket activity actor, technician work-note author).
 *  - both exist (e.g. someone created `primary` by hand) → move the legacy row's tickets,
 *    audit events, bookmarks and training attempts onto `primary`, then delete legacy.
 *  - only `primary` exists → ensure its role; the display name and the password are
 *    only changed when `syncPassword` is set (the explicit `npm run db:migrate-admin`
 *    path), so a server restart never silently renames an account or overrides a password.
 *  - neither exists → create it (requires a password). On the startup path (no
 *    `syncPassword`) a database that already has another administrator is left as it is
 *    ("kept-existing"): that is an existing install whose `.env` doesn't name its
 *    administrator, and creating a second one would change its data.
 */
export async function ensurePrimaryAdministrator(
  options: { password: string | null; syncPassword?: boolean },
  db: PrismaClient = prisma,
  identity: AdminIdentity = primaryAdmin()
): Promise<AdminMigrationResult> {
  const adminUsername = identity.username;
  const adminDisplayName = identity.displayName;
  // Renaming or merging a legacy login is only done on the explicit command, never at startup.
  const legacy =
    adminUsername === LEGACY_ADMIN_USERNAME || !options.syncPassword ? null : await db.operator.findUnique({ where: { username: LEGACY_ADMIN_USERNAME } });
  const current = await db.operator.findUnique({ where: { username: adminUsername } });
  const passwordHash = options.password ? await bcrypt.hash(options.password, BCRYPT_ROUNDS) : null;

  let result: AdminMigrationResult = "unchanged";

  if (legacy && !current) {
    if (!passwordHash) {
      throw new Error(`Cannot migrate the legacy "${LEGACY_ADMIN_USERNAME}" account without ${ADMIN_PASSWORD_ENV}.`);
    }
    await db.$transaction(async (tx) => {
      await tx.operator.update({
        where: { id: legacy.id },
        data: { username: adminUsername, displayName: adminDisplayName, passwordHash, role: "ADMIN" },
      });
      // Credentials changed — any session minted under the old login must re-authenticate.
      await tx.session.deleteMany({ where: { operatorId: legacy.id } });
      await renameHistoricalActor(tx, legacy.id, legacy.displayName, adminDisplayName);
    });
    result = "migrated";
  } else if (legacy && current) {
    await db.$transaction(async (tx) => {
      await tx.ticket.updateMany({ where: { assignedTechnicianId: legacy.id }, data: { assignedTechnicianId: current.id } });
      await tx.auditEvent.updateMany({ where: { actorId: legacy.id }, data: { actorId: current.id } });
      await tx.trainingAttempt.updateMany({ where: { operatorId: legacy.id }, data: { operatorId: current.id } });
      const legacyBookmarks = await tx.articleBookmark.findMany({ where: { operatorId: legacy.id } });
      for (const b of legacyBookmarks) {
        const dup = await tx.articleBookmark.findUnique({ where: { operatorId_articleId: { operatorId: current.id, articleId: b.articleId } } });
        if (dup) await tx.articleBookmark.delete({ where: { id: b.id } });
        else await tx.articleBookmark.update({ where: { id: b.id }, data: { operatorId: current.id } });
      }
      await renameHistoricalActor(tx, current.id, legacy.displayName, adminDisplayName);
      await tx.operator.delete({ where: { id: legacy.id } });
      await tx.operator.update({
        where: { id: current.id },
        data: { displayName: adminDisplayName, role: "ADMIN", ...(passwordHash && options.syncPassword ? { passwordHash } : {}) },
      });
    });
    result = "merged";
  } else if (current) {
    const rename = !!options.syncPassword && current.displayName !== adminDisplayName;
    const needsIdentityFix = rename || current.role !== "ADMIN";
    const needsPassword = !!options.password && !!options.syncPassword && !(await bcrypt.compare(options.password, current.passwordHash));
    if (needsIdentityFix || needsPassword) {
      await db.$transaction(async (tx) => {
        await tx.operator.update({
          where: { id: current.id },
          data: { ...(rename ? { displayName: adminDisplayName } : {}), role: "ADMIN", ...(needsPassword && passwordHash ? { passwordHash } : {}) },
        });
        if (needsPassword) await tx.session.deleteMany({ where: { operatorId: current.id } });
        if (rename) await renameHistoricalActor(tx, current.id, current.displayName, adminDisplayName);
      });
      result = needsPassword ? "password-updated" : "migrated";
    }
  } else {
    if (!options.syncPassword) {
      const others = await db.operator.count({ where: { role: "ADMIN", isSystem: false, deletedAt: null } });
      if (others > 0) return "kept-existing";
    }
    if (!passwordHash) {
      throw new Error(`Cannot create the administrator account without ${ADMIN_PASSWORD_ENV}.`);
    }
    await db.operator.create({
      data: { username: adminUsername, passwordHash, displayName: adminDisplayName, role: "ADMIN" },
    });
    result = "created";
  }

  await ensureAdministratorEmployee(db, identity);
  return result;
}

/** Rewrites free-text display-name snapshots (which aren't foreign keys) from the old
 * administrator name to the new one, so audit history and ticket timelines read
 * consistently. Scoped by actorId where one exists; by exact old name otherwise. */
async function renameHistoricalActor(tx: Db, operatorId: string, oldDisplayName: string, adminDisplayName: string) {
  if (oldDisplayName === adminDisplayName) return;
  await tx.auditEvent.updateMany({ where: { actorId: operatorId }, data: { actorName: adminDisplayName } });
  await tx.ticketActivity.updateMany({ where: { actor: oldDisplayName }, data: { actor: adminDisplayName } });
  await tx.ticketComment.updateMany({ where: { authorName: oldDisplayName, authorType: "TECHNICIAN" }, data: { authorName: adminDisplayName } });
  await tx.assetMaintenanceEvent.updateMany({ where: { performedBy: oldDisplayName }, data: { performedBy: adminDisplayName } });
}

/**
 * Ensures the administrator has an AD/Entra employee record in the IT department
 * (Employee Directory, ADUC, Entra). Idempotent: does nothing if an employee with the
 * administrator's username already exists. Uses no randomness, so calling it from the
 * deterministic seed script doesn't perturb faker's sequence.
 */
export async function ensureAdministratorEmployee(db: Db = prisma, identity: AdminIdentity = primaryAdmin()) {
  const { username: adminUsername, displayName: adminDisplayName, firstName: adminFirstName, lastName: adminLastName } = identity;
  const existing = await db.employee.findUnique({ where: { username: adminUsername } });
  if (existing) return existing;

  const department = await db.department.findFirst({ where: { name: "Information Technology" } });
  const ou = await db.organizationalUnit.findFirst({ where: { name: "Information Technology", parentId: null } });
  const director = department
    ? await db.employee.findFirst({ where: { departmentId: department.id, jobTitle: "IT Director" } })
    : null;
  const latest = await db.employee.findFirst({ orderBy: { employeeNumber: "desc" } });
  const seq = latest ? parseInt(latest.employeeNumber.replace("EMP", ""), 10) + 1 : 10001;
  const now = new Date();

  const employee = await db.employee.create({
    data: {
      employeeNumber: `EMP${seq}`,
      firstName: adminFirstName,
      lastName: adminLastName,
      displayName: adminDisplayName,
      jobTitle: "Systems Administrator",
      email: emailFor(adminUsername),
      username: adminUsername,
      officeLocation: "IT Data Center Annex",
      phoneExtension: String(1000 + seq).slice(-4),
      departmentId: department?.id ?? null,
      organizationalUnitId: ou?.id ?? null,
      managerId: director?.id ?? null,
      adDistinguishedName: distinguishedName(adminDisplayName, "InformationTechnology"),
      adPasswordLastSet: now,
      adLastLogon: now,
      entraSynced: true,
      entraObjectId: `entra-${seq}`,
      entraEnabled: true,
      entraLastSync: now,
      entraMfaRegistered: true,
    },
  });

  for (const groupName of ["All-Employees", "IT-SystemAdmins", "Domain Admins", "VPN-Users"]) {
    const group = await db.securityGroup.findFirst({ where: { name: groupName } });
    if (group) await db.groupMembership.create({ data: { employeeId: employee.id, groupId: group.id } });
  }
  return employee;
}
