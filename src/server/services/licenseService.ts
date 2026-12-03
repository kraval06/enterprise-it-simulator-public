import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { ensureLicenseCapacity, licenseCount, licenseInventory, syncAssignedSeats, describeCapacityChanges } from "@/server/services/licenseInventory";
import type { Operator } from "@prisma/client";

/**
 * Microsoft 365 / product license assignment. Counts come from licenseInventory.ts (the
 * assignment rows are the truth); each assignment or removal and its count change happen
 * in one transaction, and capacity is kept at least the size of the organisation.
 */

export async function listLicenses() {
  return licenseInventory();
}

export async function assignLicense(employeeId: string, licenseId: string, actor: Operator) {
  const result = await prisma.$transaction(async (tx) => {
    const [employee, license] = await Promise.all([
      tx.employee.findUniqueOrThrow({ where: { id: employeeId } }),
      tx.license.findUniqueOrThrow({ where: { id: licenseId } }),
    ]);
    const existing = await tx.licenseAssignment.findUnique({ where: { employeeId_licenseId: { employeeId, licenseId } } });
    if (existing) throw new Error(`${employee.displayName} already has ${license.skuName}.`);
    const capacity = await ensureLicenseCapacity(tx);
    const before = await licenseCount(licenseId, tx);
    // Capacity covers the whole organisation, so this only trips if more seats are
    // assigned than there are people, which the rule above makes impossible for a new one.
    if (before.available <= 0) throw new Error(`No ${license.skuName} seats available (${before.assignedSeats}/${before.totalSeats} assigned).`);
    await tx.licenseAssignment.create({ data: { employeeId, licenseId } });
    await syncAssignedSeats(licenseId, tx);
    return { employee, license, capacity };
  });
  await logAudit({ actor, action: "LICENSE_ASSIGN", targetType: "Employee", targetId: employeeId, details: `Assigned ${result.license.skuName} to ${result.employee.displayName}` });
  if (result.capacity.length) await logAudit({ actor, action: "LICENSE_CAPACITY_ADJUST", targetType: "License", targetId: "*", details: describeCapacityChanges(result.capacity) });
}

export async function removeLicense(employeeId: string, licenseId: string, actor: Operator) {
  const result = await prisma.$transaction(async (tx) => {
    const assignment = await tx.licenseAssignment.findUnique({
      where: { employeeId_licenseId: { employeeId, licenseId } },
      include: { employee: true, license: true },
    });
    if (!assignment) throw new Error("That license isn't assigned to this employee.");
    await tx.licenseAssignment.delete({ where: { id: assignment.id } });
    await syncAssignedSeats(licenseId, tx);
    return assignment;
  });
  await logAudit({ actor, action: "LICENSE_REMOVE", targetType: "Employee", targetId: employeeId, details: `Removed ${result.license.skuName} from ${result.employee.displayName}` });
}
