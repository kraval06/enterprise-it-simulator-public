import { FILE_SHARES, DEPARTMENT_DRIVES_GPO, uncPathFor } from "@/server/scenarios/referenceData";
import { departmentGroupName } from "@/server/services/onboardingService";
import { applyUserPolicy, refreshIfStale } from "@/server/services/driveMapService";
import { refreshConnectivity } from "@/server/services/connectivityService";
import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * Session restart: puts a shared drive fault that has no org-wide baseline back to normal
 * for a ticket being removed from play (see simulationService.repairFailedCondition).
 * Restores the standard configuration only — never grants anyone extra access.
 */
export async function repairShareCondition(tx: Tx, kind: string, args: string[]): Promise<boolean> {
  switch (kind) {
    case "share_access": {
      const [employeeId, shareId] = args;
      await restoreShareAcl(tx, shareId);
      // A department member dropped from their own department group gets it back.
      const share = await tx.fileShare.findUnique({ where: { id: shareId } });
      const def = FILE_SHARES.find((d) => d.name === (share?.key ?? share?.name));
      const e = await tx.employee.findUnique({ where: { id: employeeId }, include: { department: true } });
      if (def?.department && e?.department && departmentGroupName(e.department.name) === def.department) {
        const g = await tx.securityGroup.findUnique({ where: { name: def.department } });
        if (g) await tx.groupMembership.upsert({ where: { employeeId_groupId: { employeeId, groupId: g.id } }, update: {}, create: { employeeId, groupId: g.id } });
      }
      return true;
    }
    case "drive_mapped": {
      const [employeeId, letter, shareId] = args;
      await restoreShareName(tx, shareId);
      await restoreDriveGpo(tx);
      await tx.driveMapping.deleteMany({ where: { employeeId, letter: `${letter}:` } });
      if (await tx.employee.findUnique({ where: { id: employeeId } })) await applyUserPolicy(employeeId, tx);
      return true;
    }
    case "share_reachable": {
      const [deviceId] = args;
      if (await tx.device.findUnique({ where: { id: deviceId } })) {
        await tx.device.update({ where: { id: deviceId }, data: { ethernetEnabled: true, wifiEnabled: true } });
        await refreshConnectivity(deviceId, tx);
      }
      return true;
    }
    case "folder_access": {
      const [, itemId] = args;
      await tx.shareItem.updateMany({ where: { id: itemId }, data: { inheritPermissions: true } });
      return true;
    }
    case "share_writable":
    case "dns_record_correct":
    case "network_resource_online":
      // resetInfrastructure (the org-wide baseline) covers these.
      return true;
    default:
      return false;
  }
}

/**
 * After the session reset's repairs: Group Policy drive maps are stored as last applied
 * (Employee.gpoDrivesJson), and a repair (a GPO link, a drive item, a group membership) changes
 * policy for people beyond a ticket's own requester. Anyone whose stored snapshot no longer
 * matches current policy gets it re-applied, so a fault that was reset doesn't live on in a
 * snapshot taken while it was in place. Matching snapshots are untouched. Returns how many changed.
 */
export async function refreshGpoDriveSnapshots(tx: Tx, now: Date): Promise<number> {
  const people = await tx.employee.findMany({ where: { gpoDrivesJson: { not: null }, deletedAt: null }, select: { id: true }, orderBy: { id: "asc" } });
  let changed = 0;
  for (const { id } of people) if (await refreshIfStale(id, tx, now)) changed++;
  return changed;
}

/** The standard ACL for one of the reference shares: Read/Modify groups and nesting. */
async function restoreShareAcl(tx: Tx, shareId: string) {
  const share = await tx.fileShare.findUnique({ where: { id: shareId } });
  const def = share && FILE_SHARES.find((d) => d.name === (share.key ?? share.name));
  if (!share || !def) return;
  const [read, modify] = await Promise.all([tx.securityGroup.findUnique({ where: { name: `FS-${def.name}-Read` } }), tx.securityGroup.findUnique({ where: { name: `FS-${def.name}-Modify` } })]);
  if (!read || !modify) return;
  for (const [g, s, n] of [[read, "READ", "READ"], [modify, "CHANGE", "MODIFY"]] as const) {
    await tx.sharePermission.upsert({ where: { shareId_groupId: { shareId, groupId: g.id } }, update: { access: s }, create: { shareId, groupId: g.id, access: s } });
    await tx.ntfsPermission.upsert({ where: { shareId_groupId_type: { shareId, groupId: g.id, type: "ALLOW" } }, update: { access: n }, create: { shareId, groupId: g.id, access: n, type: "ALLOW" } });
  }
  if (def.department) {
    const dept = await tx.securityGroup.findUnique({ where: { name: def.department } });
    if (dept) {
      await tx.nestedGroupMembership.upsert({ where: { parentGroupId_childGroupId: { parentGroupId: modify.id, childGroupId: dept.id } }, update: {}, create: { parentGroupId: modify.id, childGroupId: dept.id } });
      if (!def.readNested.includes(def.department)) await tx.nestedGroupMembership.deleteMany({ where: { parentGroupId: read.id, childGroupId: dept.id } });
    }
  }
}

/** Undo the scenario rename (<Name>-Dept); a deliberate admin rename is left alone. */
async function restoreShareName(tx: Tx, shareId: string) {
  const share = await tx.fileShare.findUnique({ where: { id: shareId } });
  if (!share?.key || share.name !== `${share.key}-Dept`) return;
  if (await tx.fileShare.findFirst({ where: { server: share.server, name: share.key, id: { not: share.id } } })) return;
  await tx.fileShare.update({ where: { id: share.id }, data: { name: share.key, uncPath: `\\\\${share.server}\\${share.key}` } });
}

/** The department drive-map GPO's items back to their standard letters and targets. */
async function restoreDriveGpo(tx: Tx) {
  const gpo = await tx.groupPolicyObject.findUnique({ where: { name: DEPARTMENT_DRIVES_GPO } });
  if (!gpo) return;
  const settings = JSON.parse(gpo.settingsJson || "{}") as { drives?: { letter: string; path: string; group: string | null }[] };
  let changed = false;
  for (const def of FILE_SHARES.filter((d) => d.letter)) {
    const path = uncPathFor(def.name);
    const item = settings.drives?.find((d) => d.path.toLowerCase() === path.toLowerCase());
    const group = def.name === "Public" ? null : `FS-${def.name}-Modify`;
    if (item && (item.letter !== def.letter || item.group !== group)) {
      item.letter = def.letter!;
      item.group = group;
      changed = true;
    }
  }
  if (changed) await tx.groupPolicyObject.update({ where: { id: gpo.id }, data: { settingsJson: JSON.stringify(settings) } });
}
