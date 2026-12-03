import { prisma } from "@/lib/prisma";
import { org } from "@/lib/org";
/** The corporate DNS pair (same value as resolutionValidator.CORPORATE_DNS; kept here to avoid an import cycle). */
const CORPORATE_DNS = "10.10.1.10,10.10.1.11";
import { outageState } from "@/server/services/infrastructureService";
import { loadTopology, type Topology } from "@/server/services/networkTopologyService";
import { ACCESS_LABEL, ACCESS_RANK, effectiveAccessAt, effectiveGroupIds, type AccessLevel, type EffectiveShareAccess } from "@/server/services/fileShareService";
import type { FileShare, NetworkResource, Prisma, ShareItem } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * The file server as clients experience it. Every operation goes through the same chain a
 * Windows client does, using live state only:
 *
 *   1. the client computer is online and its site can reach the server (topology);
 *   2. the server name resolves: the client uses the corporate DNS servers, DNS is up, and
 *      the server's A record points at the server (an IP address in the path skips DNS);
 *   3. the server is up and its Server (LanmanServer / SMB) service is running;
 *   4. the share exists on that server and is enabled;
 *   5. the signed-in user's effective access (share ∩ NTFS, folder inheritance, DENY)
 *      allows the operation;
 *   6. writes fit within the share quota and the server's data volume.
 *
 * File Explorer (remote and portal), net use / New-SmbMapping / Test-Path / Get-Acl, File
 * Server Management and the resolution validator all call this — there is no second copy.
 */

export type FsErrorCode = "PATH_NOT_FOUND" | "NAME_NOT_FOUND" | "ACCESS_DENIED" | "DISK_FULL" | "FILE_NOT_FOUND" | "ALREADY_EXISTS" | "INVALID_NAME" | "BAD_PATH";
const WIN_CODE: Record<FsErrorCode, number> = { PATH_NOT_FOUND: 53, NAME_NOT_FOUND: 67, ACCESS_DENIED: 5, DISK_FULL: 112, FILE_NOT_FOUND: 2, ALREADY_EXISTS: 183, INVALID_NAME: 123, BAD_PATH: 161 };

export class FsError extends Error {
  readonly winCode: number;
  constructor(
    public code: FsErrorCode,
    message: string,
    /** Technician-facing reason (never shown to the employee). */
    public detail: string | null = null
  ) {
    super(message);
    this.winCode = WIN_CODE[code];
  }
}

export const FS_MESSAGES = {
  PATH_NOT_FOUND: "The network path was not found.",
  NAME_NOT_FOUND: "The network name cannot be found.",
  ACCESS_DENIED: "Access is denied.",
  DISK_FULL: "There is not enough space on the disk.",
} as const;

/** Who is asking, and from where. A null device means the data center (admin consoles). */
export interface FsClient {
  employeeId: string | null;
  userName: string;
  deviceId: string | null;
  /** Shown in access history. */
  actorName?: string;
}

export interface ParsedUnc {
  host: string;
  share: string;
  parts: string[];
}

export function parseUnc(path: string): ParsedUnc | null {
  const p = path.trim().replace(/\//g, "\\");
  const m = /^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/.exec(p);
  if (!m) return null;
  return { host: m[1], share: m[2].replace(/\$$/, "$"), parts: (m[3] ?? "").split("\\").filter(Boolean) };
}

export const joinUnc = (host: string, share: string, parts: string[] = []) => `\\\\${[host, share, ...parts].join("\\")}`;

const INVALID_NAME = /[\\/:*?"<>|]/;
export function assertValidName(name: string) {
  const n = name.trim();
  if (!n || INVALID_NAME.test(n) || n === "." || n === ".." || n.length > 200) throw new FsError("INVALID_NAME", `The filename, directory name, or volume label syntax is incorrect: "${name}". Names can't contain \\ / : * ? " < > |`);
  return n;
}

/** Short host name for an FQDN in the organization's AD domain (current or former). */
function shortHost(host: string) {
  const o = org();
  const h = host.toLowerCase();
  for (const d of [o.adDomain, ...o.former.map((f) => f.adDomain)]) if (h.endsWith(`.${d.toLowerCase()}`)) return host.slice(0, host.length - d.length - 1);
  return host;
}

interface Env {
  topo: Topology;
  dnsDown: boolean;
  resources: (NetworkResource & { services: { name: string; status: string; blocker: string | null }[] })[];
}

async function loadEnv(db: Db): Promise<Env> {
  const [topo, outages, resources] = await Promise.all([loadTopology(db), outageState(db), db.networkResource.findMany({ include: { services: true } })]);
  return { topo, dnsDown: outages.dnsDown, resources };
}

export interface ClientInfo {
  deviceId: string | null;
  hostname: string | null;
  online: boolean;
  dnsOk: boolean;
  domainJoined: boolean;
  location: string | null;
}

async function clientInfo(client: FsClient, db: Db): Promise<ClientInfo> {
  if (!client.deviceId) return { deviceId: null, hostname: null, online: true, dnsOk: true, domainJoined: true, location: null };
  const d = await db.device.findUnique({ where: { id: client.deviceId }, include: { assignedEmployee: { select: { officeLocation: true } } } });
  if (!d) return { deviceId: null, hostname: null, online: false, dnsOk: false, domainJoined: false, location: null };
  return { deviceId: d.id, hostname: d.hostname, online: d.onlineStatus === "ONLINE", dnsOk: d.dnsServers.replace(/\s/g, "") === CORPORATE_DNS, domainJoined: d.domainJoined, location: d.assignedEmployee?.officeLocation ?? null };
}

const smbHealthy = (r: Env["resources"][number]) => {
  const s = r.services.find((x) => x.name === "LanmanServer");
  return !s || (s.status === "Running" && !s.blocker);
};

/**
 * Steps 1–4: from this client, which server and share does the path reach? Throws the
 * error Windows would show, with the real cause in `detail` for technicians.
 */
export async function connect(path: string, client: FsClient, db: Db = prisma, env?: Env) {
  const unc = parseUnc(path);
  if (!unc) throw new FsError("BAD_PATH", `"${path}" isn't a network path. Use \\\\server\\share.`);
  const e = env ?? (await loadEnv(db));
  const c = await clientInfo(client, db);
  if (!c.online) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `${c.hostname ?? "The computer"} has no working network connection.`);

  let server: Env["resources"][number] | undefined;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(unc.host)) {
    server = e.resources.find((r) => r.ipAddress === unc.host && r.type === "FILE_SERVER") ?? e.resources.find((r) => r.ipAddress === unc.host);
    if (!server) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `Nothing answers at ${unc.host}.`);
  } else {
    const name = shortHost(unc.host);
    if (!c.dnsOk) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `${c.hostname} isn't using the corporate DNS servers, so it can't resolve ${name}.`);
    if (e.dnsDown) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `DNS is down: ${name} can't be resolved.`);
    const named = e.resources.find((r) => r.name.toLowerCase() === name.toLowerCase());
    if (!named) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `There is no DNS record for ${name}.`);
    const ip = named.dnsRecordIp ?? named.ipAddress;
    server = e.resources.find((r) => r.ipAddress === ip && r.type === named.type) ?? e.resources.find((r) => r.ipAddress === ip);
    if (!server) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `${name} resolves to ${ip}, but no server answers at that address (stale DNS A record).`);
  }
  const path_ = c.deviceId ? e.topo.fromSite(c.location, server.name) : e.topo.fromProbe(server.name);
  if (!path_.ok) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `No route to ${server.name}: ${path_.reason ?? `${path_.brokenAt} is down`}.`);
  if (server.status === "Offline") throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `${server.name} is offline.`);
  if (!smbHealthy(server)) throw new FsError("PATH_NOT_FOUND", FS_MESSAGES.PATH_NOT_FOUND, `The Server (SMB) service on ${server.name} isn't running.`);
  const share = await db.fileShare.findFirst({ where: { server: server.name, name: unc.share } });
  const shareCi = share ?? (await db.fileShare.findMany({ where: { server: server.name } })).find((s) => s.name.toLowerCase() === unc.share.toLowerCase()) ?? null;
  if (!shareCi) throw new FsError("NAME_NOT_FOUND", FS_MESSAGES.NAME_NOT_FOUND, `${server.name} has no share named "${unc.share}".`);
  if (!shareCi.enabled) throw new FsError("NAME_NOT_FOUND", FS_MESSAGES.NAME_NOT_FOUND, `The share ${shareCi.name} on ${server.name} is disabled (not shared).`);
  return { unc, server, share: shareCi, client: c };
}

/** Walks the path inside the share. Returns the folder chain (root → target) and the target item. */
async function walk(shareId: string, parts: string[], db: Db) {
  const chain: ShareItem[] = [];
  let parentId: string | null = null;
  let target: ShareItem | null = null;
  for (let i = 0; i < parts.length; i++) {
    const siblings: ShareItem[] = await db.shareItem.findMany({ where: { shareId, parentId } });
    const hit = siblings.find((s) => s.name.toLowerCase() === parts[i].toLowerCase());
    if (!hit) return { chain, target: null, missing: parts.slice(0, i + 1).join("\\") };
    if (i < parts.length - 1 && !hit.isFolder) return { chain, target: null, missing: parts.slice(0, i + 2).join("\\") };
    if (hit.isFolder) chain.push(hit);
    target = hit;
    parentId = hit.id;
  }
  return { chain, target, missing: null as string | null };
}

async function accessFor(client: FsClient, shareId: string, folderIds: string[], db: Db): Promise<EffectiveShareAccess> {
  // The data center with no person behind it is the server's own administrator console.
  if (!client.employeeId) return { level: "FULL_CONTROL", shareLevel: "FULL_CONTROL", ntfsLevel: "FULL_CONTROL", grantedVia: ["BUILTIN\\Administrators"], deniedBy: [] };
  return effectiveAccessAt(client.employeeId, shareId, folderIds, db);
}

function need(level: AccessLevel, have: EffectiveShareAccess, what: string) {
  if (ACCESS_RANK[have.level] < ACCESS_RANK[level]) {
    const why = have.deniedBy.length ? `denied by ${have.deniedBy.map((d) => d.group).join(", ")}` : have.level === "NONE" ? `no permission (share: ${ACCESS_LABEL[have.shareLevel]}, NTFS: ${ACCESS_LABEL[have.ntfsLevel]})` : `only ${ACCESS_LABEL[have.level]} (share: ${ACCESS_LABEL[have.shareLevel]}, NTFS: ${ACCESS_LABEL[have.ntfsLevel]})`;
    throw new FsError("ACCESS_DENIED", FS_MESSAGES.ACCESS_DENIED, `${what} needs ${ACCESS_LABEL[level]}; the user has ${why}.`);
  }
}

async function log(db: Db, shareId: string, client: FsClient, hostname: string | null, path: string, action: string, result: "ALLOWED" | "DENIED" | "FAILED", detail?: string | null) {
  await db.shareAccessLog.create({ data: { shareId, employeeId: client.employeeId, userName: client.actorName ?? client.userName, deviceHostname: hostname, path, action, result, detail: detail ?? null } });
}

/** Runs one operation, logging the outcome in the share's access history either way. */
async function audited<T>(db: Db, path: string, client: FsClient, action: string, run: (ctx: Awaited<ReturnType<typeof connect>>) => Promise<T>): Promise<T> {
  let ctx: Awaited<ReturnType<typeof connect>> | null = null;
  try {
    ctx = await connect(path, client, db);
    const out = await run(ctx);
    if (action !== "LIST") await log(db, ctx.share.id, client, ctx.client.hostname, path, action, "ALLOWED");
    return out;
  } catch (err) {
    if (ctx && err instanceof FsError) await log(db, ctx.share.id, client, ctx.client.hostname, path, action, err.code === "ACCESS_DENIED" ? "DENIED" : "FAILED", err.detail ?? err.message);
    throw err;
  }
}

// ── capacity ────────────────────────────────────────────────────────────────────────

export interface VolumeUsage {
  server: string;
  capacityGB: number | null;
  systemUsedGB: number;
  sharesUsedGB: number;
  usedGB: number;
  freeGB: number | null;
  percentUsed: number | null;
  shares: { shareId: string; name: string; usedBytes: number; quotaMB: number | null }[];
}

const GB = 1024 ** 3;

export async function volumeUsage(serverName: string, db: Db = prisma): Promise<VolumeUsage> {
  const r = await db.networkResource.findUnique({ where: { name: serverName } });
  const shares = await db.fileShare.findMany({ where: { server: serverName }, orderBy: { name: "asc" } });
  const sums = shares.length ? await db.shareItem.groupBy({ by: ["shareId"], where: { shareId: { in: shares.map((s) => s.id) } }, _sum: { sizeBytes: true } }) : [];
  const used = (id: string) => sums.find((x) => x.shareId === id)?._sum.sizeBytes ?? 0;
  const sharesUsedGB = shares.reduce((a, s) => a + used(s.id), 0) / GB;
  const systemUsedGB = r?.diskSystemUsedGB ?? 0;
  const usedGB = systemUsedGB + sharesUsedGB;
  const cap = r?.diskCapacityGB ?? null;
  return {
    server: serverName,
    capacityGB: cap,
    systemUsedGB,
    sharesUsedGB,
    usedGB,
    freeGB: cap == null ? null : Math.max(0, cap - usedGB),
    percentUsed: cap ? Math.min(100, (usedGB / cap) * 100) : null,
    shares: shares.map((s) => ({ shareId: s.id, name: s.name, usedBytes: used(s.id), quotaMB: s.quotaMB })),
  };
}

async function assertSpace(share: FileShare, addBytes: number, db: Db) {
  if (addBytes <= 0) return;
  const v = await volumeUsage(share.server, db);
  if (v.freeGB != null && addBytes / GB > v.freeGB) throw new FsError("DISK_FULL", FS_MESSAGES.DISK_FULL, `The data volume on ${share.server} has ${v.freeGB.toFixed(2)} GB free.`);
  const s = v.shares.find((x) => x.shareId === share.id);
  if (share.quotaMB != null && s && s.usedBytes + addBytes > share.quotaMB * 1024 * 1024) throw new FsError("DISK_FULL", FS_MESSAGES.DISK_FULL, `The ${share.name} share is at its ${share.quotaMB} MB quota.`);
}

/** Whether a small write would succeed on this share (used by the share_writable check). */
export async function shareHasSpace(shareId: string, db: Db = prisma, bytes = 1024 * 1024) {
  const share = await db.fileShare.findUniqueOrThrow({ where: { id: shareId } });
  try {
    await assertSpace(share, bytes, db);
    return { ok: true, reason: null as string | null };
  } catch (e) {
    return { ok: false, reason: e instanceof FsError ? (e.detail ?? e.message) : String(e) };
  }
}

// ── reading ─────────────────────────────────────────────────────────────────────────

export interface FolderEntry {
  id: string;
  name: string;
  isFolder: boolean;
  sizeBytes: number;
  modifiedAt: string;
  modifiedBy: string;
}

export interface FolderListing {
  path: string;
  share: { id: string; name: string; server: string };
  access: AccessLevel;
  accessLabel: string;
  entries: FolderEntry[];
}

export async function listFolder(path: string, client: FsClient, db: Db = prisma): Promise<FolderListing> {
  return audited(db, path, client, "LIST", async ({ unc, share }) => {
    const { chain, target, missing } = await walk(share.id, unc.parts, db);
    if (missing) throw new FsError("FILE_NOT_FOUND", "The system cannot find the path specified.", `${missing} doesn't exist in ${share.name}.`);
    if (target && !target.isFolder) throw new FsError("BAD_PATH", "The directory name is invalid.");
    const access = await accessFor(client, share.id, chain.map((f) => f.id), db);
    need("READ", access, `Opening ${path}`);
    const items = await db.shareItem.findMany({ where: { shareId: share.id, parentId: target?.id ?? null }, orderBy: [{ isFolder: "desc" }, { name: "asc" }] });
    return {
      path,
      share: { id: share.id, name: share.name, server: share.server },
      access: access.level,
      accessLabel: ACCESS_LABEL[access.level],
      entries: items.map((i) => ({ id: i.id, name: i.name, isFolder: i.isFolder, sizeBytes: i.sizeBytes, modifiedAt: i.modifiedAt.toISOString(), modifiedBy: i.modifiedByName })),
    };
  });
}

export async function readFile(path: string, client: FsClient, db: Db = prisma) {
  return audited(db, path, client, "READ", async ({ unc, share }) => {
    const { chain, target, missing } = await walk(share.id, unc.parts, db);
    if (missing || !target) throw new FsError("FILE_NOT_FOUND", "The system cannot find the file specified.");
    if (target.isFolder) throw new FsError("BAD_PATH", `${target.name} is a folder.`);
    need("READ", await accessFor(client, share.id, chain.map((f) => f.id), db), `Opening ${path}`);
    return { name: target.name, content: target.content, sizeBytes: target.sizeBytes, binary: target.content == null, modifiedAt: target.modifiedAt, modifiedBy: target.modifiedByName };
  });
}

/** Test-Path: does the path exist and can this user see it? Never throws for a missing path. */
export async function testPath(path: string, client: FsClient, db: Db = prisma) {
  try {
    const { unc, share } = await connect(path, client, db);
    const { chain, target, missing } = await walk(share.id, unc.parts, db);
    if (missing) return { exists: false, reason: `${missing} doesn't exist.` };
    const folders = target && !target.isFolder ? chain : chain;
    const a = await accessFor(client, share.id, folders.map((f) => f.id), db);
    return a.level === "NONE" ? { exists: false, reason: FS_MESSAGES.ACCESS_DENIED } : { exists: true, reason: null };
  } catch (e) {
    if (e instanceof FsError) return { exists: false, reason: e.detail ?? e.message };
    throw e;
  }
}

// ── writing ─────────────────────────────────────────────────────────────────────────

const now = () => new Date();

async function parentOf(path: string, client: FsClient, db: Db) {
  const ctx = await connect(path, client, db);
  if (!ctx.unc.parts.length) throw new FsError("BAD_PATH", "Choose a file or folder inside the share.");
  const parentParts = ctx.unc.parts.slice(0, -1);
  const w = await walk(ctx.share.id, parentParts, db);
  if (w.missing) throw new FsError("FILE_NOT_FOUND", "The system cannot find the path specified.");
  const parent = w.target;
  if (parent && !parent.isFolder) throw new FsError("BAD_PATH", "The directory name is invalid.");
  return { ...ctx, parent, chain: w.chain, name: ctx.unc.parts.at(-1)! };
}

async function itemAt(path: string, client: FsClient, db: Db) {
  const ctx = await connect(path, client, db);
  const w = await walk(ctx.share.id, ctx.unc.parts, db);
  if (w.missing || !w.target) throw new FsError("FILE_NOT_FOUND", "The system cannot find the file specified.");
  const parentChain = w.target.isFolder ? w.chain.slice(0, -1) : w.chain;
  return { ...ctx, item: w.target, parentChain };
}

async function nameTaken(shareId: string, parentId: string | null, name: string, db: Db, exceptId?: string) {
  const siblings = await db.shareItem.findMany({ where: { shareId, parentId }, select: { id: true, name: true } });
  return siblings.some((s) => s.id !== exceptId && s.name.toLowerCase() === name.toLowerCase());
}

export async function createItem(folderPath: string, input: { name: string; isFolder: boolean; content?: string }, client: FsClient, db: Db = prisma) {
  const name = assertValidName(input.name);
  const full = `${folderPath.replace(/\\+$/, "")}\\${name}`;
  return audited(db, full, client, input.isFolder ? "CREATE_FOLDER" : "CREATE", async () => {
    const { share, parent, chain } = await parentOf(full, client, db);
    need("MODIFY", await accessFor(client, share.id, chain.map((f) => f.id), db), `Creating ${name}`);
    if (await nameTaken(share.id, parent?.id ?? null, name, db)) throw new FsError("ALREADY_EXISTS", `Cannot create "${name}" because a file or folder with that name already exists.`);
    const content = input.isFolder ? null : (input.content ?? "");
    const size = content == null ? 0 : Buffer.byteLength(content, "utf8");
    await assertSpace(share, size, db);
    return db.shareItem.create({ data: { shareId: share.id, parentId: parent?.id ?? null, name, isFolder: input.isFolder, content, sizeBytes: size, createdByName: client.userName, modifiedByName: client.userName } });
  });
}

export async function writeFile(path: string, content: string, client: FsClient, db: Db = prisma) {
  return audited(db, path, client, "WRITE", async () => {
    const { share, item, parentChain } = await itemAt(path, client, db);
    if (item.isFolder) throw new FsError("BAD_PATH", `${item.name} is a folder.`);
    need("MODIFY", await accessFor(client, share.id, parentChain.map((f) => f.id), db), `Saving ${item.name}`);
    const size = Buffer.byteLength(content, "utf8");
    await assertSpace(share, size - item.sizeBytes, db);
    return db.shareItem.update({ where: { id: item.id }, data: { content, sizeBytes: size, modifiedAt: now(), modifiedByName: client.userName } });
  });
}

export async function renameItem(path: string, newName: string, client: FsClient, db: Db = prisma) {
  const name = assertValidName(newName);
  return audited(db, path, client, "RENAME", async () => {
    const { share, item, parentChain } = await itemAt(path, client, db);
    need("MODIFY", await accessFor(client, share.id, parentChain.map((f) => f.id), db), `Renaming ${item.name}`);
    if (await nameTaken(share.id, item.parentId, name, db, item.id)) throw new FsError("ALREADY_EXISTS", `There is already a file or folder named "${name}" here.`);
    return db.shareItem.update({ where: { id: item.id }, data: { name, modifiedAt: now(), modifiedByName: client.userName } });
  });
}

export async function deleteItem(path: string, client: FsClient, db: Db = prisma) {
  return audited(db, path, client, "DELETE", async () => {
    const { share, item, parentChain } = await itemAt(path, client, db);
    need("MODIFY", await accessFor(client, share.id, parentChain.map((f) => f.id), db), `Deleting ${item.name}`);
    if (item.isFolder) {
      // Everything below must be deletable by this user too (a protected subfolder stops it).
      const below = await descendants(item.id, db);
      for (const f of below.filter((x) => x.isFolder)) {
        const chainIds = [...parentChain.map((p) => p.id), item.id, ...(await ancestorsBetween(f.id, item.id, db))];
        need("MODIFY", await accessFor(client, share.id, chainIds, db), `Deleting ${f.name}`);
      }
    }
    await db.shareItem.delete({ where: { id: item.id } });
    return { deleted: item.name };
  });
}

async function descendants(folderId: string, db: Db): Promise<ShareItem[]> {
  const out: ShareItem[] = [];
  let frontier = [folderId];
  while (frontier.length) {
    const kids = await db.shareItem.findMany({ where: { parentId: { in: frontier } } });
    out.push(...kids);
    frontier = kids.filter((k) => k.isFolder).map((k) => k.id);
  }
  return out;
}

/** Folder ids from just below `topId` down to and including `id`. */
async function ancestorsBetween(id: string, topId: string, db: Db) {
  const ids: string[] = [];
  let cur = await db.shareItem.findUnique({ where: { id } });
  while (cur && cur.id !== topId) {
    ids.unshift(cur.id);
    cur = cur.parentId ? await db.shareItem.findUnique({ where: { id: cur.parentId } }) : null;
  }
  return ids;
}

async function copyTree(src: ShareItem, shareId: string, parentId: string | null, name: string, by: string, db: Db) {
  const created = await db.shareItem.create({ data: { shareId, parentId, name, isFolder: src.isFolder, content: src.content, sizeBytes: src.sizeBytes, createdByName: by, modifiedByName: by } });
  if (src.isFolder) for (const k of await db.shareItem.findMany({ where: { parentId: src.id } })) await copyTree(k, shareId, created.id, k.name, by, db);
  return created;
}

async function treeSize(item: ShareItem, db: Db) {
  if (!item.isFolder) return item.sizeBytes;
  return (await descendants(item.id, db)).reduce((a, x) => a + x.sizeBytes, 0);
}

/** Copy (or move) a file or folder into a folder, possibly on another share. */
export async function copyItem(srcPath: string, destFolderPath: string, client: FsClient, opts: { move?: boolean } = {}, db: Db = prisma) {
  return audited(db, srcPath, client, opts.move ? "MOVE" : "COPY", async () => {
    const src = await itemAt(srcPath, client, db);
    need(opts.move ? "MODIFY" : "READ", await accessFor(client, src.share.id, src.parentChain.map((f) => f.id), db), `${opts.move ? "Moving" : "Copying"} ${src.item.name}`);
    const dest = await connect(destFolderPath, client, db);
    const w = await walk(dest.share.id, dest.unc.parts, db);
    if (w.missing || (w.target && !w.target.isFolder)) throw new FsError("FILE_NOT_FOUND", "The destination folder doesn't exist.");
    need("MODIFY", await accessFor(client, dest.share.id, w.chain.map((f) => f.id), db), `Writing to ${destFolderPath}`);
    const destParentId = w.target?.id ?? null;
    if (src.item.isFolder && destParentId && (destParentId === src.item.id || (await descendants(src.item.id, db)).some((d) => d.id === destParentId))) {
      throw new FsError("BAD_PATH", "The destination folder is a subfolder of the source folder.");
    }
    if (await nameTaken(dest.share.id, destParentId, src.item.name, db)) throw new FsError("ALREADY_EXISTS", `The destination already has a file or folder named "${src.item.name}".`);
    const size = await treeSize(src.item, db);
    const sameVolume = dest.share.server === src.share.server;
    if (!(opts.move && sameVolume)) await assertSpace(dest.share, size, db);
    if (opts.move && dest.share.id === src.share.id) {
      return db.shareItem.update({ where: { id: src.item.id }, data: { parentId: destParentId, modifiedAt: now(), modifiedByName: client.userName } });
    }
    const created = await copyTree(src.item, dest.share.id, destParentId, src.item.name, client.userName, db);
    if (opts.move) await db.shareItem.delete({ where: { id: src.item.id } });
    return created;
  });
}

// ── ACLs (Get-Acl, Explorer's Security tab) ─────────────────────────────────────────

export async function aclFor(path: string, client: FsClient, db: Db = prisma) {
  const { unc, share } = await connect(path, client, db);
  const { chain, target, missing } = await walk(share.id, unc.parts, db);
  if (missing) throw new FsError("FILE_NOT_FOUND", "Cannot find path because it does not exist.");
  const full = await db.fileShare.findUniqueOrThrow({ where: { id: share.id }, include: { ntfsPermissions: { include: { group: true } } } });
  type Ace = { identity: string; access: string; type: string; inherited: boolean };
  let aces: Ace[] = full.ntfsPermissions.map((p) => ({ identity: p.group.name, access: p.access, type: p.type, inherited: unc.parts.length > 0 }));
  const folders = await db.shareItem.findMany({ where: { id: { in: chain.map((c) => c.id) } }, include: { permissions: { include: { group: true } } } });
  for (const c of chain) {
    const f = folders.find((x) => x.id === c.id)!;
    const own = f.permissions.map((p) => ({ identity: p.group.name, access: p.access, type: p.type, inherited: false }));
    const isTarget = target?.id === f.id;
    aces = f.inheritPermissions ? [...aces.map((a) => ({ ...a, inherited: true })), ...own.map((a) => ({ ...a, inherited: !isTarget }))] : own.map((a) => ({ ...a, inherited: !isTarget }));
  }
  return { path, owner: "BUILTIN\\Administrators", inheritanceEnabled: target?.isFolder ? target.inheritPermissions : true, aces };
}

/** For the employee's own view: effective access to a share root, from a given computer. */
export async function shareAccessFrom(employeeId: string, shareId: string, deviceId: string | null, db: Db = prisma) {
  const share = await db.fileShare.findUniqueOrThrow({ where: { id: shareId } });
  try {
    await connect(share.uncPath, { employeeId, userName: "", deviceId }, db);
  } catch (e) {
    if (e instanceof FsError) return { reachable: false, error: e.message, detail: e.detail, level: "NONE" as AccessLevel };
    throw e;
  }
  const groups = await effectiveGroupIds(employeeId, db);
  const a = await effectiveAccessAt(employeeId, shareId, [], db, groups);
  return { reachable: true, error: null, detail: null, level: a.level };
}

export { loadEnv as loadFileServerEnv };
