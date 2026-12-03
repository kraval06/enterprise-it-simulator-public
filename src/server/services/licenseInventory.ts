import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * The one source of truth for license counts. "Assigned" is always the number of
 * LicenseAssignment rows (License.assignedSeats is a mirror kept in step here), and
 * capacity follows the organisation:
 *
 *   totalSeats >= max(activeEmployees, assigned)      available = totalSeats - assigned >= 0
 *
 * Capacity only ever grows automatically; a larger existing total is never reduced.
 * Every console (Employee Directory, Entra, onboarding, staff provisioning, scenarios)
 * reads counts through `licenseInventory()`.
 */

/** Employees still in the directory: everyone not terminated (on leave still holds a seat). */
export function activeEmployeeCount(db: Db = prisma) {
  return db.employee.count({ where: { employmentStatus: { not: "TERMINATED" } } });
}

export interface LicenseCount {
  id: string;
  skuName: string;
  totalSeats: number;
  assignedSeats: number;
  available: number;
}

/** Live counts for every SKU, computed from the assignment rows. */
export async function licenseInventory(db: Db = prisma): Promise<LicenseCount[]> {
  const rows = await db.license.findMany({ orderBy: { skuName: "asc" }, include: { _count: { select: { assignments: true } } } });
  return rows.map((l) => ({ id: l.id, skuName: l.skuName, totalSeats: l.totalSeats, assignedSeats: l._count.assignments, available: l.totalSeats - l._count.assignments }));
}

export async function licenseCount(licenseId: string, db: Db = prisma): Promise<LicenseCount> {
  const l = await db.license.findUniqueOrThrow({ where: { id: licenseId }, include: { _count: { select: { assignments: true } } } });
  return { id: l.id, skuName: l.skuName, totalSeats: l.totalSeats, assignedSeats: l._count.assignments, available: l.totalSeats - l._count.assignments };
}

export interface CapacityChange {
  skuName: string;
  fromTotal: number;
  toTotal: number;
  fromAssignedMirror: number;
  assigned: number;
}

/**
 * Enforces the invariant on every SKU: grows totals that fall short and re-syncs the
 * assignedSeats mirror. Idempotent; pass `tx` to run inside a caller's transaction so a
 * new employee and the capacity they need commit together. Returns what changed.
 */
export async function ensureLicenseCapacity(db: Db = prisma): Promise<CapacityChange[]> {
  const active = await activeEmployeeCount(db);
  const rows = await db.license.findMany({ include: { _count: { select: { assignments: true } } } });
  const changes: CapacityChange[] = [];
  for (const l of rows) {
    const assigned = l._count.assignments;
    const total = Math.max(l.totalSeats, active, assigned);
    if (total === l.totalSeats && assigned === l.assignedSeats) continue;
    await db.license.update({ where: { id: l.id }, data: { totalSeats: total, assignedSeats: assigned } });
    changes.push({ skuName: l.skuName, fromTotal: l.totalSeats, toTotal: total, fromAssignedMirror: l.assignedSeats, assigned });
  }
  return changes;
}

/** Re-syncs one SKU's mirror after an assignment row was added or removed. */
export async function syncAssignedSeats(licenseId: string, db: Db = prisma) {
  const assigned = await db.licenseAssignment.count({ where: { licenseId } });
  await db.license.update({ where: { id: licenseId }, data: { assignedSeats: assigned } });
  return assigned;
}

/** One-line audit text for a set of capacity changes. */
export function describeCapacityChanges(changes: CapacityChange[]) {
  return changes
    .map((c) => (c.fromTotal !== c.toTotal ? `${c.skuName}: total ${c.fromTotal} → ${c.toTotal} (${c.assigned} assigned)` : `${c.skuName}: assigned count corrected ${c.fromAssignedMirror} → ${c.assigned}`))
    .join("; ");
}
