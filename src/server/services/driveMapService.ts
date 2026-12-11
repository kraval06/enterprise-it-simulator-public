import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { ACCESS_LABEL, effectiveAccessAt, effectiveGroupIds, type AccessLevel } from "@/server/services/fileShareService";
import { connect, FsError, parseUnc } from "@/server/services/fileServerService";
import type { Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Mapped network drives for a user. Two sources, like Windows:
 *
 *  - Group Policy drive maps (GPO settingsJson.drives: { letter, path, group? }) from GPOs
 *    linked to the user's OU or a parent OU, optionally targeted to a security group
 *    (effective membership, nested groups included). They are applied when the user signs
 *    in or `gpupdate` runs on their computer, and stored as applied
 *    (Employee.gpoDrivesJson), so a fixed GPO only shows up after a refresh — exactly the
 *    behaviour technicians have to reason about. A user who has never had policy applied
 *    gets it on first read.
 *  - The user's own mappings (DriveMapping): net use / New-SmbMapping / Explorer's
 *    "Map network drive", persistent or not, optionally with other credentials (/user:).
 *
 * A drive's status is always evaluated live through fileServerService.connect() as the
 * identity the mapping uses, from the user's computer.
 */

export interface GpoDriveMap {
  letter: string;
  path: string;
  gpo: string;
  group: string | null;
}

export interface DriveStatus {
  letter: string;
  uncPath: string;
  source: "GPO" | "USER";
  gpo: string | null;
  persistent: boolean;
  credentialUser: string | null;
  status: "OK" | "DISCONNECTED" | "UNAVAILABLE";
  /** What Windows shows (employee-safe). */
  error: string | null;
  /** The real cause, for technicians. */
  detail: string | null;
  shareId: string | null;
  shareName: string | null;
  access: AccessLevel;
  accessLabel: string;
}

export const normalizeLetter = (raw: string) => {
  const m = /^([A-Za-z]):?\\?$/.exec(raw.trim());
  return m ? `${m[1].toUpperCase()}:` : null;
};
const LOCAL_LETTERS = new Set(["A:", "B:", "C:", "D:"]);

async function ouChain(ouId: string | null, db: Db) {
  const out: string[] = [];
  for (let id = ouId, depth = 0; id && depth < 10; depth++) {
    const ou: { id: string; parentId: string | null } | null = await db.organizationalUnit.findUnique({ where: { id }, select: { id: true, parentId: true } });
    if (!ou) break;
    out.push(ou.id);
    id = ou.parentId;
  }
  return out;
}

/** Drive maps current Group Policy would give this user (not what is applied yet). */
export async function policyDriveMapsFor(employeeId: string, db: Db = prisma): Promise<GpoDriveMap[]> {
  const e = await db.employee.findUnique({ where: { id: employeeId }, select: { organizationalUnitId: true } });
  if (!e) return [];
  const groups = await effectiveGroupIds(employeeId, db);
  const groupNames = new Set((await db.securityGroup.findMany({ where: { id: { in: [...groups] } }, select: { name: true } })).map((g) => g.name.toLowerCase()));
  const out: GpoDriveMap[] = [];
  for (const ouId of await ouChain(e.organizationalUnitId, db)) {
    const links = await db.gPOLink.findMany({ where: { ouId }, include: { gpo: true }, orderBy: { gpo: { name: "asc" } } });
    for (const link of links) {
      let settings: { drives?: { letter: string; path: string; group?: string | null }[] } = {};
      try {
        settings = JSON.parse(link.gpo.settingsJson || "{}");
      } catch {
        continue;
      }
      for (const d of settings.drives ?? []) {
        const letter = normalizeLetter(d.letter);
        if (!letter || !d.path || out.some((x) => x.letter === letter)) continue;
        if (d.group && !groupNames.has(d.group.toLowerCase())) continue;
        out.push({ letter, path: d.path, gpo: link.gpo.name, group: d.group ?? null });
      }
    }
  }
  return out;
}

/** gpupdate / sign-in: applies current policy to the user and records it. */
export async function applyUserPolicy(employeeId: string, db: Db = prisma, now = new Date()) {
  const before = await appliedSnapshot(employeeId, db);
  const drives = await policyDriveMapsFor(employeeId, db);
  await db.employee.update({ where: { id: employeeId }, data: { gpoDrivesJson: JSON.stringify(drives), gpoAppliedAt: now } });
  const key = (d: GpoDriveMap) => `${d.letter}=${d.path.toLowerCase()}`;
  return {
    drives,
    added: drives.filter((d) => !(before ?? []).some((b) => key(b) === key(d))),
    removed: (before ?? []).filter((b) => !drives.some((d) => key(b) === key(d))),
  };
}

async function appliedSnapshot(employeeId: string, db: Db): Promise<GpoDriveMap[] | null> {
  const e = await db.employee.findUnique({ where: { id: employeeId }, select: { gpoDrivesJson: true } });
  if (!e?.gpoDrivesJson) return null;
  try {
    return JSON.parse(e.gpoDrivesJson) as GpoDriveMap[];
  } catch {
    return null;
  }
}

const sameMap = (a: GpoDriveMap, b: GpoDriveMap) =>
  a.letter === b.letter && a.path.toLowerCase() === b.path.toLowerCase() && a.gpo === b.gpo && (a.group ?? null) === (b.group ?? null);

/**
 * Re-applies policy for a user whose applied drive maps no longer match current policy (a
 * session reset repaired a GPO, a link or a group after this user's last refresh). A snapshot
 * that still matches is left alone, applied time included; returns whether it changed.
 */
export async function refreshIfStale(employeeId: string, db: Db = prisma, now = new Date()): Promise<boolean> {
  const applied = await appliedSnapshot(employeeId, db);
  if (!applied) return false; // never applied: policy is evaluated on first read anyway
  const policy = await policyDriveMapsFor(employeeId, db);
  if (applied.length === policy.length && applied.every((d, i) => sameMap(d, policy[i]))) return false;
  await db.employee.update({ where: { id: employeeId }, data: { gpoDrivesJson: JSON.stringify(policy), gpoAppliedAt: now } });
  return true;
}

/** The GPO drive maps as last applied; a user never refreshed gets policy now (first sign-in). */
export async function appliedGpoDrives(employeeId: string, db: Db = prisma): Promise<GpoDriveMap[]> {
  return (await appliedSnapshot(employeeId, db)) ?? (await applyUserPolicy(employeeId, db)).drives;
}

/** Live status of one path as an identity, from a computer. */
export async function probePath(path: string, identityId: string | null, deviceId: string | null, db: Db = prisma) {
  try {
    const { share, unc } = await connect(path, { employeeId: identityId, userName: "", deviceId }, db);
    let folderIds: string[] = [];
    if (unc.parts.length) {
      let parentId: string | null = null;
      for (const part of unc.parts) {
        const kids: { id: string; name: string; isFolder: boolean }[] = await db.shareItem.findMany({ where: { shareId: share.id, parentId }, select: { id: true, name: true, isFolder: true } });
        const hit = kids.find((k) => k.isFolder && k.name.toLowerCase() === part.toLowerCase());
        if (!hit) return { ok: false, share, error: "The network path was not found.", detail: `${unc.parts.join("\\")} doesn't exist in ${share.name}.`, level: "NONE" as AccessLevel };
        folderIds.push(hit.id);
        parentId = hit.id;
      }
    }
    if (!identityId) return { ok: true, share, error: null, detail: null, level: "FULL_CONTROL" as AccessLevel };
    const a = await effectiveAccessAt(identityId, share.id, folderIds, db);
    folderIds = [];
    if (a.level === "NONE") return { ok: false, share, error: "Access is denied.", detail: a.deniedBy.length ? `Denied by ${a.deniedBy.map((d) => d.group).join(", ")}.` : `No permission (share ${ACCESS_LABEL[a.shareLevel]}, NTFS ${ACCESS_LABEL[a.ntfsLevel]}).`, level: a.level };
    return { ok: true, share, error: null, detail: null, level: a.level };
  } catch (e) {
    if (e instanceof FsError) return { ok: false, share: null, error: e.message, detail: e.detail, level: "NONE" as AccessLevel };
    throw e;
  }
}

/** Primary computer the user is signed in to (their assigned, non-retired Windows device). */
export async function primaryDeviceFor(employeeId: string, db: Db = prisma) {
  return db.device.findFirst({ where: { assignedEmployeeId: employeeId, retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, orderBy: { hostname: "asc" } });
}

/**
 * Every drive the user has, with live status. `markDisconnected` (user-facing reads only:
 * Explorer, net use) records a mapping whose path failed as disconnected, the red X that
 * stays until the drive is opened or reconnected. The validator never passes it.
 */
export async function drivesFor(employeeId: string, deviceId: string | null, db: Db = prisma, opts: { markDisconnected?: boolean } = {}): Promise<DriveStatus[]> {
  const gpo = await appliedGpoDrives(employeeId, db);
  const mine = await db.driveMapping.findMany({ where: { employeeId }, orderBy: { letter: "asc" } });
  const creds = await db.employee.findMany({ where: { id: { in: mine.map((m) => m.credentialEmployeeId).filter((x): x is string => !!x) } }, select: { id: true, username: true, adEnabled: true, deletedAt: true } });
  const credNames = new Map(creds.map((e) => [e.id, e.username]));
  const out: DriveStatus[] = [];
  for (const g of gpo) {
    const p = await probePath(g.path, employeeId, deviceId, db);
    out.push({ letter: g.letter, uncPath: g.path, source: "GPO", gpo: g.gpo, persistent: true, credentialUser: null, status: p.ok ? "OK" : "UNAVAILABLE", error: p.error, detail: p.detail, shareId: p.share?.id ?? null, shareName: p.share?.name ?? null, access: p.level, accessLabel: ACCESS_LABEL[p.level] });
  }
  for (const m of mine) {
    if (out.some((d) => d.letter === m.letter)) continue;
    const identity = m.credentialEmployeeId ?? employeeId;
    const cred = m.credentialEmployeeId ? creds.find((c) => c.id === m.credentialEmployeeId) : null;
    // Saved credentials of an account that can no longer sign in fail before the path is even tried.
    const p =
      m.credentialEmployeeId && (!cred || cred.deletedAt || !cred.adEnabled)
        ? { ok: false, share: null, error: "The referenced account is currently disabled and may not be logged on to.", detail: `The drive was mapped with saved credentials for ${cred?.username ?? "a deleted account"}, which is disabled. Remove the mapping and map it again as the user.`, level: "NONE" as AccessLevel }
        : await probePath(m.uncPath, identity, deviceId, db);
    let disconnected = m.disconnected;
    if (!p.ok && !disconnected && opts.markDisconnected && !/Access is denied/.test(p.error ?? "")) {
      await db.driveMapping.update({ where: { id: m.id }, data: { disconnected: true } });
      disconnected = true;
    }
    out.push({
      letter: m.letter,
      uncPath: m.uncPath,
      source: "USER",
      gpo: null,
      persistent: m.persistent,
      credentialUser: m.credentialEmployeeId ? (credNames.get(m.credentialEmployeeId) ?? "(deleted account)") : null,
      status: disconnected ? "DISCONNECTED" : p.ok ? "OK" : "UNAVAILABLE",
      error: disconnected ? (p.ok ? "This network connection is disconnected. Open the drive (or reconnect it) to restore it." : (p.error ?? "Disconnected")) : p.error,
      detail: disconnected && p.ok ? "The mapping was marked disconnected when the path failed earlier; the path works now." : p.detail,
      shareId: p.share?.id ?? null,
      shareName: p.share?.name ?? null,
      access: p.level,
      accessLabel: ACCESS_LABEL[p.level],
    });
  }
  return out.sort((a, b) => a.letter.localeCompare(b.letter));
}

export class DriveError extends Error {
  constructor(
    message: string,
    public winCode: number,
    public detail: string | null = null
  ) {
    super(message);
  }
}

async function resolveCredential(username: string | undefined | null, db: Db) {
  if (!username) return null;
  const u = username.replace(/^.*\\/, "").replace(/@.*$/, "");
  const e = await db.employee.findFirst({ where: { username: u, deletedAt: null } });
  if (!e) throw new DriveError("The user name or password is incorrect.", 1326);
  if (!e.adEnabled) throw new DriveError("The referenced account is currently disabled and may not be logged on to.", 1331);
  return e;
}

/** net use X: \\server\share — map a drive for the user, after a real connection test. */
export async function mapDrive(employeeId: string, deviceId: string | null, rawLetter: string, uncPath: string, opts: { persistent?: boolean; credentialUsername?: string | null }, actor: Operator, db: Db = prisma) {
  const letter = normalizeLetter(rawLetter);
  if (!letter) throw new DriveError(`"${rawLetter}" isn't a drive letter.`, 87);
  if (!parseUnc(uncPath)) throw new DriveError("The network path was not found.", 53, `"${uncPath}" isn't a \\\\server\\share path.`);
  if (LOCAL_LETTERS.has(letter)) throw new DriveError("The local device name is already in use.", 85, `${letter} is a local drive.`);
  const existing = await drivesFor(employeeId, deviceId, db);
  if (existing.some((d) => d.letter === letter)) throw new DriveError("The local device name is already in use.", 85, `${letter} is already mapped${existing.find((d) => d.letter === letter)?.source === "GPO" ? " by Group Policy" : ""}. Delete it first (net use ${letter} /delete).`);
  const cred = await resolveCredential(opts.credentialUsername, db);
  const p = await probePath(uncPath, cred?.id ?? employeeId, deviceId, db);
  if (!p.ok) throw new DriveError(p.error ?? "The network path was not found.", p.error === "Access is denied." ? 5 : p.error?.includes("name cannot") ? 67 : 53, p.detail);
  const mapping = await db.driveMapping.create({ data: { employeeId, letter, uncPath, persistent: opts.persistent ?? true, credentialEmployeeId: cred?.id ?? null } });
  const who = await db.employee.findUnique({ where: { id: employeeId }, select: { username: true } });
  await logAudit({ actor, action: "DRIVE_MAP", targetType: "Employee", targetId: employeeId, relatedId: deviceId ?? undefined, details: `${who?.username}: mapped ${letter} to ${uncPath}${mapping.persistent ? " (persistent)" : ""}${cred ? ` as ${cred.username}` : ""}` }, db);
  return mapping;
}

/** net use X: /delete. A GPO drive is removed until the next policy refresh. */
export async function unmapDrive(employeeId: string, rawLetter: string, actor: Operator, db: Db = prisma, deviceId?: string | null) {
  const letter = normalizeLetter(rawLetter);
  if (!letter) throw new DriveError(`"${rawLetter}" isn't a drive letter.`, 87);
  const mine = await db.driveMapping.findUnique({ where: { employeeId_letter: { employeeId, letter } } });
  let what: string;
  if (mine) {
    await db.driveMapping.delete({ where: { id: mine.id } });
    what = `${letter} (${mine.uncPath})`;
  } else {
    const snap = await appliedGpoDrives(employeeId, db);
    const g = snap.find((d) => d.letter === letter);
    if (!g) throw new DriveError("The network connection could not be found.", 2250);
    await db.employee.update({ where: { id: employeeId }, data: { gpoDrivesJson: JSON.stringify(snap.filter((d) => d.letter !== letter)) } });
    what = `${letter} (${g.path}, from ${g.gpo} — returns at the next policy refresh)`;
  }
  const who = await db.employee.findUnique({ where: { id: employeeId }, select: { username: true } });
  await logAudit({ actor, action: "DRIVE_UNMAP", targetType: "Employee", targetId: employeeId, relatedId: deviceId ?? undefined, details: `${who?.username}: deleted ${what}` }, db);
  return what;
}

/** Opening a disconnected drive (or net use reconnect) restores it when the path works. */
export async function reconnectDrive(employeeId: string, deviceId: string | null, rawLetter: string, actor: Operator | null, db: Db = prisma) {
  const letter = normalizeLetter(rawLetter);
  const mine = letter ? await db.driveMapping.findUnique({ where: { employeeId_letter: { employeeId, letter } } }) : null;
  if (!mine) return { reconnected: false, error: null as string | null };
  if (!mine.disconnected) return { reconnected: false, error: null };
  const p = await probePath(mine.uncPath, mine.credentialEmployeeId ?? employeeId, deviceId, db);
  if (!p.ok) return { reconnected: false, error: p.error, detail: p.detail };
  await db.driveMapping.update({ where: { id: mine.id }, data: { disconnected: false } });
  if (actor) await logAudit({ actor, action: "DRIVE_RECONNECT", targetType: "Employee", targetId: employeeId, relatedId: deviceId ?? undefined, details: `Reconnected ${letter} (${mine.uncPath})` }, db);
  return { reconnected: true, error: null };
}

/** Sign-in after a restart: non-persistent mappings are gone and Group Policy applies again. */
export async function signInUser(employeeId: string, db: Db = prisma) {
  await db.driveMapping.deleteMany({ where: { employeeId, persistent: false } });
  return applyUserPolicy(employeeId, db);
}

/** Translates "S:\folder" to the UNC path behind the user's drive. */
export async function resolveDrivePath(employeeId: string, deviceId: string | null, path: string, db: Db = prisma) {
  const m = /^([A-Za-z]):\\?(.*)$/.exec(path.trim());
  if (!m) return path;
  const letter = `${m[1].toUpperCase()}:`;
  const d = (await drivesFor(employeeId, deviceId, db)).find((x) => x.letter === letter);
  if (!d) throw new DriveError(`${letter}\\ is not accessible. The system cannot find the drive specified.`, 15);
  const rest = m[2].replace(/\\+$/, "");
  return rest ? `${d.uncPath.replace(/\\+$/, "")}\\${rest}` : d.uncPath;
}
