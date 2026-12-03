import { prisma } from "@/lib/prisma";
import type { AppId } from "@/store/windowStore";
import { ACCESS_LABEL, effectiveShareAccess, type AccessLevel } from "@/server/services/fileShareService";
import { drivesFor, primaryDeviceFor, probePath } from "@/server/services/driveMapService";
import { volumeUsage } from "@/server/services/fileServerService";

/**
 * Three-level hints for the shared drive and file server check kinds, for tickets with no
 * scenario guide of their own (portal access requests, monitoring tickets, older tickets).
 * Built from live state, so they name the real share, drive, server and group.
 */

const TOOL = {
  aduc: { appId: "active-directory", name: "Active Directory Users and Computers" },
  rdp: { appId: "remote-desktop", name: "Remote Desktop Connection" },
  powershell: { appId: "powershell", name: "Windows PowerShell" },
  files: { appId: "file-server-manager", name: "File Server Manager" },
  monitor: { appId: "network-monitor", name: "Network Monitoring" },
  network: { appId: "network-admin", name: "Network Administration" },
  desk: { appId: "service-desk", name: "Service Desk" },
} as const;

export interface HintBody {
  scenario: string;
  direction: string;
  rootCause: string;
  affected: { label: string; value: string }[];
  tool: { appId: AppId; name: string };
  diagnosis: string[];
  fix: string[];
  powershell: string[];
  verify: string[];
  note?: string;
  kbTitle?: string;
}

export async function shareConditionHints(kind: string, args: string[], resolveStep: string): Promise<HintBody | null> {
  switch (kind) {
    case "access_request_fulfilled": {
      const r = await prisma.accessRequest.findUnique({ where: { id: args[0] }, include: { share: true, employee: true, approver: true } });
      if (!r) return null;
      const a = await effectiveShareAccess(r.employeeId, r.shareId);
      const waiting = r.status === "PENDING_APPROVAL" || r.status === "PENDING_ADMIN_REVIEW";
      return {
        scenario: "Shared drive access request",
        direction: waiting ? "Nothing can be granted until the request is decided. Approval is a decision by the share owner (or an administrator's recorded review), not a status change." : "It's approved: grant exactly the approved level through the share's access group, then verify.",
        rootCause: `${r.employee.displayName} asked for ${ACCESS_LABEL[r.level as AccessLevel]} on ${r.share.uncPath}; it is ${r.status.replaceAll("_", " ").toLowerCase()}. Current effective access: ${ACCESS_LABEL[a.level]}.`,
        affected: [
          { label: "Requester", value: `${r.employee.displayName} (${r.employee.username})` },
          { label: "Share", value: r.share.uncPath },
          { label: "Requested", value: ACCESS_LABEL[r.level as AccessLevel] },
          { label: "Approver", value: r.approver ? `${r.approver.displayName} (share owner)` : "Administrative review" },
          ...(r.groupName ? [{ label: "Approved group", value: r.groupName }] : []),
        ],
        tool: TOOL.desk,
        diagnosis: ["Open the ticket's Access Request panel: it shows the approver, the decision and the group the approval maps to.", `File Server Manager > ${r.share.name} > Effective access for ${r.employee.username} shows what they have now.`],
        fix: waiting ? ["Wait for the share owner's decision (it appears in their portal under Approvals). Only an administrator can decide instead, with a reason, and that is recorded as an override."] : [`Click "Grant approved access" in the Access Request panel, or add ${r.employee.displayName} to ${r.groupName ?? "the approved group"} in ADUC.`, "Don't use a broader group: more access than approved fails the check."],
        powershell: r.groupName ? [`Add-ADGroupMember -Identity ${r.groupName} -Members ${r.employee.username}`] : [],
        verify: [`Effective access is exactly ${ACCESS_LABEL[r.level as AccessLevel]} and ${r.share.uncPath} opens from the requester's computer.`, resolveStep],
        kbTitle: "Shared drive access requests: approval and fulfilment",
      };
    }
    case "drive_mapped": {
      const [employeeId, l, shareId] = args;
      const [e, share] = await Promise.all([prisma.employee.findUnique({ where: { id: employeeId } }), prisma.fileShare.findUnique({ where: { id: shareId } })]);
      if (!e || !share) return null;
      const device = await primaryDeviceFor(employeeId);
      const drive = (await drivesFor(employeeId, device?.id ?? null)).find((d) => d.letter === `${l}:`);
      return {
        scenario: "Mapped drive",
        direction: "Separate the path from the letter: if typing the path works, access and the server are fine and the problem is how the letter is created.",
        rootCause: drive ? `${l}: on ${device?.hostname ?? "their computer"} → ${drive.uncPath} (${drive.source === "GPO" ? `Group Policy: ${drive.gpo}` : "mapped by hand"}): ${drive.status === "OK" ? "works" : (drive.detail ?? drive.error)}.` : `${e.displayName} has no ${l}: drive; it should open ${share.uncPath}.`,
        affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, { label: "Drive", value: `${l}: → ${share.uncPath}` }, ...(device ? [{ label: "Computer", value: device.hostname }] : [])],
        tool: TOOL.rdp,
        diagnosis: [`On ${device?.hostname ?? "their computer"}: net use, then gpresult /r to see which drives policy applies.`, `Test-Path ${share.uncPath} — True means the path itself works.`],
        fix: ["Policy drive: fix the GPO's drive item (letter, path or targeting) and run gpupdate /force.", `Personal drive: net use ${l}: /delete, then net use ${l}: ${share.uncPath} /persistent:yes (as the user, no /user).`],
        powershell: device ? [`Connect-Computer ${device.hostname}`, "net use", "gpresult /r", "gpupdate /force"] : [],
        verify: [`net use shows ${l}: → ${share.uncPath} OK.`, resolveStep],
        kbTitle: "Mapped drives: persistent, per-user and Group Policy",
      };
    }
    case "share_reachable": {
      const [deviceId, shareId] = args;
      const [d, share] = await Promise.all([prisma.device.findUnique({ where: { id: deviceId } }), prisma.fileShare.findUnique({ where: { id: shareId } })]);
      if (!d || !share) return null;
      const p = await probePath(share.uncPath, null, d.id);
      return {
        scenario: "Shared drive unreachable",
        direction: "Work outward: the computer, its network path (switches), name resolution, then the server and its SMB service.",
        rootCause: p.ok ? `${share.uncPath} opens from ${d.hostname}.` : `${share.uncPath} doesn't open from ${d.hostname}: ${p.detail ?? p.error}`,
        affected: [{ label: "Computer", value: d.hostname }, { label: "Share", value: share.uncPath }],
        tool: TOOL.monitor,
        diagnosis: [`Network Monitoring topology: is anything between ${d.hostname}'s switch and ${share.server} red?`, `Test-NetConnection ${share.server} -Port 445 and nslookup ${share.server} from ${d.hostname}.`],
        fix: ["Fix the first broken link on the path: adapter on the computer, switch uplink, DNS record, server power or the Server service."],
        powershell: [`Connect-Computer ${d.hostname}`, `Test-NetConnection ${share.server} -Port 445`, `nslookup ${share.server}`],
        verify: [`Test-Path ${share.uncPath} is True on ${d.hostname}.`, resolveStep],
        kbTitle: "File server unreachable: work out from the server",
      };
    }
    case "share_writable": {
      const share = await prisma.fileShare.findUnique({ where: { id: args[0] } });
      if (!share) return null;
      const v = await volumeUsage(share.server);
      return {
        scenario: "File server out of space",
        direction: "\"Not enough space\" on a network drive is about the server's volume (or the share's quota), not the PC.",
        rootCause: `D: on ${share.server}: ${v.freeGB?.toFixed(2) ?? "?"} GB free of ${v.capacityGB ?? "?"} GB${share.quotaMB ? `; ${share.name} quota ${share.quotaMB} MB` : ""}.`,
        affected: [{ label: "Server", value: share.server }, { label: "Share", value: share.uncPath }],
        tool: TOOL.files,
        diagnosis: [`Network Monitoring: Disk Free on ${share.server}.`, `File Server Manager > ${share.server}: what is using D:.`],
        fix: ["Clean up D: (shadow copies and logs), extend the volume, or raise the share's quota."],
        powershell: [],
        verify: ["Saving a new file to the share works.", resolveStep],
        kbTitle: "Disk full on the file server",
      };
    }
    case "folder_access": {
      const [employeeId, itemId, want] = args;
      const [e, item] = await Promise.all([prisma.employee.findUnique({ where: { id: employeeId } }), prisma.shareItem.findUnique({ where: { id: itemId }, include: { share: true } })]);
      if (!e || !item) return null;
      return {
        scenario: "Subfolder permissions",
        direction: "The share opens but one folder doesn't: compare that folder's ACL with its parent's.",
        rootCause: `${item.share.uncPath}\\${item.name}: inheritance ${item.inheritPermissions ? "on" : "off"}.`,
        affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, { label: "Folder", value: `${item.share.uncPath}\\${item.name}` }, { label: "Needed", value: ACCESS_LABEL[want as AccessLevel] }],
        tool: TOOL.files,
        diagnosis: [`Get-Acl ${item.share.uncPath}\\${item.name}`, `File Server Manager > ${item.share.name} > Folders > ${item.name}.`],
        fix: ["Re-enable inheritance, or add the share's access group to the folder with the needed level."],
        powershell: [`Get-Acl ${item.share.uncPath}\\${item.name}`],
        verify: [`${e.displayName} has ${ACCESS_LABEL[want as AccessLevel]} on the folder.`, resolveStep],
        kbTitle: "Subfolder access denied: inheritance and explicit entries",
      };
    }
    case "dns_record_correct": {
      const r = await prisma.networkResource.findUnique({ where: { id: args[0] } });
      if (!r) return null;
      return {
        scenario: "Stale DNS record",
        direction: "The IP works and the name doesn't: check what the name resolves to.",
        rootCause: `${r.name} resolves to ${r.dnsRecordIp ?? r.ipAddress}; the server is at ${r.ipAddress}.`,
        affected: [{ label: "Server", value: `${r.name} (${r.ipAddress})` }],
        tool: TOOL.powershell,
        diagnosis: [`nslookup ${r.name}`, `Get-DnsServerResourceRecord -Name ${r.name}`],
        fix: [`Set-DnsServerResourceRecordA -Name ${r.name} -IPv4Address ${r.ipAddress} (or File Server Manager > DNS).`],
        powershell: [`nslookup ${r.name}`, `Set-DnsServerResourceRecordA -Name ${r.name} -IPv4Address ${r.ipAddress}`],
        verify: [`nslookup ${r.name} returns ${r.ipAddress}.`, resolveStep],
        kbTitle: "Name works, IP works: troubleshooting DNS for file servers",
      };
    }
    case "network_resource_online":
    case "infra_service_running": {
      const r = await prisma.networkResource.findUnique({ where: { id: args[0] }, include: { services: true } });
      if (!r) return null;
      const svc = args[1] ? r.services.find((s) => s.name === args[1]) : null;
      return {
        scenario: svc ? `${svc.displayName} on ${r.name}` : `${r.name} offline`,
        direction: "Several things fail together: find what they share, then fix that one component.",
        rootCause: svc ? `${svc.displayName} on ${r.name} is ${svc.status}${svc.blocker ? ` (${svc.blocker})` : ""}.` : `${r.name} is ${r.status}.`,
        affected: [{ label: "Resource", value: `${r.name} (${r.ipAddress})` }],
        tool: TOOL.monitor,
        diagnosis: [`Network Monitoring: ${r.name}'s sensors and its place in the topology.`, `Get-InfraService ${r.name} and Get-InfraEvent ${r.name}.`],
        fix: svc ? [`${svc.blocker ? "Run the maintenance action that clears the cause, then " : ""}start ${svc.displayName} in Network Administration > Infrastructure.`] : [`Power ${r.name} on (File Server Manager or Network Administration).`],
        powershell: [`Get-InfraService ${r.name}`, `Get-InfraEvent ${r.name}`],
        verify: [`Monitoring shows ${r.name} Up.`, resolveStep],
        kbTitle: "File server unreachable: work out from the server",
      };
    }
    default:
      return null;
  }
}
