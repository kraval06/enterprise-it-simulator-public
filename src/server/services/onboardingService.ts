import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { createEmployee } from "@/server/services/employeeService";
import { addGroupMember } from "@/server/services/groupService";
import { assignLicense } from "@/server/services/licenseService";
import { licenseInventory } from "@/server/services/licenseInventory";
import { evaluateDeviceCompliance } from "@/server/services/deviceService";
import { assignReservedComputer, COMPUTER_KINDS, eligibleComputers, getReservation, hostnameProblem, kindForCategory, releaseReservation, reserveSpecificComputer } from "@/server/services/computerAssignmentService";
import type { Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Scenario E — new-hire onboarding as one guided flow. Each step calls the same service
 * the individual consoles use (ADUC create → department group → Entra sync → license →
 * laptop check-out → Intune enrollment), so the result is indistinguishable from doing
 * it by hand. Steps run in order and stop at the first failure: earlier steps stay done,
 * exactly as they would in real life, and `onboardingStatus` reports what's left.
 */

/** "Customer Service" → "Dept-CustomerService"; "Legal and Compliance" → "Dept-LegalCompliance". */
export function departmentGroupName(departmentName: string) {
  return `Dept-${departmentName.replace(/\band\b/g, "").replace(/[^A-Za-z]/g, "")}`;
}

export interface OnboardingStep {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

/** Where a (possibly partially) onboarded employee stands against a request. */
export async function onboardingStatus(employeeId: string, req: { departmentId: string; licenseId: string }, db: Db = prisma): Promise<OnboardingStep[]> {
  const e = await db.employee.findUniqueOrThrow({
    where: { id: employeeId },
    include: { groupMemberships: { include: { group: true } }, licenseAssignments: true, assets: true, devices: true },
  });
  const dept = await db.department.findUniqueOrThrow({ where: { id: req.departmentId } });
  const ou = await db.organizationalUnit.findFirst({ where: { name: dept.name } });
  const license = await db.license.findUniqueOrThrow({ where: { id: req.licenseId } });
  const groupName = departmentGroupName(dept.name);
  const laptop = e.assets.find((a) => a.category === "LAPTOP" && a.status === "IN_USE");
  const device = e.devices.find((d) => !d.retired && d.deviceType === "WINDOWS_LAPTOP");
  return [
    { key: "ad", label: "AD account created and enabled", ok: e.adEnabled, detail: e.adEnabled ? `${e.username} exists in Active Directory` : `${e.username} is disabled` },
    { key: "dept", label: `Department and OU: ${dept.name}`, ok: e.departmentId === dept.id && !!ou && e.organizationalUnitId === ou.id, detail: e.departmentId !== dept.id ? "Department isn't set to the requested one" : !ou || e.organizationalUnitId !== ou.id ? `Account isn't in OU=${dept.name}` : `In OU=${dept.name}` },
    { key: "group", label: `Member of ${groupName}`, ok: e.groupMemberships.some((m) => m.group.name === groupName), detail: e.groupMemberships.some((m) => m.group.name === groupName) ? "Department group membership in place" : `Not a member of ${groupName}` },
    { key: "entra", label: "Synced to Entra ID", ok: e.entraEnabled && e.entraLastSync !== null, detail: e.entraEnabled ? "Cloud account enabled" : "Entra account not enabled/synced" },
    { key: "license", label: license.skuName, ok: e.licenseAssignments.some((l) => l.licenseId === license.id), detail: e.licenseAssignments.some((l) => l.licenseId === license.id) ? "License assigned" : `${license.skuName} not assigned` },
    { key: "laptop", label: "Laptop checked out", ok: !!laptop, detail: laptop ? `${laptop.assetTag} (${laptop.manufacturer} ${laptop.model})` : "No laptop asset is assigned and In Use" },
    { key: "device", label: "Laptop enrolled in Intune and domain-joined", ok: !!device && device.intuneEnrolled && device.domainJoined, detail: !device ? "No managed Windows laptop is assigned to the employee" : !device.intuneEnrolled ? `${device.hostname} isn't enrolled in Intune` : !device.domainJoined ? `${device.hostname} isn't joined to the domain` : `${device.hostname} enrolled` },
  ];
}

/** Finds the new hire a request refers to: same name, account created after the request. */
export async function findNewHire(firstName: string, lastName: string, since: Date, db: Db = prisma) {
  return db.employee.findFirst({ where: { firstName, lastName, createdAt: { gte: since } }, orderBy: { createdAt: "desc" } });
}

export interface OnboardingInput {
  firstName: string;
  lastName: string;
  jobTitle: string;
  departmentId: string;
  managerId?: string | null;
  officeLocation: string;
  phoneExtension: string;
  licenseId: string;
  /** The laptop or desktop asset. */
  computerAssetId?: string;
  /** Older name for computerAssetId (laptops only, before desktops were supported). */
  laptopAssetId?: string;
  /** The wizard's reservation for that asset; without one, the asset is reserved here. */
  reservationToken?: string | null;
  hostname: string;
}

/**
 * Runs the steps in order and stops at the first failure (earlier steps stay done, as in
 * real life). The computer is reserved before anything else, so it can't be taken while
 * the account is being built; it is assigned in one transaction at the end, and the
 * reservation is released if onboarding stops before that — the computer goes back to
 * the available pool exactly as it was.
 */
export async function onboardEmployee(input: OnboardingInput, actor: Operator) {
  const steps: { label: string; ok: boolean; detail: string }[] = [];
  const dept = await prisma.department.findUniqueOrThrow({ where: { id: input.departmentId } });
  const ou = await prisma.organizationalUnit.findFirst({ where: { name: dept.name } });
  const group = await prisma.securityGroup.findUnique({ where: { name: departmentGroupName(dept.name) } });
  const license = await prisma.license.findUniqueOrThrow({ where: { id: input.licenseId } });
  // Seats can't run out: creating the hire grows every SKU to the new headcount (licenseInventory.ts).

  const computerAssetId = input.computerAssetId ?? input.laptopAssetId;
  if (!computerAssetId) throw new Error("Choose a laptop or desktop for the new hire.");
  // Hold the computer first (validates eligibility and that nobody else holds it).
  let token = input.reservationToken ?? null;
  let reservation = token ? await getReservation(token) : null;
  if (token && (!reservation || reservation.assetId !== computerAssetId)) {
    reservation = null;
    token = null;
  }
  if (!reservation) {
    reservation = await reserveSpecificComputer(computerAssetId, actor);
    token = reservation.token;
  }
  const host = (reservation.hostnameFixed ? reservation.hostname : input.hostname).trim().toUpperCase();
  const nameIssue = reservation.hostnameFixed ? null : await hostnameProblem(host, prisma, { exceptToken: token });
  if (nameIssue) {
    if (!input.reservationToken) await releaseReservation(token!, actor, "onboarding not started: computer name rejected");
    throw new Error(nameIssue);
  }
  const kindLabel = COMPUTER_KINDS[reservation.kind].label;

  const run = async (label: string, fn: () => Promise<string>) => {
    try {
      steps.push({ label, ok: true, detail: await fn() });
      return true;
    } catch (err) {
      steps.push({ label, ok: false, detail: err instanceof Error ? err.message : "failed" });
      return false;
    }
  };

  let employeeId = "";
  let assignedDeviceId: string | null = null;
  const ok =
    (await run("Create AD account", async () => {
      const e = await createEmployee({ firstName: input.firstName.trim(), lastName: input.lastName.trim(), jobTitle: input.jobTitle.trim(), departmentId: dept.id, managerId: input.managerId ?? null, organizationalUnitId: ou?.id ?? null, officeLocation: input.officeLocation, phoneExtension: input.phoneExtension }, actor);
      employeeId = e!.id;
      return `${e!.username} created in OU=${ou?.name ?? "Users"} and synced to Entra ID`;
    })) &&
    (await run("Add to department group", async () => {
      if (!group) return `${dept.name} has no department security group — nothing to add`;
      await addGroupMember(group.id, employeeId, actor);
      return `Added to ${group.name}`;
    })) &&
    (await run("Assign license", async () => {
      await assignLicense(employeeId, license.id, actor);
      return `${license.skuName} assigned`;
    })) &&
    (await run(`Check out ${kindLabel}`, async () => {
      // Same rule as Admin Control Panel > Enroll Device: enrollment needs an administrator.
      const enroll = actor.role === "ADMIN";
      const r = await assignReservedComputer({ token: token!, employeeId, hostname: host, organizationalUnitId: ou?.id ?? null, enroll }, actor);
      assignedDeviceId = r.deviceId;
      return `${r.assetTag} (${r.model}, serial ${r.serialNumber}) checked out${enroll ? "" : " — not enrolled yet"}`;
    })) &&
    (await run(`Enroll ${kindLabel} in Intune`, async () => {
      if (!assignedDeviceId) throw new Error("Enrolling a device requires the administrator role — ask an admin to finish this step in Admin Control Panel > Enroll Device.");
      const { compliant } = await evaluateDeviceCompliance(assignedDeviceId);
      await prisma.device.update({ where: { id: assignedDeviceId }, data: { complianceStatus: compliant ? "COMPLIANT" : "NONCOMPLIANT", lastCheckIn: new Date() } });
      return `${host} ${reservation!.hostnameFixed ? "reassigned" : "created"} in Active Directory (OU=${ou?.name ?? "Computers"}), enrolled in Intune (${compliant ? "compliant" : "noncompliant"}), primary user set; available in Remote Desktop`;
    }));

  // Onboarding stopped before the computer was assigned: give it back.
  if (!steps.some((s) => s.label.startsWith("Check out") && s.ok)) await releaseReservation(token!, actor, "onboarding stopped before the computer was assigned");

  await logAudit({ actor, action: "ONBOARD_EMPLOYEE", targetType: "Employee", targetId: employeeId || "—", details: `Onboarding ${input.firstName} ${input.lastName}: ${ok ? "all steps completed" : `stopped at "${steps[steps.length - 1].label}"`}` });
  return { ok, employeeId: employeeId || null, deviceId: assignedDeviceId, steps };
}

/** Choices for the wizard: departments (with their OU/group), seats, eligible computers. */
export async function onboardingOptions() {
  const [departments, licenses, laptops, desktops] = await Promise.all([
    prisma.department.findMany({ orderBy: { name: "asc" } }),
    licenseInventory(),
    eligibleComputers("LAPTOP"),
    eligibleComputers("DESKTOP"),
  ]);
  const groups = new Set((await prisma.securityGroup.findMany({ select: { name: true } })).map((g) => g.name));
  const staff = await prisma.employee.findMany({ where: { employmentStatus: "ACTIVE", adEnabled: true, deletedAt: null }, select: { id: true, displayName: true, jobTitle: true, departmentId: true }, orderBy: { displayName: "asc" } });
  const shape = (a: (typeof laptops)[number]) => ({ id: a.id, assetTag: a.assetTag, model: `${a.manufacturer} ${a.model}`, serialNumber: a.serialNumber, kind: kindForCategory(a.category)!, hostname: a.device?.hostname ?? null, conditionRating: a.conditionRating });
  return {
    departments: departments.map((d) => ({
      id: d.id,
      name: d.name,
      group: groups.has(departmentGroupName(d.name)) ? departmentGroupName(d.name) : null,
      managers: staff.filter((e) => e.departmentId === d.id).map((e) => ({ id: e.id, displayName: e.displayName, jobTitle: e.jobTitle })),
    })),
    licenses: licenses.map((l) => ({ id: l.id, skuName: l.skuName, available: l.available })),
    computers: [...laptops.map(shape), ...desktops.map(shape)],
    /** Kept for older clients. */
    laptops: laptops.map(shape),
  };
}
