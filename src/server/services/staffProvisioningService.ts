import { prisma } from "@/lib/prisma";
import { nextAssetTag } from "@/server/services/idGenerator";
import { logAudit } from "@/lib/audit";
import { syncToEntra } from "@/server/services/employeeService";
import { insertManagedDevice, evaluateDeviceCompliance } from "@/server/services/deviceService";
import { departmentGroupName } from "@/server/services/onboardingService";
import { eligibleComputers, leaseAddress, nextComputerName } from "@/server/services/computerAssignmentService";
import { ensureLicenseCapacity, syncAssignedSeats, describeCapacityChanges } from "@/server/services/licenseInventory";
import type { Asset, Employee, Operator, OperatorRole, Prisma } from "@prisma/client";
import { distinguishedName, emailFor } from "@/lib/org";

type Db = Prisma.TransactionClient | typeof prisma;
type StaffRole = Exclude<OperatorRole, "EMPLOYEE">;

/**
 * A staff login (ADMIN or TECHNICIAN) is a real employee of the organization: one Employee record,
 * linked by id through Operator.staffEmployeeId, with an AD account in the IT OU and the
 * role's groups, an Entra identity synced from AD, a Microsoft 365 license, and a
 * managed, Intune-enrolled computer that also appears in Asset Management.
 *
 * `ensureStaffIdentity()` is idempotent and completes whatever is missing, so it serves
 * new accounts (inside the same transaction that creates the login, so nothing partial
 * survives a failure) and the startup backfill for accounts created before this existed.
 */

export const STAFF_JOB_TITLES: Record<StaffRole, string[]> = {
  TECHNICIAN: ["IT Support Technician", "Help Desk Technician"],
  ADMIN: ["IT Administrator", "Systems Administrator"],
};

export const DEFAULT_STAFF_LICENSE = "Microsoft 365 E3";
const IT_DEPARTMENT = "Information Technology";
const BASE_GROUPS = ["All-Employees", "VPN-Users"];
const ADMIN_GROUPS = ["IT-SystemAdmins", "Domain Admins"];
const TECH_GROUPS = ["IT-Helpdesk-L1", "IT-Helpdesk-L2"];

/** The role's security groups: help desk tier for technicians, admin groups for administrators. */
export function staffGroupsFor(role: StaffRole, jobTitle: string): string[] {
  if (role === "ADMIN") return [...BASE_GROUPS, ...ADMIN_GROUPS];
  return [...BASE_GROUPS, jobTitle === "IT Support Technician" ? "IT-Helpdesk-L2" : "IT-Helpdesk-L1"];
}

/** "Jordan Lee (Technician)" → Jordan / Lee. One word becomes the first name. */
export function splitDisplayName(displayName: string) {
  const words = displayName.replace(/\(.*?\)/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { firstName: "Staff", lastName: "" };
  return { firstName: words[0], lastName: words.slice(1).join(" ") };
}

export interface StaffIdentityInput {
  firstName?: string;
  lastName?: string;
  jobTitle?: string;
  /** Link this existing employee instead of creating one (stable id, never a name match). */
  linkEmployeeId?: string | null;
}

export interface StaffIdentityResult {
  employee: Employee;
  steps: string[];
  createdEmployee: boolean;
  deviceId: string | null;
  capacityChanges: string;
}

async function nextEmployeeNumber(db: Db) {
  const latest = await db.employee.findFirst({ orderBy: { employeeNumber: "desc" } });
  return (latest ? parseInt(latest.employeeNumber.replace("EMP", ""), 10) : 10000) + 1;
}

/** The next free laptop name (shared LT/DT number sequence — see computerAssignmentService). */
export async function nextLaptopHostname(db: Db = prisma) {
  return nextComputerName("LAPTOP", db);
}

async function resolveEmployee(op: Operator, input: StaffIdentityInput, db: Db, steps: string[]): Promise<{ employee: Employee; created: boolean }> {
  if (op.staffEmployeeId) return { employee: await db.employee.findUniqueOrThrow({ where: { id: op.staffEmployeeId } }), created: false };

  const claim = async (e: Employee, how: string) => {
    if (e.employmentStatus === "TERMINATED") throw new Error(`${e.displayName} has been offboarded (terminated) and can't hold a staff login.`);
    const other = await db.operator.findFirst({ where: { staffEmployeeId: e.id, deletedAt: null, id: { not: op.id } } });
    if (other) throw new Error(`${e.displayName} is already linked to the staff login "${other.username}".`);
    steps.push(`${how} ${e.displayName} (${e.employeeNumber}, ${e.username})`);
    return { employee: e, created: false };
  };

  if (input.linkEmployeeId) {
    const e = await db.employee.findUnique({ where: { id: input.linkEmployeeId } });
    if (!e) throw new Error("The employee to link no longer exists.");
    return claim(e, "Linked existing employee");
  }
  // Accounts created before the link existed share the AD username (the seeded administrator, for instance).
  const sameUsername = await db.employee.findUnique({ where: { username: op.username } });
  if (sameUsername) {
    const other = await db.operator.findFirst({ where: { staffEmployeeId: sameUsername.id, deletedAt: null, id: { not: op.id } } });
    if (other) throw new Error(`The AD username "${op.username}" belongs to ${sameUsername.displayName}, who is already linked to "${other.username}". Choose another username.`);
    return claim(sameUsername, "Linked existing employee");
  }

  const names = input.firstName?.trim() ? { firstName: input.firstName.trim(), lastName: (input.lastName ?? "").trim() } : splitDisplayName(op.displayName);
  const jobTitle = input.jobTitle ?? STAFF_JOB_TITLES[op.role as StaffRole]?.[0] ?? "IT Support Technician";
  const displayName = [names.firstName, names.lastName].filter(Boolean).join(" ");
  const department = await db.department.findFirst({ where: { name: IT_DEPARTMENT } });
  const ou = await db.organizationalUnit.findFirst({ where: { name: IT_DEPARTMENT, parentId: null } });
  const director = department ? await db.employee.findFirst({ where: { departmentId: department.id, jobTitle: "IT Director", employmentStatus: "ACTIVE" }, orderBy: { employeeNumber: "asc" } }) : null;
  const seq = await nextEmployeeNumber(db);
  const now = new Date();
  const email = emailFor(op.username);
  if (await db.employee.findUnique({ where: { email } })) throw new Error(`The address ${email} is already in use.`);
  const employee = await db.employee.create({
    data: {
      employeeNumber: `EMP${seq}`,
      firstName: names.firstName,
      lastName: names.lastName,
      displayName,
      jobTitle,
      email,
      username: op.username,
      officeLocation: "IT Data Center Annex",
      phoneExtension: String(1000 + seq).slice(-4),
      departmentId: department?.id ?? null,
      organizationalUnitId: ou?.id ?? null,
      managerId: director?.id ?? null,
      adDistinguishedName: distinguishedName(displayName, "InformationTechnology"),
      adEnabled: true,
      adPasswordLastSet: now,
    },
  });
  steps.push(`Created AD account ${employee.username} (UPN ${email}) in OU=${ou?.name ?? "Users"}, ${jobTitle}`);
  return { employee, created: true };
}

/** Completes the employee side of a staff login. Run inside a transaction. */
export async function ensureStaffIdentity(operatorId: string, input: StaffIdentityInput, db: Db): Promise<StaffIdentityResult> {
  const op = await db.operator.findUniqueOrThrow({ where: { id: operatorId } });
  if (op.isSystem || op.deletedAt || (op.role !== "ADMIN" && op.role !== "TECHNICIAN")) throw new Error("Only active administrator and technician logins have a staff identity.");
  const role = op.role as StaffRole;
  const steps: string[] = [];
  const { employee: found, created } = await resolveEmployee(op, input, db, steps);
  let employee = found;
  if (op.staffEmployeeId !== employee.id) await db.operator.update({ where: { id: op.id }, data: { staffEmployeeId: employee.id } });

  // Groups for the role (the department group too, if the IT department has one).
  const groupNames = [...staffGroupsFor(role, employee.jobTitle), departmentGroupName(IT_DEPARTMENT)];
  const groups = await db.securityGroup.findMany({ where: { name: { in: groupNames } } });
  const have = new Set((await db.groupMembership.findMany({ where: { employeeId: employee.id }, select: { groupId: true } })).map((m) => m.groupId));
  const added = groups.filter((g) => !have.has(g.id));
  for (const g of added) await db.groupMembership.create({ data: { employeeId: employee.id, groupId: g.id } });
  if (added.length) steps.push(`Added to ${added.map((g) => g.name).join(", ")}`);

  // Entra: synced from AD (AD stays the source of authority for enabled state).
  if (!employee.entraSynced || !employee.entraLastSync) {
    employee = await syncToEntra(employee.id, db);
    steps.push(`Synced to Entra ID (${employee.entraObjectId})`);
  }

  // Microsoft 365: capacity first (the new person counts), then the default SKU.
  const capacity = await ensureLicenseCapacity(db);
  const hasM365 = await db.licenseAssignment.findFirst({ where: { employeeId: employee.id, license: { skuName: { startsWith: "Microsoft 365" } } } });
  if (!hasM365) {
    const license = await db.license.findUnique({ where: { skuName: DEFAULT_STAFF_LICENSE } });
    if (!license) throw new Error(`The ${DEFAULT_STAFF_LICENSE} license SKU doesn't exist, so the account can't be licensed.`);
    await db.licenseAssignment.create({ data: { employeeId: employee.id, licenseId: license.id } });
    await syncAssignedSeats(license.id, db);
    steps.push(`Assigned ${license.skuName}`);
  }

  // A managed computer: a spare laptop from storage, or a newly provisioned one.
  let deviceId: string | null = null;
  const existingDevice = await db.device.findFirst({ where: { assignedEmployeeId: employee.id, retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } } });
  if (!existingDevice) {
    const spare = (await eligibleComputers("LAPTOP", db)).find((a) => !a.deviceId);
    let asset: Asset | null = spare ?? null;
    let assetSource = "from storage";
    if (!asset) {
      const now = new Date();
      const tag = await nextAssetTag(db);
      asset = await db.asset.create({
        data: { assetTag: tag, serialNumber: `PRV${tag.replace(/\D/g, "")}${op.id.slice(-4).toUpperCase()}`, manufacturer: "Dell", model: "Latitude 7440", category: "LAPTOP", purchaseDate: now, warrantyExpiration: new Date(now.getTime() + 3 * 365 * 86_400_000), location: "IT Data Center Annex - Hardware Cage", status: "IN_STORAGE", notes: "Provisioned for a new staff account: no spare laptop was in storage." },
      });
      await db.assetMaintenanceEvent.create({ data: { assetId: asset.id, eventType: "Received", notes: "Purchased and received for staff provisioning.", performedBy: "System" } });
      assetSource = "newly provisioned";
    }
    const ou = await db.organizationalUnit.findFirst({ where: { name: IT_DEPARTMENT, parentId: null } });
    const hostname = await nextLaptopHostname(db);
    const device = await insertManagedDevice({ hostname, deviceType: "WINDOWS_LAPTOP", organizationalUnitId: ou?.id ?? null, assignedEmployeeId: employee.id, ipAddress: await leaseAddress(db) }, db);
    await db.device.update({ where: { id: device.id }, data: { intuneEnrolled: true, domainJoined: true, encryptionEnabled: true, entraDeviceEnabled: true, storageGB: 512, ramGB: 16 } });
    await db.asset.update({ where: { id: asset.id }, data: { assignedEmployeeId: employee.id, status: "IN_USE", deviceId: device.id } });
    await db.assetMaintenanceEvent.create({ data: { assetId: asset.id, eventType: "Check-out", notes: `Checked out to ${employee.displayName} (${employee.employeeNumber}) as ${hostname}.`, performedBy: "System" } });
    deviceId = device.id;
    steps.push(`Assigned ${asset.assetTag} (${asset.manufacturer} ${asset.model}, ${assetSource}) as ${hostname}, enrolled in Intune and joined to the domain`);
  }
  return { employee, steps, createdEmployee: created, deviceId, capacityChanges: describeCapacityChanges(capacity) };
}

/** After the transaction: evaluates the new computer against the real Intune policies. */
export async function evaluateProvisionedDevice(deviceId: string | null) {
  if (!deviceId) return;
  const { compliant } = await evaluateDeviceCompliance(deviceId);
  await prisma.device.update({ where: { id: deviceId }, data: { complianceStatus: compliant ? "COMPLIANT" : "NONCOMPLIANT", lastCheckIn: new Date() } });
}

/** Group changes when a staff login's role changes. Run inside the role-change transaction. */
export async function applyRoleGroups(operatorId: string, role: StaffRole, db: Db) {
  const op = await db.operator.findUniqueOrThrow({ where: { id: operatorId } });
  if (!op.staffEmployeeId) return [];
  const employee = await db.employee.findUniqueOrThrow({ where: { id: op.staffEmployeeId } });
  const want = new Set(staffGroupsFor(role, employee.jobTitle));
  const revoke = role === "ADMIN" ? [] : ADMIN_GROUPS;
  const changes: string[] = [];
  for (const g of await db.securityGroup.findMany({ where: { name: { in: [...want, ...revoke, ...TECH_GROUPS] } } })) {
    const member = await db.groupMembership.findFirst({ where: { employeeId: employee.id, groupId: g.id } });
    if (want.has(g.name) && !member) {
      await db.groupMembership.create({ data: { employeeId: employee.id, groupId: g.id } });
      changes.push(`+${g.name}`);
    } else if (revoke.includes(g.name) && member) {
      await db.groupMembership.delete({ where: { id: member.id } });
      changes.push(`-${g.name}`);
    }
  }
  return changes;
}

/**
 * Startup backfill: every existing staff login gets its employee identity, completing
 * whatever is missing. Additive only (links or creates; never removes anything) and
 * idempotent. Each account is its own transaction, so one failure doesn't block others.
 */
export async function ensureStaffIdentities(actor?: Operator) {
  const system = actor ?? (await prisma.operator.findFirst({ where: { username: "system.monitor" } })) ?? (await prisma.operator.findFirst({ where: { isSystem: true } }));
  const operators = await prisma.operator.findMany({ where: { isSystem: false, deletedAt: null, role: { in: ["ADMIN", "TECHNICIAN"] } }, orderBy: { createdAt: "asc" } });
  const report: { username: string; steps: string[]; error?: string }[] = [];
  for (const op of operators) {
    try {
      const result = await prisma.$transaction((tx) => ensureStaffIdentity(op.id, {}, tx), { timeout: 30_000 });
      await evaluateProvisionedDevice(result.deviceId);
      if (!result.steps.length) continue;
      report.push({ username: op.username, steps: result.steps });
      if (system) {
        await logAudit({ actor: system, action: "PROVISION_STAFF_IDENTITY", targetType: "Operator", targetId: op.id, relatedId: result.employee.id, details: `${op.username}: ${result.steps.join("; ")}` });
        if (result.capacityChanges) await logAudit({ actor: system, action: "LICENSE_CAPACITY_ADJUST", targetType: "License", targetId: "*", details: result.capacityChanges });
      }
    } catch (err) {
      report.push({ username: op.username, steps: [], error: err instanceof Error ? err.message : String(err) });
    }
  }
  return report;
}
