import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

async function recordMaintenance(db: Db, assetId: string, eventType: string, notes: string, performedBy: string) {
  return db.assetMaintenanceEvent.create({
    data: { assetId, eventType, notes, performedBy },
  });
}

/** Assigns an IN_STORAGE (or otherwise unassigned) asset to an employee. */
export async function checkOutAsset(assetId: string, employeeId: string, actor: Operator, notes?: string) {
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: assetId } });
  if (asset.status === "RETIRED") {
    throw new Error("Cannot check out a retired asset.");
  }
  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

  // The asset's assignment and its maintenance log must never disagree, even if the
  // process crashes mid-write -- both happen inside one transaction.
  const updated = await prisma.$transaction(async (tx) => {
    const asset = await tx.asset.update({
      where: { id: assetId },
      data: { assignedEmployeeId: employeeId, status: "IN_USE" },
    });
    await recordMaintenance(tx, assetId, "Check-out", notes ?? `Checked out to ${employee.displayName} (${employee.employeeNumber}).`, actor.displayName);
    return asset;
  });

  await logAudit({ actor, action: "ASSET_CHECK_OUT", targetType: "Asset", targetId: assetId, details: `${updated.assetTag} checked out to ${employee.displayName}` });
  return updated;
}

/** Unassigns an asset and returns it to the storage pool. */
export async function checkInAsset(assetId: string, actor: Operator, notes?: string) {
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: assetId }, include: { assignedEmployee: true } });

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.asset.update({ where: { id: assetId }, data: { assignedEmployeeId: null, status: "IN_STORAGE" } });
    await recordMaintenance(tx, assetId, "Check-in", notes ?? `Checked in${asset.assignedEmployee ? ` from ${asset.assignedEmployee.displayName}` : ""}; returned to storage.`, actor.displayName);
    return result;
  });

  await logAudit({ actor, action: "ASSET_CHECK_IN", targetType: "Asset", targetId: assetId, details: `${updated.assetTag} checked in to storage` });
  return updated;
}

/** Reassigns an asset directly from one employee to another in one step. */
export async function transferAsset(assetId: string, newEmployeeId: string, actor: Operator, notes?: string) {
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: assetId }, include: { assignedEmployee: true } });
  if (asset.status === "RETIRED") {
    throw new Error("Cannot transfer a retired asset.");
  }
  const newEmployee = await prisma.employee.findUniqueOrThrow({ where: { id: newEmployeeId } });

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.asset.update({ where: { id: assetId }, data: { assignedEmployeeId: newEmployeeId, status: "IN_USE" } });
    await recordMaintenance(tx, assetId, "Transfer", notes ?? `Transferred${asset.assignedEmployee ? ` from ${asset.assignedEmployee.displayName}` : ""} to ${newEmployee.displayName}.`, actor.displayName);
    return result;
  });

  await logAudit({ actor, action: "ASSET_TRANSFER", relatedId: asset.assignedEmployeeId ?? undefined, targetType: "Asset", targetId: assetId, details: `${updated.assetTag} transferred to ${newEmployee.displayName}` });
  return updated;
}

/** Retires an asset permanently (end of life) — unassigns it and marks it RETIRED. */
export async function retireAsset(assetId: string, actor: Operator, notes?: string) {
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.asset.update({ where: { id: assetId }, data: { assignedEmployeeId: null, status: "RETIRED" } });
    await recordMaintenance(tx, assetId, "Retirement", notes ?? "Asset retired and removed from active inventory.", actor.displayName);
    return result;
  });
  await logAudit({ actor, action: "ASSET_RETIRE", targetType: "Asset", targetId: assetId, details: `${updated.assetTag} retired` });
  return updated;
}

/** Marks an asset as under repair (e.g. hardware failure) — keeps the assignment on file. */
export async function markAssetInRepair(assetId: string, actor: Operator, notes: string) {
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.asset.update({ where: { id: assetId }, data: { status: "IN_REPAIR", notes } });
    await recordMaintenance(tx, assetId, "Repair", notes, actor.displayName);
    return result;
  });
  await logAudit({ actor, action: "ASSET_REPAIR", targetType: "Asset", targetId: assetId, details: `${updated.assetTag}: ${notes}` });
  return updated;
}

/** Returns a repaired asset to active service (does not auto-assign to anyone). */
export async function markAssetRepaired(assetId: string, actor: Operator, notes?: string) {
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.asset.update({ where: { id: assetId }, data: { status: "IN_STORAGE" } });
    await recordMaintenance(tx, assetId, "Repair", notes ?? "Repair completed; returned to storage pending reassignment.", actor.displayName);
    return result;
  });
  await logAudit({ actor, action: "ASSET_REPAIR_COMPLETE", targetType: "Asset", targetId: assetId, details: updated.assetTag });
  return updated;
}
