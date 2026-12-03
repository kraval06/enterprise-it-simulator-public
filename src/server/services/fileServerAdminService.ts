import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { ACCESS_LABEL, type AccessLevel } from "@/server/services/fileShareService";
import { joinUnc, volumeUsage } from "@/server/services/fileServerService";
import { defaultVolumeFor } from "@/lib/networkTopology";
import { loadTopology } from "@/server/services/networkTopologyService";
import type { Operator, Prisma } from "@prisma/client";

/**
 * File Server Manager: administration of the file servers and their shares. Every change
 * is a real row change that Explorer, net use, the validator and monitoring read the next
 * time they look — nothing here keeps its own copy of the state. All mutations audit.
 *
 * Renaming a share changes its name and UNC path only; drive mappings and Group Policy
 * items that point at the old path keep pointing there (as on Windows), which is exactly
 * how the "share renamed" troubleshooting scenario breaks.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export class FileServerAdminError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

const SHARE_LEVELS = ["READ", "CHANGE", "FULL"];
const NTFS_LEVELS = ["READ", "MODIFY", "FULL_CONTROL"];

export async function fileServers() {
  const servers = await prisma.networkResource.findMany({ where: { type: "FILE_SERVER" }, include: { services: true }, orderBy: { name: "asc" } });
  const topo = await loadTopology();
  const out = [];
  for (const s of servers) {
    const vol = await volumeUsage(s.name);
    const smb = s.services.find((x) => x.name === "LanmanServer");
    out.push({
      id: s.id,
      name: s.name,
      ipAddress: s.ipAddress,
      dnsRecordIp: s.dnsRecordIp ?? s.ipAddress,
      status: s.status,
      reachable: topo.fromProbe(s.name).ok,
      smb: smb ? { status: smb.status, healthy: smb.status === "Running" && !smb.blocker, blocker: smb.blocker } : null,
      volume: vol,
      shareCount: await prisma.fileShare.count({ where: { server: s.name } }),
    });
  }
  return out;
}

async function connectionsFor(server: string, now = new Date()) {
  // An SMB session = a user who touched a share on this server in the last 15 minutes from a computer that is still online.
  const since = new Date(now.getTime() - 15 * 60_000);
  const logs = await prisma.shareAccessLog.findMany({ where: { at: { gte: since }, result: "ALLOWED", share: { server } }, orderBy: { at: "desc" }, include: { share: { select: { name: true } } } });
  const seen = new Map<string, { user: string; computer: string | null; share: string; lastActivity: string; opens: number }>();
  const online = new Set((await prisma.device.findMany({ where: { onlineStatus: "ONLINE" }, select: { hostname: true } })).map((d) => d.hostname));
  for (const l of logs) {
    if (l.deviceHostname && !online.has(l.deviceHostname)) continue;
    const key = `${l.userName}|${l.deviceHostname}|${l.share.name}`;
    const s = seen.get(key);
    if (s) s.opens++;
    else seen.set(key, { user: l.userName, computer: l.deviceHostname, share: l.share.name, lastActivity: l.at.toISOString(), opens: 1 });
  }
  return [...seen.values()];
}

export async function serverDetail(serverName: string) {
  const server = await prisma.networkResource.findUnique({ where: { name: serverName }, include: { services: { orderBy: { name: "asc" } } } });
  if (!server || server.type !== "FILE_SERVER") throw new FileServerAdminError("File server not found.", 404);
  const vol = await volumeUsage(server.name);
  const shares = await prisma.fileShare.findMany({ where: { server: server.name }, orderBy: { name: "asc" }, include: { owner: { select: { id: true, displayName: true } } } });
  const history = await prisma.shareAccessLog.findMany({ where: { share: { server: server.name } }, orderBy: { at: "desc" }, take: 100, include: { share: { select: { name: true } } } });
  return {
    server: { id: server.id, name: server.name, ipAddress: server.ipAddress, dnsRecordIp: server.dnsRecordIp ?? server.ipAddress, status: server.status, services: server.services.map((s) => ({ name: s.name, displayName: s.displayName, status: s.status, blocker: s.blocker })) },
    volume: vol,
    shares: shares.map((s) => ({ id: s.id, key: s.key, name: s.name, uncPath: s.uncPath, localPath: s.localPath, description: s.description, enabled: s.enabled, quotaMB: s.quotaMB, owner: s.owner, usedMB: Math.round((vol.shares.find((x) => x.shareId === s.id)?.usedBytes ?? 0) / 1048576) })),
    connections: await connectionsFor(server.name),
    history: history.map((h) => ({ id: h.id, at: h.at.toISOString(), user: h.userName, computer: h.deviceHostname, share: h.share.name, path: h.path, action: h.action, result: h.result, detail: h.detail })),
  };
}

export async function shareDetail(shareId: string) {
  const s = await prisma.fileShare.findUnique({
    where: { id: shareId },
    include: { owner: { select: { id: true, displayName: true, username: true } }, sharePermissions: { include: { group: { select: { id: true, name: true } } } }, ntfsPermissions: { include: { group: { select: { id: true, name: true } } } } },
  });
  if (!s) throw new FileServerAdminError("Share not found.", 404);
  const folders = await prisma.shareItem.findMany({ where: { shareId, isFolder: true }, orderBy: { name: "asc" }, include: { permissions: { include: { group: { select: { id: true, name: true } } } } } });
  const vol = await volumeUsage(s.server);
  const history = await prisma.shareAccessLog.findMany({ where: { shareId }, orderBy: { at: "desc" }, take: 50 });
  return {
    id: s.id,
    key: s.key,
    name: s.name,
    server: s.server,
    uncPath: s.uncPath,
    localPath: s.localPath,
    description: s.description,
    enabled: s.enabled,
    quotaMB: s.quotaMB,
    owner: s.owner,
    usedMB: Math.round((vol.shares.find((x) => x.shareId === s.id)?.usedBytes ?? 0) / 1048576),
    sharePermissions: s.sharePermissions.map((p) => ({ groupId: p.groupId, group: p.group.name, access: p.access })),
    ntfsPermissions: s.ntfsPermissions.map((p) => ({ groupId: p.groupId, group: p.group.name, access: p.access, type: p.type })),
    folders: folders.map((f) => ({ id: f.id, parentId: f.parentId, name: f.name, inheritPermissions: f.inheritPermissions, permissions: f.permissions.map((p) => ({ groupId: p.groupId, group: p.group.name, access: p.access, type: p.type })) })),
    history: history.map((h) => ({ id: h.id, at: h.at.toISOString(), user: h.userName, computer: h.deviceHostname, path: h.path, action: h.action, result: h.result, detail: h.detail })),
  };
}

async function shareOrThrow(id: string, db: Db = prisma) {
  const s = await db.fileShare.findUnique({ where: { id } });
  if (!s) throw new FileServerAdminError("Share not found.", 404);
  return s;
}

function cleanShareName(raw: string) {
  const name = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}\$?$/.test(name)) throw new FileServerAdminError("Share names use letters, numbers, spaces, dots, dashes and underscores (up to 80 characters).");
  return name;
}

async function nameInUse(server: string, name: string, exceptId?: string) {
  const all = await prisma.fileShare.findMany({ where: { server }, select: { id: true, name: true } });
  return all.some((s) => s.id !== exceptId && s.name.toLowerCase() === name.toLowerCase());
}

/**
 * New share on a file server. Access groups FS-<name>-Read / FS-<name>-Modify are reused
 * when they already exist (never duplicated) and created otherwise.
 */
export async function createShare(input: { server: string; name: string; description?: string; localPath?: string; ownerEmployeeId?: string | null; quotaMB?: number | null }, actor: Operator) {
  const server = await prisma.networkResource.findUnique({ where: { name: input.server } });
  if (!server || server.type !== "FILE_SERVER") throw new FileServerAdminError("Choose a file server.");
  const name = cleanShareName(input.name);
  if (await nameInUse(server.name, name)) throw new FileServerAdminError(`${server.name} already has a share named ${name}.`, 409);
  if (input.quotaMB != null && (!Number.isFinite(input.quotaMB) || input.quotaMB < 1)) throw new FileServerAdminError("A quota must be at least 1 MB.");
  const key = name.replace(/\$$/, "");
  if (await prisma.fileShare.findUnique({ where: { key } })) throw new FileServerAdminError(`A share with the key ${key} already exists (it may have been renamed).`, 409);
  const uncPath = joinUnc(server.name, name);
  const share = await prisma.$transaction(async (tx) => {
    const group = async (n: string, d: string) => (await tx.securityGroup.findUnique({ where: { name: n } })) ?? (await tx.securityGroup.create({ data: { name: n, type: "SECURITY", description: d } }));
    const read = await group(`FS-${key}-Read`, `Read access to ${uncPath}`);
    const modify = await group(`FS-${key}-Modify`, `Modify access to ${uncPath}`);
    const admins = await tx.securityGroup.findUnique({ where: { name: "IT-SystemAdmins" } });
    const s = await tx.fileShare.create({ data: { key, name, server: server.name, uncPath, description: input.description?.trim() || `${name} shared folder`, localPath: input.localPath?.trim() || `D:\\Shares\\${key}`, ownerEmployeeId: input.ownerEmployeeId || null, quotaMB: input.quotaMB ?? null } });
    await tx.sharePermission.createMany({ data: [{ shareId: s.id, groupId: read.id, access: "READ" }, { shareId: s.id, groupId: modify.id, access: "CHANGE" }, ...(admins ? [{ shareId: s.id, groupId: admins.id, access: "FULL" }] : [])] });
    await tx.ntfsPermission.createMany({ data: [{ shareId: s.id, groupId: read.id, access: "READ", type: "ALLOW" }, { shareId: s.id, groupId: modify.id, access: "MODIFY", type: "ALLOW" }, ...(admins ? [{ shareId: s.id, groupId: admins.id, access: "FULL_CONTROL", type: "ALLOW" }] : [])] });
    return s;
  });
  await logAudit({ actor, action: "FILE_SHARE_CREATE", targetType: "FileShare", targetId: share.id, details: `Created ${uncPath} (${share.localPath}); access groups FS-${key}-Read / FS-${key}-Modify` });
  return share;
}

export async function renameShare(shareId: string, newName: string, actor: Operator) {
  const s = await shareOrThrow(shareId);
  const name = cleanShareName(newName);
  if (name === s.name) throw new FileServerAdminError("That's already the share's name.");
  if (await nameInUse(s.server, name, s.id)) throw new FileServerAdminError(`${s.server} already has a share named ${name}.`, 409);
  const uncPath = joinUnc(s.server, name);
  await prisma.fileShare.update({ where: { id: s.id }, data: { name, uncPath } });
  await logAudit({ actor, action: "FILE_SHARE_UPDATE", targetType: "FileShare", targetId: s.id, details: `Renamed ${s.uncPath} → ${uncPath}. Drive mappings and policies using the old path were not changed.` });
}

export async function updateShare(shareId: string, input: { description?: string; localPath?: string; ownerEmployeeId?: string | null; quotaMB?: number | null; enabled?: boolean }, actor: Operator) {
  const s = await shareOrThrow(shareId);
  const data: Prisma.FileShareUpdateInput = {};
  const changes: string[] = [];
  if (input.description !== undefined && input.description.trim() !== s.description) {
    data.description = input.description.trim();
    changes.push("description");
  }
  if (input.localPath !== undefined && input.localPath.trim() && input.localPath.trim() !== s.localPath) {
    if (!/^[A-Za-z]:\\/.test(input.localPath.trim())) throw new FileServerAdminError("The local path must be a folder on the server, like D:\\Shares\\Finance.");
    data.localPath = input.localPath.trim();
    changes.push(`local path ${input.localPath.trim()}`);
  }
  if (input.ownerEmployeeId !== undefined && input.ownerEmployeeId !== s.ownerEmployeeId) {
    if (input.ownerEmployeeId) {
      const e = await prisma.employee.findUnique({ where: { id: input.ownerEmployeeId } });
      if (!e || e.deletedAt || e.employmentStatus !== "ACTIVE") throw new FileServerAdminError("The owner must be an active employee.");
      data.owner = { connect: { id: e.id } };
      changes.push(`owner ${e.username}`);
    } else {
      data.owner = { disconnect: true };
      changes.push("no owner (requests go to administrative review)");
    }
  }
  if (input.quotaMB !== undefined && input.quotaMB !== s.quotaMB) {
    if (input.quotaMB != null && (!Number.isFinite(input.quotaMB) || input.quotaMB < 1)) throw new FileServerAdminError("A quota must be at least 1 MB.");
    data.quotaMB = input.quotaMB;
    changes.push(input.quotaMB == null ? "quota removed" : `quota ${input.quotaMB} MB`);
  }
  if (input.enabled !== undefined && input.enabled !== s.enabled) {
    data.enabled = input.enabled;
    changes.push(input.enabled ? "enabled (shared)" : "disabled (stopped sharing)");
  }
  if (!changes.length) return;
  await prisma.fileShare.update({ where: { id: s.id }, data });
  await logAudit({ actor, action: "FILE_SHARE_UPDATE", targetType: "FileShare", targetId: s.id, details: `${s.uncPath}: ${changes.join(", ")}` });
}

async function groupOrThrow(groupId: string) {
  const g = await prisma.securityGroup.findUnique({ where: { id: groupId } });
  if (!g) throw new FileServerAdminError("Security group not found.", 404);
  if (g.type !== "SECURITY") throw new FileServerAdminError(`${g.name} is a distribution group; only security groups can be given permissions.`);
  return g;
}

/** Share (SMB) permission for a group. Null access removes the entry. */
export async function setSharePermission(shareId: string, groupId: string, access: string | null, actor: Operator) {
  const s = await shareOrThrow(shareId);
  const g = await groupOrThrow(groupId);
  if (access && !SHARE_LEVELS.includes(access)) throw new FileServerAdminError("Share permissions are Read, Change or Full.");
  const existing = await prisma.sharePermission.findUnique({ where: { shareId_groupId: { shareId, groupId } } });
  if (!access) {
    if (!existing) throw new FileServerAdminError(`${g.name} has no share permission to remove.`);
    await prisma.sharePermission.delete({ where: { id: existing.id } });
  } else await prisma.sharePermission.upsert({ where: { shareId_groupId: { shareId, groupId } }, update: { access }, create: { shareId, groupId, access } });
  await logAudit({ actor, action: "FILE_SHARE_PERMISSION", targetType: "FileShare", targetId: s.id, details: `${s.uncPath} share permission: ${g.name} ${existing?.access ?? "none"} → ${access ?? "removed"}` });
}

/** NTFS entry on the share root. Null access removes the entry of that type. */
export async function setNtfsPermission(shareId: string, groupId: string, access: string | null, type: "ALLOW" | "DENY", actor: Operator) {
  const s = await shareOrThrow(shareId);
  const g = await groupOrThrow(groupId);
  if (access && !NTFS_LEVELS.includes(access)) throw new FileServerAdminError("NTFS permissions are Read, Modify or Full Control.");
  if (type !== "ALLOW" && type !== "DENY") throw new FileServerAdminError("Choose Allow or Deny.");
  const existing = await prisma.ntfsPermission.findUnique({ where: { shareId_groupId_type: { shareId, groupId, type } } });
  if (!access) {
    if (!existing) throw new FileServerAdminError(`${g.name} has no ${type.toLowerCase()} entry to remove.`);
    await prisma.ntfsPermission.delete({ where: { id: existing.id } });
  } else await prisma.ntfsPermission.upsert({ where: { shareId_groupId_type: { shareId, groupId, type } }, update: { access }, create: { shareId, groupId, access, type } });
  await logAudit({ actor, action: "FILE_SHARE_NTFS", targetType: "FileShare", targetId: s.id, details: `${s.uncPath} NTFS ${type}: ${g.name} ${existing?.access ?? "none"} → ${access ? ACCESS_LABEL[access as AccessLevel] : "removed"}` });
}

async function folderOrThrow(itemId: string) {
  const f = await prisma.shareItem.findUnique({ where: { id: itemId }, include: { share: true } });
  if (!f || !f.isFolder) throw new FileServerAdminError("Folder not found.", 404);
  return f;
}

async function folderPath(itemId: string) {
  const parts: string[] = [];
  let cur = await prisma.shareItem.findUnique({ where: { id: itemId } });
  while (cur) {
    parts.unshift(cur.name);
    cur = cur.parentId ? await prisma.shareItem.findUnique({ where: { id: cur.parentId } }) : null;
  }
  return parts.join("\\");
}

export async function setFolderPermission(itemId: string, groupId: string, access: string | null, type: "ALLOW" | "DENY", actor: Operator) {
  const f = await folderOrThrow(itemId);
  const g = await groupOrThrow(groupId);
  if (access && !NTFS_LEVELS.includes(access)) throw new FileServerAdminError("NTFS permissions are Read, Modify or Full Control.");
  if (type !== "ALLOW" && type !== "DENY") throw new FileServerAdminError("Choose Allow or Deny.");
  const existing = await prisma.folderPermission.findUnique({ where: { itemId_groupId_type: { itemId, groupId, type } } });
  if (!access) {
    if (!existing) throw new FileServerAdminError(`${g.name} has no ${type.toLowerCase()} entry on this folder.`);
    await prisma.folderPermission.delete({ where: { id: existing.id } });
  } else await prisma.folderPermission.upsert({ where: { itemId_groupId_type: { itemId, groupId, type } }, update: { access }, create: { itemId, groupId, access, type } });
  await logAudit({ actor, action: "FILE_SHARE_FOLDER_ACL", targetType: "FileShare", targetId: f.shareId, relatedId: f.id, details: `${f.share.uncPath}\\${await folderPath(itemId)} NTFS ${type}: ${g.name} ${existing?.access ?? "none"} → ${access ?? "removed"}` });
}

/** Turning inheritance off keeps a copy of the inherited entries as explicit ones (Windows' "convert"), unless `copy` is false. */
export async function setFolderInheritance(itemId: string, inherit: boolean, actor: Operator, opts: { copy?: boolean } = {}) {
  const f = await folderOrThrow(itemId);
  if (f.inheritPermissions === inherit) throw new FileServerAdminError(`Inheritance is already ${inherit ? "on" : "off"}.`);
  await prisma.$transaction(async (tx) => {
    if (!inherit && opts.copy !== false) {
      // Effective inherited ACL at this point = share root + ancestors' entries.
      const chain: string[] = [];
      let cur = f.parentId ? await tx.shareItem.findUnique({ where: { id: f.parentId } }) : null;
      while (cur) {
        chain.unshift(cur.id);
        cur = cur.parentId ? await tx.shareItem.findUnique({ where: { id: cur.parentId } }) : null;
      }
      let acl = (await tx.ntfsPermission.findMany({ where: { shareId: f.shareId } })).map((p) => ({ groupId: p.groupId, access: p.access, type: p.type }));
      for (const id of chain) {
        const a = await tx.shareItem.findUniqueOrThrow({ where: { id }, include: { permissions: true } });
        const own = a.permissions.map((p) => ({ groupId: p.groupId, access: p.access, type: p.type }));
        acl = a.inheritPermissions ? [...acl, ...own] : own;
      }
      for (const e of acl) await tx.folderPermission.upsert({ where: { itemId_groupId_type: { itemId, groupId: e.groupId, type: e.type } }, update: {}, create: { itemId, ...e } });
    }
    await tx.shareItem.update({ where: { id: itemId }, data: { inheritPermissions: inherit } });
  });
  await logAudit({ actor, action: "FILE_SHARE_FOLDER_ACL", targetType: "FileShare", targetId: f.shareId, relatedId: f.id, details: `${f.share.uncPath}\\${await folderPath(itemId)}: inheritance ${inherit ? "enabled" : `disabled${opts.copy === false ? " (inherited entries removed)" : " (inherited entries copied)"}`}` });
}

/** Grows (or shrinks, if the data still fits) the file server's data volume. */
export async function setVolumeCapacity(serverName: string, capacityGB: number, actor: Operator) {
  const r = await prisma.networkResource.findUnique({ where: { name: serverName } });
  if (!r || r.type !== "FILE_SERVER") throw new FileServerAdminError("File server not found.", 404);
  if (!Number.isFinite(capacityGB) || capacityGB < 1 || capacityGB > 16384) throw new FileServerAdminError("Capacity must be between 1 GB and 16 TB.");
  const vol = await volumeUsage(serverName);
  if (capacityGB < vol.usedGB + 1) throw new FileServerAdminError(`D: holds ${vol.usedGB} GB; it can't shrink below ${Math.ceil(vol.usedGB + 1)} GB.`);
  await prisma.networkResource.update({ where: { id: r.id }, data: { diskCapacityGB: capacityGB } });
  await logAudit({ actor, action: "FILE_SERVER_STORAGE", targetType: "NetworkResource", targetId: r.id, details: `${serverName} D: ${r.diskCapacityGB ?? "?"} GB → ${capacityGB} GB` });
}

/** Frees space by clearing the server's non-share data on D: (shadow copies, old logs). */
export async function cleanupVolume(serverName: string, actor: Operator) {
  const r = await prisma.networkResource.findUnique({ where: { name: serverName } });
  if (!r || r.type !== "FILE_SERVER") throw new FileServerAdminError("File server not found.", 404);
  const baseline = defaultVolumeFor(r.type)?.[1] ?? 40;
  const before = r.diskSystemUsedGB ?? 0;
  if (before <= baseline) throw new FileServerAdminError(`Only ${before} GB of D: is outside the shares; there's nothing to clean up. Extend the volume or remove data from the shares.`);
  await prisma.networkResource.update({ where: { id: r.id }, data: { diskSystemUsedGB: baseline } });
  await logAudit({ actor, action: "FILE_SERVER_STORAGE", targetType: "NetworkResource", targetId: r.id, details: `${serverName} D: cleanup freed ${Math.round((before - baseline) * 10) / 10} GB (old shadow copies and logs)` });
}

/** The A record clients resolve the server's name to. */
export async function setDnsRecord(resourceId: string, ip: string, actor: Operator) {
  const r = await prisma.networkResource.findUnique({ where: { id: resourceId } });
  if (!r) throw new FileServerAdminError("Resource not found.", 404);
  if (!/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(ip) || ip.split(".").some((o) => Number(o) > 255)) throw new FileServerAdminError(`${ip} isn't an IPv4 address.`);
  const before = r.dnsRecordIp ?? r.ipAddress;
  await prisma.networkResource.update({ where: { id: r.id }, data: { dnsRecordIp: ip === r.ipAddress ? null : ip } });
  await logAudit({ actor, action: "DNS_RECORD_CHANGE", targetType: "NetworkResource", targetId: r.id, details: `${r.name} A ${before} → ${ip}` });
}

export async function dnsRecords() {
  const rs = await prisma.networkResource.findMany({ orderBy: { name: "asc" } });
  return rs.map((r) => ({ id: r.id, name: r.name, type: "A", data: r.dnsRecordIp ?? r.ipAddress, actualIp: r.ipAddress, stale: !!r.dnsRecordIp && r.dnsRecordIp !== r.ipAddress }));
}

export async function securityGroupsForPicker() {
  return prisma.securityGroup.findMany({ where: { type: "SECURITY" }, orderBy: { name: "asc" }, select: { id: true, name: true } });
}

/** Out-of-band power on (iLO/iDRAC) for a server that's powered off. */
export async function startServer(resourceId: string, actor: Operator) {
  const r = await prisma.networkResource.findUnique({ where: { id: resourceId } });
  if (!r) throw new FileServerAdminError("Server not found.", 404);
  if (r.status !== "Offline") throw new FileServerAdminError(`${r.name} is already powered on (${r.status}).`, 409);
  const { setNetworkResourceStatus } = await import("@/server/services/networkService");
  await setNetworkResourceStatus(r.id, "Online", actor);
  const { syncResourceStatus } = await import("@/server/services/infrastructureService");
  await syncResourceStatus(r.id);
}
