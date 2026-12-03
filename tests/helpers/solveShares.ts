/**
 * Test helper: real fixes for the shared drive and file server checks, through the same
 * services File Server Manager, ADUC, Group Policy, Explorer and the terminal call.
 */
import { prisma } from "../../src/lib/prisma";
import type { Operator } from "@prisma/client";
import { ACCESS_RANK, effectiveGroupIds, effectiveShareAccess, type AccessLevel } from "../../src/server/services/fileShareService";
import { addGroupMember, addNestedGroup } from "../../src/server/services/groupService";
import { cleanupVolume, renameShare, setDnsRecord, setFolderInheritance, setNtfsPermission, setSharePermission, startServer } from "../../src/server/services/fileServerAdminService";
import { applyUserPolicy, drivesFor, mapDrive, primaryDeviceFor, unmapDrive } from "../../src/server/services/driveMapService";
import { gpoDriveMaps, setGpoDriveMaps } from "../../src/server/services/gpoService";
import { setNetworkAdapter, setDnsServers } from "../../src/server/services/deviceService";
import { applyInfraFix, setInfraServiceRunning } from "../../src/server/services/infrastructureService";
import { decideAccessRequest, fulfillAccessRequest } from "../../src/server/services/accessRequestService";
import { CORPORATE_DNS } from "../../src/server/services/resolutionValidator";
import { DEPARTMENT_DRIVES_GPO, FILE_SHARES, uncPathFor } from "../../src/server/scenarios/referenceData";
import { departmentGroupName } from "../../src/server/services/onboardingService";
import { loadTopology } from "../../src/server/services/networkTopologyService";
import { siteSwitchFor } from "../../src/lib/networkTopology";

/** Restores the share's standard group ACL for `level`, then puts the user in that group's chain. */
export async function grantShareLevel(employeeId: string, shareId: string, level: AccessLevel, actor: Operator) {
  const share = await prisma.fileShare.findUniqueOrThrow({ where: { id: shareId } });
  const key = share.key ?? share.name;
  const group = await prisma.securityGroup.findUniqueOrThrow({ where: { name: `FS-${key}-${level === "READ" ? "Read" : "Modify"}` } });
  const ntfs = level === "READ" ? "READ" : "MODIFY";
  const smb = level === "READ" ? "READ" : "CHANGE";
  const ace = await prisma.ntfsPermission.findUnique({ where: { shareId_groupId_type: { shareId, groupId: group.id, type: "ALLOW" } } });
  if (ace?.access !== ntfs) await setNtfsPermission(shareId, group.id, ntfs, "ALLOW", actor);
  const sp = await prisma.sharePermission.findUnique({ where: { shareId_groupId: { shareId, groupId: group.id } } });
  if (sp?.access !== smb) await setSharePermission(shareId, group.id, smb, actor);
  if (ACCESS_RANK[(await effectiveShareAccess(employeeId, shareId)).level] >= ACCESS_RANK[level]) return;
  const groups = await effectiveGroupIds(employeeId);
  if (groups.has(group.id)) return;
  const def = FILE_SHARES.find((d) => d.name === key);
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { department: true } });
  const own = def?.department && e.department && departmentGroupName(e.department.name) === def.department ? await prisma.securityGroup.findUnique({ where: { name: def.department } }) : null;
  if (own && level === "MODIFY") {
    // Department share: repair the chain (department group in the Modify group, user in the department group).
    if (!(await prisma.nestedGroupMembership.findUnique({ where: { parentGroupId_childGroupId: { parentGroupId: group.id, childGroupId: own.id } } }))) await addNestedGroup(group.id, own.id, actor);
    if (!(await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId, groupId: own.id } } }))) await addGroupMember(own.id, employeeId, actor);
    return;
  }
  await addGroupMember(group.id, employeeId, actor);
}

async function repairPath(deviceId: string | null, serverName: string, actor: Operator) {
  if (deviceId) {
    const d = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { assignedEmployee: true } });
    if (!d.ethernetEnabled || !d.wifiEnabled) await setNetworkAdapter(d.id, { ethernetEnabled: true, wifiEnabled: true }, actor);
    if (d.dnsServers.replace(/\s/g, "") !== CORPORATE_DNS) await setDnsServers(d.id, CORPORATE_DNS, actor);
    // The switch the computer hangs off, and everything up to the core.
    const topo = await loadTopology();
    for (const name of topo.chain(siteSwitchFor(d.assignedEmployee?.officeLocation))) await repairResource(name.name, actor);
  }
  const topo = await loadTopology();
  for (const name of topo.chain(serverName)) await repairResource(name.name, actor);
  const server = await prisma.networkResource.findUniqueOrThrow({ where: { name: serverName } });
  if (server.dnsRecordIp && server.dnsRecordIp !== server.ipAddress) await setDnsRecord(server.id, server.ipAddress, actor);
}

async function repairResource(name: string, actor: Operator) {
  const r = await prisma.networkResource.findUnique({ where: { name }, include: { services: true } });
  if (!r) return;
  if (r.status === "Offline") await startServer(r.id, actor);
  for (const s of r.services.filter((x) => x.status !== "Running" || x.blocker)) {
    if (s.blockerFix) await applyInfraFix(r.id, s.blockerFix, actor);
    await setInfraServiceRunning(s.id, true, actor);
  }
}

export async function solveShareCondition(kind: string, args: string[], actor: Operator) {
  switch (kind) {
    case "share_reachable": {
      const share = await prisma.fileShare.findUniqueOrThrow({ where: { id: args[1] } });
      await repairPath(args[0], share.server, actor);
      return;
    }
    case "share_writable": {
      const share = await prisma.fileShare.findUniqueOrThrow({ where: { id: args[0] } });
      await cleanupVolume(share.server, actor);
      return;
    }
    case "folder_access":
      await setFolderInheritance(args[1], true, actor);
      return;
    case "dns_record_correct": {
      const r = await prisma.networkResource.findUniqueOrThrow({ where: { id: args[0] } });
      await setDnsRecord(r.id, r.ipAddress, actor);
      return;
    }
    case "network_resource_online":
      await startServer(args[0], actor);
      return;
    case "access_request_fulfilled": {
      const r = await prisma.accessRequest.findUniqueOrThrow({ where: { id: args[0] } });
      if (r.status === "PENDING_APPROVAL" || r.status === "PENDING_ADMIN_REVIEW") await decideAccessRequest(r.id, "APPROVE", "Approved in test by administrative review", actor);
      await fulfillAccessRequest(r.id, actor);
      return;
    }
    case "drive_mapped": {
      const [employeeId, l, shareId, persistent] = args;
      const letter = `${l}:`;
      let share = await prisma.fileShare.findUniqueOrThrow({ where: { id: shareId } });
      if (share.key && share.name === `${share.key}-Dept`) {
        await renameShare(share.id, share.key, actor);
        share = await prisma.fileShare.findUniqueOrThrow({ where: { id: shareId } });
      }
      // The department drive-map policy item for this share back to its standard letter and group.
      const def = FILE_SHARES.find((d) => d.name === share.key);
      const gpo = await prisma.groupPolicyObject.findUnique({ where: { name: DEPARTMENT_DRIVES_GPO } });
      if (gpo && def?.letter) {
        const items = await gpoDriveMaps(gpo.id);
        const item = items.find((i) => i.path.toLowerCase() === uncPathFor(def.name).toLowerCase());
        const group = def.name === "Public" ? null : `FS-${def.name}-Modify`;
        if (item && (item.letter.replace(/:?$/, ":") !== def.letter || (item.group ?? null) !== group)) {
          await setGpoDriveMaps(gpo.id, items.map((i) => (i === item ? { ...i, letter: def.letter!, group } : i)), actor);
        }
      }
      const device = await primaryDeviceFor(employeeId);
      await repairPath(device?.id ?? null, share.server, actor);
      await applyUserPolicy(employeeId);
      let drive = (await drivesFor(employeeId, device?.id ?? null)).find((d) => d.letter === letter);
      if (drive && drive.shareId === share.id && drive.status === "OK" && (persistent !== "PERSISTENT" || drive.persistent)) return;
      if (drive?.source === "USER") await unmapDrive(employeeId, letter, actor, prisma, device?.id ?? null);
      drive = (await drivesFor(employeeId, device?.id ?? null)).find((d) => d.letter === letter);
      if (!drive) await mapDrive(employeeId, device?.id ?? null, letter, share.uncPath, { persistent: true }, actor);
      return;
    }
  }
}
