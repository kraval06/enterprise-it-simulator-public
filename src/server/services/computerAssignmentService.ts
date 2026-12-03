import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { insertManagedDevice } from "@/server/services/deviceService";
import type { Asset, Operator, Prisma } from "@prisma/client";
import { allHostnamePrefixes, org, type OrgConfig } from "@/lib/org";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Computers for new hires: naming, eligibility, reservation and final assignment.
 *
 * Naming. Workstations are named <prefix>-<LT|DT><number>, e.g. MRTA-LT0148. The seed
 * allocates numbers from ONE counter shared by laptops and desktops (MRTA-LT0003 and
 * MRTA-DT0003 never both exist), so the next free number is the highest number used by
 * either type, plus one. The prefix and digit width are read from the hostnames in the
 * database, not hard-coded; a name is free only if no Device row (AD computer object +
 * Intune/Entra device — one merged model) has it, retired or not, and no live onboarding
 * reservation holds it.
 *
 * Eligibility. A spare must be the right category, In Storage, unassigned, not in Poor
 * condition, without an open repair work order, and — if it already has a Device row (a
 * reimaged spare) — that device must be unretired, unowned, with no failed component and
 * no open hardware issue. It must also not be held by another live reservation.
 *
 * Choice is deterministic: best condition first, then the newest purchase (most warranty
 * left), then the lowest asset tag.
 *
 * Reservation. A wizard claims a computer with a conditional update (`reservationToken`
 * IS NULL or expired), so two onboarding workflows can never hold the same computer.
 * Completing onboarding consumes the reservation in the same transaction that assigns
 * the computer; cancelling releases it; an abandoned reservation expires.
 */

export type ComputerKind = "LAPTOP" | "DESKTOP";
export const COMPUTER_KINDS: Record<ComputerKind, { category: "LAPTOP" | "DESKTOP"; deviceType: "WINDOWS_LAPTOP" | "WINDOWS_DESKTOP"; code: string; label: string }> = {
  LAPTOP: { category: "LAPTOP", deviceType: "WINDOWS_LAPTOP", code: "LT", label: "laptop" },
  DESKTOP: { category: "DESKTOP", deviceType: "WINDOWS_DESKTOP", code: "DT", label: "desktop" },
};
export const RESERVATION_TTL_MS = 30 * 60_000;
const CONDITION_RANK: Record<string, number> = { Excellent: 0, Good: 1, Fair: 2 };
const OPEN_WORK_ORDER_STATUSES = ["AWAITING_DIAGNOSIS", "AWAITING_PARTS", "READY_FOR_REPAIR", "IN_REPAIR", "TESTING"];
const WORKSTATION_NAME = /^(.*?)(LT|DT)(\d+)$/;

export class AssignmentError extends Error {}

export function kindForCategory(category: string): ComputerKind | null {
  return category === "LAPTOP" ? "LAPTOP" : category === "DESKTOP" ? "DESKTOP" : null;
}

/** Live reservations: unexpired ones only. An expired reservation frees its computer. */
const liveReservation = (now: Date): Prisma.AssetWhereInput => ({ reservationToken: { not: null }, reservationExpiresAt: { gt: now } });
const notReserved = (now: Date): Prisma.AssetWhereInput => ({ OR: [{ reservationToken: null }, { reservationExpiresAt: null }, { reservationExpiresAt: { lte: now } }] });

// ── Naming ──────────────────────────────────────────────────────────────────────

/**
 * Prefix and digit width for new workstation names. The prefix is the organization's
 * configured hostname prefix (Organization settings, `npm run org:migrate`); the width
 * follows the existing names (falls back to 4).
 */
export function namingConvention(hostnames: string[], o: OrgConfig = org()) {
  const prefixes = new Set(allHostnamePrefixes(o).map((p) => `${p}-`.toUpperCase()));
  const widths = new Map<number, number>();
  for (const h of hostnames) {
    const m = WORKSTATION_NAME.exec(h);
    if (!m || !prefixes.has(m[1].toUpperCase())) continue;
    widths.set(m[3].length, (widths.get(m[3].length) ?? 0) + 1);
  }
  const width = [...widths.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 4;
  return { prefix: `${o.hostnamePrefix}-`, width, prefixes };
}

/**
 * Pure: the next free name for `kind` given every taken name. Numbers come from one counter
 * shared by laptops and desktops under the current and any former prefix, so a renamed
 * organization keeps counting where it left off.
 */
export function nextNameFrom(kind: ComputerKind, taken: Iterable<string>, o: OrgConfig = org()) {
  const names = [...taken].map((n) => n.toUpperCase());
  const { prefix, width, prefixes } = namingConvention(names, o);
  const used = new Set(names);
  let max = 0;
  for (const h of names) {
    const m = WORKSTATION_NAME.exec(h);
    if (m && prefixes.has(m[1])) max = Math.max(max, parseInt(m[3], 10));
  }
  for (let n = max + 1; ; n++) {
    const name = `${prefix}${COMPUTER_KINDS[kind].code}${String(n).padStart(width, "0")}`;
    if (!used.has(name)) return name;
  }
}

async function takenNames(db: Db, now: Date, exceptToken?: string | null) {
  const [devices, reserved] = await Promise.all([
    db.device.findMany({ select: { hostname: true } }),
    db.asset.findMany({ where: { ...liveReservation(now), reservedHostname: { not: null }, ...(exceptToken ? { reservationToken: { not: exceptToken } } : {}) }, select: { reservedHostname: true } }),
  ]);
  return [...devices.map((d) => d.hostname), ...reserved.map((r) => r.reservedHostname!)];
}

/** The next available workstation name (unique across devices and live reservations). */
export async function nextComputerName(kind: ComputerKind, db: Db = prisma, opts: { exceptToken?: string | null; now?: Date } = {}) {
  return nextNameFrom(kind, await takenNames(db, opts.now ?? new Date(), opts.exceptToken));
}

/** Why `hostname` can't be used for a new computer, or null if it can. */
export async function hostnameProblem(hostname: string, db: Db = prisma, opts: { exceptToken?: string | null; ownDeviceId?: string | null; now?: Date } = {}) {
  const host = hostname.trim().toUpperCase();
  if (!/^[A-Z0-9-]{3,15}$/.test(host)) return "Computer name must be 3–15 letters, digits or hyphens.";
  const device = await db.device.findUnique({ where: { hostname: host }, select: { id: true } });
  if (device && device.id !== opts.ownDeviceId) return `A device named ${host} already exists.`;
  const now = opts.now ?? new Date();
  const held = await db.asset.findFirst({ where: { ...liveReservation(now), reservedHostname: host, ...(opts.exceptToken ? { reservationToken: { not: opts.exceptToken } } : {}) }, select: { assetTag: true, reservedByName: true } });
  if (held) return `${host} is reserved by another onboarding in progress (${held.assetTag}, ${held.reservedByName ?? "another technician"}).`;
  return null;
}

/** A free address from the workstation DHCP scope (same scope as Settings > DHCP). */
export async function leaseAddress(db: Db = prisma) {
  const taken = new Set((await db.device.findMany({ select: { ipAddress: true } })).map((d) => d.ipAddress));
  for (let third = 0; third < 40; third++) for (let host = 50; host < 250; host++) if (!taken.has(`10.20.${third}.${host}`)) return `10.20.${third}.${host}`;
  throw new Error("The workstation DHCP scope has no free addresses.");
}

// ── Eligibility ─────────────────────────────────────────────────────────────────

type Candidate = Asset & { device: { id: string; hostname: string; retired: boolean; assignedEmployeeId: string | null; deviceType: string; components: { status: string }[]; issues: { id: string }[] } | null; workOrders: { status: string }[] };

/** Why this asset can't be handed to a new hire (null = eligible). Reservation is checked separately. */
export function ineligibility(a: Candidate, kind: ComputerKind): string | null {
  const k = COMPUTER_KINDS[kind];
  if (a.category !== k.category) return `${a.assetTag} is a ${a.category.toLowerCase()}, not a ${k.label}.`;
  if (a.status !== "IN_STORAGE") return `${a.assetTag} isn't an In Storage ${k.label}: it is ${a.status.replace("_", " ").toLowerCase()}.`;
  if (a.assignedEmployeeId) return `${a.assetTag} is assigned to someone.`;
  if (!(a.conditionRating in CONDITION_RANK)) return `${a.assetTag} is in ${a.conditionRating} condition.`;
  if (a.workOrders.some((w) => OPEN_WORK_ORDER_STATUSES.includes(w.status))) return `${a.assetTag} has an open repair work order.`;
  if (a.device) {
    if (a.device.retired) return `${a.device.hostname} is retired.`;
    if (a.device.assignedEmployeeId) return `${a.device.hostname} still has a primary user.`;
    if (a.device.deviceType !== k.deviceType) return `${a.device.hostname} isn't a ${k.label}.`;
    if (a.device.components.some((c) => c.status === "FAILED")) return `${a.device.hostname} has a failed component.`;
    if (a.device.issues.length) return `${a.device.hostname} has an open hardware issue.`;
  }
  return null;
}

const candidateInclude = {
  device: { select: { id: true, hostname: true, retired: true, assignedEmployeeId: true, deviceType: true, components: { select: { status: true } }, issues: { where: { clearedAt: null }, select: { id: true } } } },
  workOrders: { select: { status: true } },
} satisfies Prisma.AssetInclude;

/** Deterministic order: condition, newest purchase, asset tag. */
export function compareCandidates(a: Pick<Asset, "conditionRating" | "purchaseDate" | "assetTag">, b: Pick<Asset, "conditionRating" | "purchaseDate" | "assetTag">) {
  return (CONDITION_RANK[a.conditionRating] ?? 9) - (CONDITION_RANK[b.conditionRating] ?? 9) || b.purchaseDate.getTime() - a.purchaseDate.getTime() || a.assetTag.localeCompare(b.assetTag);
}

/** Every eligible, unreserved computer of `kind`, best first. */
export async function eligibleComputers(kind: ComputerKind, db: Db = prisma, now = new Date()) {
  const rows = await db.asset.findMany({
    where: { category: COMPUTER_KINDS[kind].category, status: "IN_STORAGE", assignedEmployeeId: null, ...notReserved(now) },
    include: candidateInclude,
  });
  return rows.filter((a) => !ineligibility(a, kind)).sort(compareCandidates);
}

export async function availabilitySummary(db: Db = prisma, now = new Date()) {
  const [laptops, desktops] = await Promise.all([eligibleComputers("LAPTOP", db, now), eligibleComputers("DESKTOP", db, now)]);
  return { LAPTOP: laptops.length, DESKTOP: desktops.length };
}

// ── Reservation ─────────────────────────────────────────────────────────────────

export interface ReservedComputer {
  token: string;
  kind: ComputerKind;
  assetId: string;
  assetTag: string;
  serialNumber: string;
  manufacturer: string;
  model: string;
  conditionRating: string;
  purchaseDate: string;
  warrantyExpiration: string;
  location: string;
  /** The device record this spare already has (reimaged spare), or null for a new one. */
  existingDeviceId: string | null;
  /** The existing device's name, or the reserved name for the device created at enrollment. */
  hostname: string;
  hostnameFixed: boolean;
  expiresAt: string;
}

function shapeReservation(a: Asset & { device: { id: string; hostname: string } | null }): ReservedComputer {
  return {
    token: a.reservationToken!,
    kind: kindForCategory(a.category)!,
    assetId: a.id,
    assetTag: a.assetTag,
    serialNumber: a.serialNumber,
    manufacturer: a.manufacturer,
    model: a.model,
    conditionRating: a.conditionRating,
    purchaseDate: a.purchaseDate.toISOString(),
    warrantyExpiration: a.warrantyExpiration.toISOString(),
    location: a.location,
    existingDeviceId: a.device?.id ?? null,
    hostname: a.device?.hostname ?? a.reservedHostname!,
    hostnameFixed: !!a.device,
    expiresAt: a.reservationExpiresAt!.toISOString(),
  };
}

async function clearReservation(db: Db, token: string) {
  return db.asset.updateMany({ where: { reservationToken: token }, data: { reservationToken: null, reservedById: null, reservedByName: null, reservedAt: null, reservationExpiresAt: null, reservedHostname: null } });
}

/** Claims one specific asset if it is eligible and unreserved; null if someone got there first. */
async function claim(tx: Prisma.TransactionClient, asset: Candidate, kind: ComputerKind, actor: Operator, now: Date) {
  const token = randomUUID();
  const { count } = await tx.asset.updateMany({
    where: { id: asset.id, status: "IN_STORAGE", assignedEmployeeId: null, ...notReserved(now) },
    data: { reservationToken: token, reservedById: actor.id, reservedByName: actor.displayName, reservedAt: now, reservationExpiresAt: new Date(now.getTime() + RESERVATION_TTL_MS) },
  });
  if (!count) return null;
  if (!asset.device) await tx.asset.update({ where: { id: asset.id }, data: { reservedHostname: await nextComputerName(kind, tx, { exceptToken: token, now }) } });
  return shapeReservation(await tx.asset.findUniqueOrThrow({ where: { id: asset.id }, include: { device: { select: { id: true, hostname: true } } } }));
}

/**
 * "Auto-Assign Laptop/Desktop": reserves the best eligible computer for this wizard. A
 * reservation the wizard already holds (e.g. switching laptop → desktop) is released in
 * the same transaction. Returns null when nothing eligible is in storage — never invents
 * inventory and never takes a computer someone owns.
 */
export async function reserveNextComputer(kind: ComputerKind, actor: Operator, opts: { releaseToken?: string | null } = {}) {
  const now = new Date();
  const reserved = await prisma.$transaction(async (tx) => {
    if (opts.releaseToken) await releaseOwned(tx, opts.releaseToken, actor);
    for (const candidate of await eligibleComputers(kind, tx, now)) {
      const r = await claim(tx, candidate, kind, actor, now);
      if (!r) continue;
      await logAudit({ actor, action: "RESERVE_COMPUTER", targetType: "Asset", targetId: r.assetId, details: `${r.assetTag} (${r.manufacturer} ${r.model}) reserved for onboarding as ${r.hostname}` }, tx);
      return r;
    }
    return null;
  });
  return reserved;
}

/** Reserves a specific asset the technician picked from the list. */
export async function reserveSpecificComputer(assetId: string, actor: Operator, opts: { releaseToken?: string | null } = {}) {
  const now = new Date();
  const reserved = await prisma.$transaction(async (tx) => {
    if (opts.releaseToken) await releaseOwned(tx, opts.releaseToken, actor);
    const asset = await tx.asset.findUnique({ where: { id: assetId }, include: candidateInclude });
    if (!asset) throw new AssignmentError("That computer no longer exists.");
    const kind = kindForCategory(asset.category);
    if (!kind) throw new AssignmentError(`${asset.assetTag} isn't a laptop or desktop.`);
    const problem = ineligibility(asset, kind);
    if (problem) throw new AssignmentError(problem);
    const r = await claim(tx, asset, kind, actor, now);
    if (!r) throw new AssignmentError(`${asset.assetTag} is already reserved by another onboarding in progress.`);
    await logAudit({ actor, action: "RESERVE_COMPUTER", targetType: "Asset", targetId: r.assetId, details: `${r.assetTag} reserved for onboarding as ${r.hostname}` }, tx);
    return r;
  });
  return reserved;
}

async function releaseOwned(db: Db, token: string, actor: Operator) {
  const held = await db.asset.findUnique({ where: { reservationToken: token } });
  if (!held) return null;
  if (held.reservedById !== actor.id && actor.role !== "ADMIN") throw new AssignmentError("That reservation belongs to another technician.");
  await clearReservation(db, token);
  return held;
}

/** Cancel: returns the computer to the available pool. Idempotent. */
export async function releaseReservation(token: string, actor: Operator, reason = "Onboarding cancelled") {
  const held = await prisma.$transaction(async (tx) => {
    const released = await releaseOwned(tx, token, actor);
    if (released) await logAudit({ actor, action: "RELEASE_COMPUTER", targetType: "Asset", targetId: released.id, details: `${released.assetTag}: reservation released (${reason})` }, tx);
    return released;
  });
  return { released: !!held };
}

export async function getReservation(token: string, now = new Date()) {
  const a = await prisma.asset.findFirst({ where: { reservationToken: token, reservationExpiresAt: { gt: now } }, include: { device: { select: { id: true, hostname: true } } } });
  return a ? shapeReservation(a) : null;
}

/**
 * "Autofill Next Available Name": the next unused workstation name. With a reservation
 * for a spare that has no device yet, the name is also held on that reservation so a
 * concurrent wizard can't take it. Nothing is renamed or created here.
 */
export async function autofillComputerName(kind: ComputerKind, actor: Operator, token?: string | null) {
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const held = token ? await tx.asset.findFirst({ where: { reservationToken: token, reservationExpiresAt: { gt: now } }, include: { device: { select: { hostname: true } } } }) : null;
    if (held?.device) return { hostname: held.device.hostname, held: false, note: `${held.assetTag} already has the computer object ${held.device.hostname}; existing devices keep their name.` };
    const hostname = await nextComputerName(kind, tx, { exceptToken: token, now });
    if (held && held.reservedById === actor.id) {
      await tx.asset.update({ where: { id: held.id }, data: { reservedHostname: hostname } });
      return { hostname, held: true, note: `${hostname} is held for ${held.assetTag} until onboarding completes or is cancelled.` };
    }
    return { hostname, held: false, note: "Not held yet: auto-assign a computer to hold this name." };
  });
}

// ── Final assignment ────────────────────────────────────────────────────────────

/**
 * Consumes the reservation and hands the computer to the employee in ONE transaction:
 * asset → In Use + assigned (serial and asset tag unchanged), check-out history; with
 * `enroll`, the AD computer object / Intune device / Entra device (one Device row) is
 * created — or, for a reimaged spare, the existing one is reassigned under its existing
 * name — in the department OU, domain-joined, enrolled, with the employee as primary
 * user and a DHCP address so Remote Desktop can reach it. If anything throws, nothing is
 * written and the reservation is untouched (the caller releases it).
 */
export async function assignReservedComputer(input: { token: string; employeeId: string; hostname: string; organizationalUnitId: string | null; enroll: boolean }, actor: Operator) {
  const now = new Date();
  const result = await prisma.$transaction(
    async (tx) => {
      const asset = await tx.asset.findFirst({ where: { reservationToken: input.token }, include: candidateInclude });
      if (!asset) throw new AssignmentError("The computer reservation no longer exists — auto-assign a computer again.");
      if (!asset.reservationExpiresAt || asset.reservationExpiresAt <= now) throw new AssignmentError(`The reservation for ${asset.assetTag} expired — auto-assign a computer again.`);
      const kind = kindForCategory(asset.category)!;
      const problem = ineligibility(asset, kind);
      if (problem) throw new AssignmentError(problem);
      const employee = await tx.employee.findUniqueOrThrow({ where: { id: input.employeeId } });

      let deviceId: string | null = asset.device?.id ?? null;
      let hostname = asset.device?.hostname ?? input.hostname.trim().toUpperCase();
      if (!asset.device) {
        const issue = await hostnameProblem(hostname, tx, { exceptToken: input.token, now });
        if (issue) throw new AssignmentError(issue);
      }

      // Asset: conditional on still holding the reservation.
      const { count } = await tx.asset.updateMany({
        where: { id: asset.id, reservationToken: input.token, status: "IN_STORAGE", assignedEmployeeId: null },
        data: { status: "IN_USE", assignedEmployeeId: employee.id, reservationToken: null, reservedById: null, reservedByName: null, reservedAt: null, reservationExpiresAt: null, reservedHostname: null },
      });
      if (!count) throw new AssignmentError(`${asset.assetTag} was taken by another workflow.`);

      if (input.enroll) {
        if (asset.device) {
          await tx.device.update({ where: { id: asset.device.id }, data: { assignedEmployeeId: employee.id, organizationalUnitId: input.organizationalUnitId, domainJoined: true, intuneEnrolled: true, entraDeviceEnabled: true, enrollmentDate: now, lastCheckIn: now } });
        } else {
          const device = await insertManagedDevice({ hostname, deviceType: COMPUTER_KINDS[kind].deviceType, organizationalUnitId: input.organizationalUnitId, assignedEmployeeId: employee.id, ipAddress: await leaseAddress(tx) }, tx);
          await tx.device.update({ where: { id: device.id }, data: { intuneEnrolled: true, domainJoined: true, encryptionEnabled: true, entraDeviceEnabled: true, storageGB: kind === "DESKTOP" ? 512 : 512, ramGB: 16 } });
          await tx.asset.update({ where: { id: asset.id }, data: { deviceId: device.id } });
          deviceId = device.id;
        }
      } else {
        hostname = asset.device?.hostname ?? hostname;
      }
      await tx.assetMaintenanceEvent.create({
        data: { assetId: asset.id, eventType: "Check-out", notes: `Onboarding: checked out to ${employee.displayName} (${employee.employeeNumber})${input.enroll ? ` as ${hostname}` : ""}. Serial ${asset.serialNumber}.`, performedBy: actor.displayName },
      });
      await logAudit({ actor, action: "ASSET_CHECK_OUT", targetType: "Asset", targetId: asset.id, relatedId: employee.id, details: `${asset.assetTag} (${asset.serialNumber}) checked out to ${employee.displayName} during onboarding` }, tx);
      if (input.enroll && deviceId) await logAudit({ actor, action: "ASSIGN_COMPUTER", targetType: "Device", targetId: deviceId, relatedId: employee.id, details: `${hostname} (${asset.assetTag}) ${asset.device ? "reassigned" : "created"}: domain-joined, Intune-enrolled, primary user ${employee.displayName}` }, tx);
      return { assetId: asset.id, assetTag: asset.assetTag, serialNumber: asset.serialNumber, model: `${asset.manufacturer} ${asset.model}`, kind, deviceId, hostname, reusedDevice: !!asset.device };
    },
    { timeout: 30_000 }
  );
  return result;
}
