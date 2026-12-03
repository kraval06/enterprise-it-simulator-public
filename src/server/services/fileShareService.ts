import { prisma } from "@/lib/prisma";
import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * Effective file share access. Permissions are granted to security groups only
 * (AGDLP), so an employee's access to a share is derived — never stored:
 *
 *   1. Groups: every group they're a direct member of, plus every group those groups
 *      are nested inside (transitively — NestedGroupMembership childGroup ⊂ parentGroup).
 *   2. Share permission: the highest READ/CHANGE/FULL granted to any of those groups.
 *   3. NTFS permission: the highest READ/MODIFY/FULL_CONTROL ALLOW granted to them.
 *   4. Effective = the lower of the two (exactly how Windows combines share and NTFS
 *      permissions), then capped by any NTFS DENY entry: DENY READ removes all access,
 *      DENY MODIFY caps it at Read.
 *
 * The share_access resolution check, the share access ticket generator, the hints, and
 * the Network Administration "File Shares" effective-access tool all call this.
 */

export type AccessLevel = "NONE" | "READ" | "MODIFY" | "FULL_CONTROL";
export const ACCESS_RANK: Record<AccessLevel, number> = { NONE: 0, READ: 1, MODIFY: 2, FULL_CONTROL: 3 };
export const ACCESS_LABEL: Record<AccessLevel, string> = { NONE: "No access", READ: "Read", MODIFY: "Modify", FULL_CONTROL: "Full Control" };
const SHARE_TO_LEVEL: Record<string, AccessLevel> = { READ: "READ", CHANGE: "MODIFY", FULL: "FULL_CONTROL" };

type Db = PrismaClient | Prisma.TransactionClient;

function maxLevel(levels: AccessLevel[]): AccessLevel {
  return levels.reduce<AccessLevel>((best, l) => (ACCESS_RANK[l] > ACCESS_RANK[best] ? l : best), "NONE");
}

/** Direct + transitively nested group ids for an employee. */
export async function effectiveGroupIds(employeeId: string, db: Db = prisma): Promise<Set<string>> {
  const direct = await db.groupMembership.findMany({ where: { employeeId }, select: { groupId: true } });
  const nesting = await db.nestedGroupMembership.findMany({ select: { parentGroupId: true, childGroupId: true } });
  const parentsOf = new Map<string, string[]>();
  for (const n of nesting) parentsOf.set(n.childGroupId, [...(parentsOf.get(n.childGroupId) ?? []), n.parentGroupId]);
  const result = new Set<string>();
  const queue = direct.map((d) => d.groupId);
  while (queue.length) {
    const g = queue.pop()!;
    if (result.has(g)) continue;
    result.add(g);
    queue.push(...(parentsOf.get(g) ?? []));
  }
  return result;
}

export interface EffectiveShareAccess {
  level: AccessLevel;
  shareLevel: AccessLevel;
  ntfsLevel: AccessLevel;
  /** Groups (by name) whose ALLOW entries contribute to the effective level. */
  grantedVia: string[];
  /** Groups (by name) with a DENY entry that applies to this employee. */
  deniedBy: { group: string; access: string }[];
}

export async function effectiveShareAccess(employeeId: string, shareId: string, db: Db = prisma): Promise<EffectiveShareAccess> {
  return effectiveAccessAt(employeeId, shareId, [], db);
}

type AclEntry = { groupId: string; access: string; type: string; group: { name: string } };

/**
 * Effective access at a folder inside a share. `folderIds` is the chain of folders from
 * the share root down to the target (empty = the share root). NTFS entries flow down the
 * tree: each folder adds its own explicit entries to what it inherits, unless inheritance
 * is disabled on it, in which case only its own entries apply from there down. The share
 * permission still caps the result, and DENY still wins.
 */
export async function effectiveAccessAt(employeeId: string, shareId: string, folderIds: string[], db: Db = prisma, groupIds?: Set<string>): Promise<EffectiveShareAccess> {
  const groups = groupIds ?? (await effectiveGroupIds(employeeId, db));
  const share = await db.fileShare.findUniqueOrThrow({
    where: { id: shareId },
    include: { sharePermissions: { include: { group: true } }, ntfsPermissions: { include: { group: true } } },
  });
  let acl: AclEntry[] = share.ntfsPermissions;
  if (folderIds.length) {
    const folders = await db.shareItem.findMany({ where: { id: { in: folderIds } }, include: { permissions: { include: { group: true } } } });
    for (const id of folderIds) {
      const f = folders.find((x) => x.id === id);
      if (!f) continue;
      acl = f.inheritPermissions ? [...acl, ...f.permissions] : [...f.permissions];
    }
  }
  const sharePerms = share.sharePermissions.filter((p) => groups.has(p.groupId));
  const allow = acl.filter((p) => p.type === "ALLOW" && groups.has(p.groupId));
  const deny = acl.filter((p) => p.type === "DENY" && groups.has(p.groupId));

  const shareLevel = maxLevel(sharePerms.map((p) => SHARE_TO_LEVEL[p.access] ?? "NONE"));
  const ntfsLevel = maxLevel(allow.map((p) => p.access as AccessLevel));
  let level: AccessLevel = ACCESS_RANK[shareLevel] < ACCESS_RANK[ntfsLevel] ? shareLevel : ntfsLevel;
  for (const d of deny) {
    if (d.access === "READ" || d.access === "FULL_CONTROL") level = "NONE";
    else if (d.access === "MODIFY" && ACCESS_RANK[level] > ACCESS_RANK.READ) level = "READ";
  }
  return {
    level,
    shareLevel,
    ntfsLevel,
    grantedVia: level === "NONE" ? [] : [...new Set(allow.filter((p) => ACCESS_RANK[p.access as AccessLevel] >= ACCESS_RANK[level]).map((p) => p.group.name))],
    deniedBy: deny.map((d) => ({ group: d.group.name, access: d.access })),
  };
}

/** The ALLOW group that grants exactly `level` on the share (the approved group a
 * request for that level should be fulfilled with). */
export async function approvedGroupFor(shareId: string, level: AccessLevel, db: Db = prisma) {
  const perm = await db.ntfsPermission.findFirst({
    where: { shareId, type: "ALLOW", access: level, group: { name: { startsWith: "FS-" } } },
    include: { group: true },
  });
  return perm?.group ?? null;
}

export async function listFileShares() {
  return prisma.fileShare.findMany({
    orderBy: { name: "asc" },
    include: {
      sharePermissions: { include: { group: { select: { id: true, name: true } } } },
      ntfsPermissions: { include: { group: { select: { id: true, name: true } } } },
    },
  });
}
