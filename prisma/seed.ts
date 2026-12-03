/**
 * Enterprise IT Simulator — database seed script.
 *
 * Populates a coherent fictional organization — by default Northstar Technologies
 * (domain corp.northstar.test), or whatever identity OrganizationSettings holds after `npm run org:migrate`. Every record is connected — employees belong to real
 * departments and OUs, report to real managers, and own real assigned hardware;
 * a handful of devices/accounts are deliberately left in a "broken" state so the
 * paired active tickets have something genuine to diagnose and fix.
 *
 * Run with: npm run db:seed   (wipes and reseeds everything)
 */
import { ensureStaffIdentities } from "../src/server/services/staffProvisioningService";
import { ensureLicenseCapacity } from "../src/server/services/licenseInventory";
import { PrismaClient, type Employee } from "@prisma/client";
import { faker } from "@faker-js/faker";
import bcrypt from "bcryptjs";
import { evaluateDeviceCompliance } from "@/server/services/deviceService";
import {
  primaryAdmin,
  requireAdminPasswordFromEnv,
  ensureAdministratorEmployee,
} from "@/server/services/administratorAccount";
import { ensureReferenceData } from "@/server/scenarios/referenceData";
import { ensureOrganization } from "@/server/services/organizationService";
import { ensureKnowledgeBase } from "@/server/services/knowledgeSyncService";
import { ensureInfrastructure } from "../src/server/services/infrastructureService";
import { BASELINE_INSTALLED_KBS, UPDATE_CATALOG } from "@/lib/windowsUpdates";
import { scenarioForCheck } from "@/server/scenarios/definitions";
import { scenarioDataFromCheck } from "@/server/services/ticketIntegrityService";
import { effectiveShareAccess } from "@/server/services/fileShareService";
import { dcComponents, emailFor, headquarters, org, srv, setOrgCache } from "@/lib/org";

// The administrator password comes from the gitignored local .env (MRTA_ADMIN_PASSWORD),
// never from source. When the seed is launched by the Next server (Admin Control Panel
// > Reset organization) the variable is already inherited; when run via `npm run
// db:seed` we load .env ourselves. Existing environment values are never overridden.
try {
  process.loadEnvFile(".env");
} catch {
  // no .env file — rely on the inherited environment
}

const prisma = new PrismaClient();
faker.seed(4200); // deterministic seed data across reseeds

// ───────────────────────────── Lookup data ─────────────────────────────

const DEPARTMENTS = [
  "Headquarters",
  "Information Technology",
  "Human Resources",
  "Finance",
  "Operations",
  "Transportation",
  "Customer Service",
  "Network Services",
  "Field Support",
  "Legal and Compliance",
  "Procurement",
];

const OU_DEFS: { name: string; parent?: string }[] = [
  { name: "Headquarters" },
  { name: "Information Technology" },
  { name: "Human Resources" },
  { name: "Finance" },
  { name: "Operations" },
  { name: "Transportation" },
  { name: "Customer Service" },
  { name: "Network Services" },
  { name: "Field Support" },
  { name: "Legal and Compliance" },
  { name: "Procurement" },
  { name: "Disabled Accounts" },
  { name: "Computers" },
  { name: "Servers" },
  { name: "Security Groups" },
  { name: "Service Desk", parent: "Information Technology" },
  { name: "Network Security", parent: "Information Technology" },
];

const JOB_TITLES: Record<string, string[]> = {
  Headquarters: ["Chief Executive Officer", "Chief Information Officer", "Chief Operating Officer", "Executive Assistant", "VP of Administration"],
  "Information Technology": [
    "IT Director",
    "Systems Administrator",
    "Help Desk Technician I",
    "Help Desk Technician II",
    "Network Engineer",
    "Security Analyst",
    "Cloud Administrator",
    "Database Administrator",
    "IT Support Specialist",
    "Desktop Support Engineer",
  ],
  "Human Resources": ["HR Director", "HR Business Partner", "Recruiter", "Benefits Coordinator", "HR Generalist"],
  Finance: ["Finance Director", "Senior Accountant", "Accounts Payable Clerk", "Payroll Specialist", "Financial Analyst", "Budget Analyst"],
  Operations: ["Operations Director", "Operations Manager", "Logistics Scheduler", "Operations Analyst", "Maintenance Supervisor", "Facilities Coordinator"],
  Transportation: ["Transportation Director", "Fleet Operations Manager", "Delivery Driver", "Equipment Operator", "Dispatcher", "Route Supervisor"],
  "Customer Service": ["Customer Service Director", "Customer Service Supervisor", "Customer Service Representative", "Billing Clerk"],
  "Network Services": ["Network Services Manager", "Network Engineer II", "Telecom Technician", "VoIP Administrator"],
  "Field Support": ["Field Support Manager", "Field Service Technician", "Mobile Device Technician", "Signal Maintenance Technician"],
  "Legal and Compliance": ["General Counsel", "Compliance Officer", "Paralegal", "Risk Analyst"],
  Procurement: ["Procurement Director", "Buyer", "Contract Specialist", "Vendor Relations Coordinator"],
};

const DEPT_HEADCOUNT: Record<string, number> = {
  Headquarters: 5,
  "Information Technology": 20,
  "Human Resources": 10,
  Finance: 12,
  Operations: 28,
  Transportation: 36,
  "Customer Service": 16,
  "Network Services": 8,
  "Field Support": 12,
  "Legal and Compliance": 4,
  Procurement: 5,
};

// A function: the headquarters name follows the stored organization, loaded in main().
const officeLocations = () => [
  headquarters(),
  "North Yard Operations Facility",
  "South Maintenance Depot",
  "Riverside Branch Office",
  "Customer Service Center - Union Plaza",
  "IT Data Center Annex",
];

const SECURITY_GROUPS: { name: string; type: "SECURITY" | "DISTRIBUTION"; description: string }[] = [
  { name: "Domain Admins", type: "SECURITY", description: "Full administrative control over the domain" },
  { name: "Enterprise Admins", type: "SECURITY", description: "Forest-wide administrative rights" },
  { name: "IT-Helpdesk-L1", type: "SECURITY", description: "Tier 1 help desk technicians" },
  { name: "IT-Helpdesk-L2", type: "SECURITY", description: "Tier 2 escalation technicians" },
  { name: "IT-SystemAdmins", type: "SECURITY", description: "Server and systems administration staff" },
  { name: "IT-NetworkEngineers", type: "SECURITY", description: "Network engineering team" },
  { name: "IT-SecurityAnalysts", type: "SECURITY", description: "Security operations team" },
  { name: "All-Employees", type: "DISTRIBUTION", description: "Organization-wide distribution list" },
  { name: "Dept-HeadquartersExecutive", type: "SECURITY", description: "Headquarters executive staff" },
  { name: "Dept-HumanResources", type: "SECURITY", description: "Human Resources staff" },
  { name: "Dept-Finance", type: "SECURITY", description: "Finance department staff" },
  { name: "Dept-Operations", type: "SECURITY", description: "Operations department staff" },
  { name: "Dept-Transportation", type: "SECURITY", description: "Transportation department staff" },
  { name: "Dept-CustomerService", type: "SECURITY", description: "Customer Service department staff" },
  { name: "Dept-NetworkServices", type: "SECURITY", description: "Network Services department staff" },
  { name: "Dept-FieldSupport", type: "SECURITY", description: "Field Support department staff" },
  { name: "Dept-LegalCompliance", type: "SECURITY", description: "Legal and Compliance staff" },
  { name: "Dept-Procurement", type: "SECURITY", description: "Procurement staff" },
  { name: "VPN-Users", type: "SECURITY", description: "Users authorized for remote VPN access" },
  { name: "VPN-FieldTechs", type: "SECURITY", description: "Field technicians with VPN + mobile access" },
  { name: "Finance-ReadOnly", type: "SECURITY", description: "Read-only access to financial systems" },
  { name: "Printer-Access-HQ", type: "SECURITY", description: "Access to Headquarters print queues" },
  { name: "Software-AdobeCC", type: "SECURITY", description: "Licensed Adobe Creative Cloud users" },
  { name: "Software-VisioProject", type: "SECURITY", description: "Licensed Visio/Project users" },
  { name: "MFA-Exempt-ServiceAccounts", type: "SECURITY", description: "Service accounts exempt from interactive MFA" },
];

// ───────────────────────────── Helpers ─────────────────────────────

function usernameFor(first: string, last: string, taken: Set<string>) {
  const base = `${first[0]}${last}`.toLowerCase().replace(/[^a-z0-9]/g, "");
  let candidate = base;
  let i = 1;
  while (taken.has(candidate)) {
    candidate = `${base}${i}`;
    i += 1;
  }
  taken.add(candidate);
  return candidate;
}

function pick<T>(arr: T[]): T {
  // Use faker's seeded RNG (not Math.random) so reseeding produces identical data every time.
  return faker.helpers.arrayElement(arr);
}

async function main() {
  // The organization's identity survives a reseed (OrganizationSettings and the migration
  // history are never wiped): everything below is generated under the stored identity.
  setOrgCache(await ensureOrganization(prisma));
  console.log(`Organization: ${org().name} (${org().adDomain})`);
  console.log("Wiping existing data...");
  // Order matters for FK constraints — delete children before parents.
  await prisma.technicianMistake.deleteMany();
  await prisma.partReservation.deleteMany();
  await prisma.hardwareDiagnosticRun.deleteMany();
  await prisma.repairWorkOrder.deleteMany();
  await prisma.sparePart.deleteMany();
  await prisma.deviceComponent.deleteMany();
  await prisma.deviceIssue.deleteMany();
  await prisma.employeeMailbox.deleteMany();
  await prisma.employeeNotification.deleteMany();
  await prisma.majorIncidentAffected.deleteMany();
  await prisma.majorIncidentUpdate.deleteMany();
  await prisma.infraEvent.deleteMany();
  await prisma.infraCertificate.deleteMany();
  await prisma.infraService.deleteMany();
  await prisma.ticketKnowledgeLink.deleteMany();
  await prisma.hintReveal.deleteMany();
  await prisma.resolutionAttempt.deleteMany();
  await prisma.ticketAttachment.deleteMany();
  await prisma.ticketActivity.deleteMany();
  await prisma.ticketComment.deleteMany();
  await prisma.ticket.deleteMany();
  await prisma.majorIncident.deleteMany();
  await prisma.articleBookmark.deleteMany();
  await prisma.knowledgeArticle.deleteMany();
  await prisma.signInLog.deleteMany();
  await prisma.licenseAssignment.deleteMany();
  await prisma.license.deleteMany();
  await prisma.softwareInstallation.deleteMany();
  await prisma.deviceUpdate.deleteMany();
  await prisma.enterpriseApp.deleteMany();
  await prisma.entraRoleAssignment.deleteMany();
  await prisma.eventLogEntry.deleteMany();
  await prisma.deviceService.deleteMany();
  await prisma.assetMaintenanceEvent.deleteMany();
  await prisma.gPOLink.deleteMany();
  await prisma.groupPolicyObject.deleteMany();
  await prisma.configurationPolicy.deleteMany();
  await prisma.printer.deleteMany();
  await prisma.networkResource.deleteMany();
  await prisma.ntfsPermission.deleteMany();
  await prisma.sharePermission.deleteMany();
  await prisma.fileShare.deleteMany();
  await prisma.softwareCatalogApp.deleteMany();
  await prisma.nestedGroupMembership.deleteMany();
  await prisma.groupMembership.deleteMany();
  await prisma.auditEvent.deleteMany();
  await prisma.session.deleteMany();
  await prisma.trainingScenario.deleteMany();
  await prisma.asset.deleteMany();
  await prisma.device.deleteMany();
  await prisma.securityGroup.deleteMany();
  await prisma.employee.deleteMany();
  await prisma.organizationalUnit.deleteMany();
  await prisma.department.deleteMany();
  await prisma.operator.deleteMany();
  await prisma.ticketGeneratorState.deleteMany();
  await prisma.simulationSession.deleteMany();

  console.log("Seeding operators...");
  const adminPassword = requireAdminPasswordFromEnv();
  await prisma.operator.create({
    data: {
      username: primaryAdmin().username,
      passwordHash: await bcrypt.hash(adminPassword, 10),
      displayName: primaryAdmin().displayName,
      role: "ADMIN",
    },
  });
  await prisma.operator.create({
    data: {
      username: "tech",
      passwordHash: await bcrypt.hash("Tech123!", 10),
      displayName: "Jordan Lee (Technician)",
      role: "TECHNICIAN",
    },
  });
  // Pseudo-operator used as the actor for auto-generated tickets (see
  // src/lib/ticketGeneratorScheduler.ts) — never a real login, hidden from operator UIs.
  await prisma.operator.create({
    data: {
      username: "system.monitor",
      passwordHash: await bcrypt.hash(`not-a-real-login-${Math.random().toString(36).slice(2)}`, 10),
      displayName: "System Monitoring",
      role: "TECHNICIAN",
      isSystem: true,
    },
  });
  await prisma.ticketGeneratorState.create({ data: {} });

  console.log("Seeding departments...");
  const departmentByName = new Map<string, { id: string }>();
  for (const name of DEPARTMENTS) {
    const dept = await prisma.department.create({ data: { name } });
    departmentByName.set(name, dept);
  }

  console.log("Seeding organizational units...");
  const ouByName = new Map<string, { id: string }>();
  for (const def of OU_DEFS.filter((d) => !d.parent)) {
    const ou = await prisma.organizationalUnit.create({
      data: { name: def.name, path: `${org().adDomain}/${def.name}` },
    });
    ouByName.set(def.name, ou);
  }
  for (const def of OU_DEFS.filter((d) => d.parent)) {
    const parent = ouByName.get(def.parent!)!;
    const ou = await prisma.organizationalUnit.create({
      data: { name: def.name, path: `${org().adDomain}/${def.parent}/${def.name}`, parentId: parent.id },
    });
    ouByName.set(`${def.parent}/${def.name}`, ou);
  }

  console.log("Seeding security groups...");
  const groupByName = new Map<string, { id: string }>();
  for (const g of SECURITY_GROUPS) {
    const group = await prisma.securityGroup.create({ data: g });
    groupByName.set(g.name, group);
  }
  // Nested group example: IT-Helpdesk-L2 inherits membership scope of IT-Helpdesk-L1
  await prisma.nestedGroupMembership.create({
    data: { parentGroupId: groupByName.get("IT-SystemAdmins")!.id, childGroupId: groupByName.get("IT-Helpdesk-L2")!.id },
  });
  await prisma.nestedGroupMembership.create({
    data: { parentGroupId: groupByName.get("IT-Helpdesk-L2")!.id, childGroupId: groupByName.get("IT-Helpdesk-L1")!.id },
  });

  console.log("Seeding employees...");
  const takenUsernames = new Set<string>();
  const employeesByDept: Record<string, string[]> = {};
  let empSeq = 10000;

  for (const dept of DEPARTMENTS) {
    const count = DEPT_HEADCOUNT[dept];
    const titles = JOB_TITLES[dept];
    const ouMap: Record<string, string> = {
      Headquarters: "Headquarters",
      "Information Technology": "Information Technology",
      "Human Resources": "Human Resources",
      Finance: "Finance",
      Operations: "Operations",
      Transportation: "Transportation",
      "Customer Service": "Customer Service",
      "Network Services": "Network Services",
      "Field Support": "Field Support",
      "Legal and Compliance": "Legal and Compliance",
      Procurement: "Procurement",
    };
    const ou = ouByName.get(ouMap[dept])!;
    const department = departmentByName.get(dept)!;

    let directorId: string | null = null;
    const leadIds: string[] = [];
    employeesByDept[dept] = [];

    for (let i = 0; i < count; i++) {
      empSeq += 1;
      const firstName = faker.person.firstName();
      const lastName = faker.person.lastName();
      const username = usernameFor(firstName, lastName, takenUsernames);
      const isDirector = i === 0;
      const isLead = !isDirector && i <= 2 && count > 15; // large depts get 2 team leads
      const jobTitle = isDirector ? titles[0] : isLead ? titles[1] ?? titles[0] : pick(titles.slice(isLead ? 1 : 0));

      let managerId: string | null = null;
      if (!isDirector) {
        managerId = isLead || leadIds.length === 0 ? directorId : pick(leadIds);
      }

      const employee: Employee = await prisma.employee.create({
        data: {
          employeeNumber: `EMP${empSeq}`,
          firstName,
          lastName,
          displayName: `${firstName} ${lastName}`,
          jobTitle,
          email: emailFor(username),
          username,
          officeLocation: pick(officeLocations()),
          phoneExtension: String(1000 + empSeq).slice(-4),
          departmentId: department.id,
          organizationalUnitId: ou.id,
          managerId,
          adDistinguishedName: `CN=${firstName} ${lastName},OU=${dept.replace(/ /g, "")},${dcComponents(org().adDomain)}`,
          adPasswordLastSet: faker.date.recent({ days: 75 }),
          adLastLogon: faker.date.recent({ days: 5 }),
          entraSynced: true,
          entraObjectId: `entra-${empSeq}`,
          entraEnabled: true,
          entraLastSync: faker.date.recent({ days: 1 }),
          entraMfaRegistered: faker.datatype.boolean({ probability: 0.7 }),
        },
      });

      if (isDirector) directorId = employee.id;
      if (isLead) leadIds.push(employee.id);
      employeesByDept[dept].push(employee.id);

      // Group memberships: everyone in All-Employees + their dept group; IT staff also get role groups.
      await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("All-Employees")!.id } });
      const deptGroupKey: Record<string, string> = {
        Headquarters: "Dept-HeadquartersExecutive",
        "Information Technology": "Dept-HeadquartersExecutive", // placeholder, overwritten below
        "Human Resources": "Dept-HumanResources",
        Finance: "Dept-Finance",
        Operations: "Dept-Operations",
        Transportation: "Dept-Transportation",
        "Customer Service": "Dept-CustomerService",
        "Network Services": "Dept-NetworkServices",
        "Field Support": "Dept-FieldSupport",
        "Legal and Compliance": "Dept-LegalCompliance",
        Procurement: "Dept-Procurement",
      };
      if (dept === "Information Technology") {
        if (jobTitle.includes("Help Desk") && jobTitle.includes("I")) {
          await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("IT-Helpdesk-L1")!.id } });
        } else if (jobTitle.includes("Help Desk")) {
          await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("IT-Helpdesk-L2")!.id } });
        } else if (jobTitle.includes("Network")) {
          await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("IT-NetworkEngineers")!.id } });
        } else if (jobTitle.includes("Security")) {
          await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("IT-SecurityAnalysts")!.id } });
        } else {
          await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("IT-SystemAdmins")!.id } });
        }
      } else {
        await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get(deptGroupKey[dept])!.id } });
      }
      if (dept === "Field Support" || jobTitle.includes("Field")) {
        await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("VPN-FieldTechs")!.id } });
      }
      if (["IT Director", "Systems Administrator", "Network Engineer"].includes(jobTitle)) {
        await prisma.groupMembership.create({ data: { employeeId: employee.id, groupId: groupByName.get("VPN-Users")!.id } });
      }
    }
  }

  const allEmployees = await prisma.employee.findMany();
  console.log(`Created ${allEmployees.length} employees.`);

  // The primary administrator's own AD/Entra record. Created after `allEmployees` is
  // captured so it never lands in the device/fault pools below (and uses no faker
  // randomness, so every other seeded record stays byte-for-byte deterministic).
  await ensureAdministratorEmployee(prisma);

  console.log("Seeding Microsoft 365 licenses...");
  const e3 = await prisma.license.create({ data: { skuName: "Microsoft 365 E3", totalSeats: 160 } });
  const e5 = await prisma.license.create({ data: { skuName: "Microsoft 365 E5", totalSeats: 30 } });
  const f3 = await prisma.license.create({ data: { skuName: "Microsoft 365 F3 (Frontline)", totalSeats: 60 } });
  const visio = await prisma.license.create({ data: { skuName: "Visio Plan 2", totalSeats: 15 } });

  let e3Count = 0, e5Count = 0, f3Count = 0;
  for (const emp of allEmployees) {
    let licenseId: string;
    if (emp.jobTitle.includes("Director") || emp.jobTitle.includes("Chief") || emp.jobTitle.includes("Manager")) {
      licenseId = e5.id; e5Count++;
    } else if (["Delivery Driver", "Equipment Operator", "Dispatcher", "Billing Clerk"].includes(emp.jobTitle)) {
      licenseId = f3.id; f3Count++;
    } else {
      licenseId = e3.id; e3Count++;
    }
    await prisma.licenseAssignment.create({ data: { employeeId: emp.id, licenseId } });
  }
  await prisma.license.update({ where: { id: e3.id }, data: { assignedSeats: e3Count } });
  await prisma.license.update({ where: { id: e5.id }, data: { assignedSeats: e5Count } });
  await prisma.license.update({ where: { id: f3.id }, data: { assignedSeats: f3Count } });
  // Visio handed to a handful of IT/Finance analysts
  const visioRecipients = allEmployees.filter((e) => e.jobTitle.includes("Analyst") || e.jobTitle.includes("Engineer")).slice(0, 12);
  for (const emp of visioRecipients) {
    await prisma.licenseAssignment.create({ data: { employeeId: emp.id, licenseId: visio.id } });
  }
  await prisma.license.update({ where: { id: visio.id }, data: { assignedSeats: visioRecipients.length } });

  // Software catalog + file shares (with their FS-* permission groups) — the same
  // idempotent definitions server startup applies to existing databases.
  await ensureReferenceData(prisma);
  await ensureInfrastructure(prisma);

  console.log("Seeding devices and assets...");
  const MANUFACTURERS_LAPTOP = ["HP", "Dell", "Lenovo"];
  const MODELS_LAPTOP = ["EliteBook 840 G8", "Latitude 5440", "ThinkPad T14", "ProBook 450 G9", "Latitude 7420"];
  const MODELS_DESKTOP = ["Elite Mini 800 G9", "OptiPlex 5000", "ThinkCentre M70q"];

  let assetSeq = 0;
  let deviceSeq = 0;
  const computersOu = ouByName.get("Computers")!;

  async function makeAssetTag() {
    assetSeq += 1;
    return `${org().hostnamePrefix}-AST-${String(assetSeq).padStart(5, "0")}`;
  }

  // Each employee who is not frontline-only gets a laptop or desktop + device record.
  const deviceEligible = allEmployees.filter((e) => !["Delivery Driver", "Equipment Operator"].includes(e.jobTitle));
  const brokenDeviceSlots: { deviceId: string; employeeId: string; hostname: string }[] = [];

  for (const emp of deviceEligible) {
    const isDesktop = faker.datatype.boolean({ probability: 0.3 });
    const manufacturer = pick(MANUFACTURERS_LAPTOP);
    const model = isDesktop ? pick(MODELS_DESKTOP) : pick(MODELS_LAPTOP);
    deviceSeq += 1;
    const hostname = `${org().hostnamePrefix}-${isDesktop ? "DT" : "LT"}${String(deviceSeq).padStart(4, "0")}`;
    const purchaseDate = faker.date.past({ years: 3 });
    const warrantyExpiration = new Date(purchaseDate.getTime() + 1000 * 60 * 60 * 24 * 365 * 3);

    const device = await prisma.device.create({
      data: {
        hostname,
        deviceType: isDesktop ? "WINDOWS_DESKTOP" : "WINDOWS_LAPTOP",
        organizationalUnitId: computersOu.id,
        assignedEmployeeId: emp.id,
        ipAddress: `10.20.${faker.number.int({ min: 1, max: 40 })}.${faker.number.int({ min: 10, max: 250 })}`,
        macAddress: faker.internet.mac(),
        enrollmentDate: purchaseDate,
        lastCheckIn: faker.date.recent({ days: 3 }),
        ramGB: pick([8, 16, 32]),
        storageGB: pick([256, 512, 1024]),
        cpu: pick(["Intel Core i5-1245U", "Intel Core i7-1265U", "AMD Ryzen 7 PRO 6850U"]),
        bitlockerRecoveryKey: faker.string.numeric({ length: 48 }).replace(/(.{6})/g, "$1-").slice(0, 55),
        lastLogon: faker.date.recent({ days: 2 }),
        lastUpdateCheck: faker.date.recent({ days: 10 }),
      },
    });

    const assetTag = await makeAssetTag();
    await prisma.asset.create({
      data: {
        assetTag,
        serialNumber: faker.string.alphanumeric({ length: 10, casing: "upper" }),
        manufacturer,
        model,
        category: isDesktop ? "DESKTOP" : "LAPTOP",
        purchaseDate,
        warrantyExpiration,
        location: emp.officeLocation,
        status: "IN_USE",
        assignedEmployeeId: emp.id,
        deviceId: device.id,
      },
    });

    for (const [serviceName, displayName] of [
      ["Spooler", "Print Spooler"],
      ["Dnscache", "DNS Client"],
      ["WinDefend", "Windows Defender Antivirus Service"],
      ["MpsSvc", "Windows Defender Firewall"],
      ["wuauserv", "Windows Update"],
      ["Dhcp", "DHCP Client"],
    ] as const) {
      await prisma.deviceService.create({
        data: { deviceId: device.id, serviceName, displayName, status: "Running", startType: "Automatic" },
      });
    }

    // Windows Update history: the monthly cumulatives through September were installed on
    // schedule; October's (and the other current updates) appear on the next scan.
    for (const kb of BASELINE_INSTALLED_KBS) {
      const released = new Date(UPDATE_CATALOG.find((u) => u.kb === kb)!.released);
      await prisma.deviceUpdate.create({ data: { deviceId: device.id, kb, status: "Installed", detectedAt: released, installedAt: new Date(released.getTime() + 3 * 86_400_000) } });
    }

    // Baseline deployed software (Intune app deployment) -- every managed device has
    // the standard image apps; a deterministic subset also gets one optional app, so
    // Deploy/Uninstall in the Intune console has real starting state to act on.
    const baselineApps: [string, string][] = [
      ["Microsoft 365 Apps for Enterprise", "16.0.17029"],
      ["Google Chrome", "128.0.6613"],
    ];
    for (const [appName, version] of baselineApps) {
      await prisma.softwareInstallation.create({
        data: { deviceId: device.id, appName, version, status: "SUCCEEDED", installedAt: faker.date.past({ years: 1 }) },
      });
    }
    const optionalApps: ([string, string] | null)[] = [
      ["Zoom Workplace", "6.1.9"],
      ["Slack", "4.39.95"],
      ["Adobe Acrobat Reader DC", "24.002"],
      null,
    ];
    const optionalApp = pick(optionalApps);
    if (optionalApp) {
      await prisma.softwareInstallation.create({
        data: { deviceId: device.id, appName: optionalApp[0], version: optionalApp[1], status: "SUCCEEDED", installedAt: faker.date.past({ years: 1 }) },
      });
    }

    // Baseline local (SAM) accounts -- built-in accounts disabled by modern default,
    // plus a break-glass local admin, independent of the device's AD identity.
    for (const [username, fullName, enabled, isLocalAdmin] of [
      ["Administrator", "Built-in account for administering the computer", false, true],
      ["DefaultAccount", "A user account managed by the system", false, false],
      ["Guest", "Built-in account for guest access to the computer", false, false],
      ["localadmin", `${org().shortName} Local Administrator`, true, true],
    ] as const) {
      await prisma.localUser.create({ data: { deviceId: device.id, username, fullName, enabled, isLocalAdmin } });
    }

    // Baseline Windows Defender Firewall rules -- a handful of realistic defaults,
    // independent of the firewall *service* (MpsSvc, already modeled on DeviceService).
    for (const [name, direction, action, protocol, localPort] of [
      ["Core Networking - DNS (UDP-Out)", "Outbound", "Allow", "UDP", "53"],
      ["File and Printer Sharing (Echo Request - ICMPv4-In)", "Inbound", "Block", "Any", null],
      ["Remote Desktop - User Mode (TCP-In)", "Inbound", "Allow", "TCP", "3389"],
    ] as const) {
      await prisma.firewallRule.create({ data: { deviceId: device.id, name, direction, action, protocol, localPort, enabled: true } });
    }

    brokenDeviceSlots.push({ deviceId: device.id, employeeId: emp.id, hostname });
  }

  // Extra spare/storage laptops & desktops not assigned to anyone (replacement pool)
  for (let i = 0; i < 25; i++) {
    const isDesktop = faker.datatype.boolean({ probability: 0.2 });
    const assetTag = await makeAssetTag();
    await prisma.asset.create({
      data: {
        assetTag,
        serialNumber: faker.string.alphanumeric({ length: 10, casing: "upper" }),
        manufacturer: pick(MANUFACTURERS_LAPTOP),
        model: isDesktop ? pick(MODELS_DESKTOP) : pick(MODELS_LAPTOP),
        category: isDesktop ? "DESKTOP" : "LAPTOP",
        purchaseDate: faker.date.past({ years: 1 }),
        warrantyExpiration: faker.date.future({ years: 2 }),
        location: "IT Data Center Annex - Hardware Cage",
        status: "IN_STORAGE",
      },
    });
  }

  // Monitors, docking stations, mobile devices
  for (let i = 0; i < 35; i++) {
    const assetTag = await makeAssetTag();
    await prisma.asset.create({
      data: {
        assetTag,
        serialNumber: faker.string.alphanumeric({ length: 10, casing: "upper" }),
        manufacturer: pick(["Dell", "HP", "Samsung"]),
        model: pick(["UltraSharp U2422H", "P24h G5", "ViewFinity S6"]),
        category: "MONITOR",
        purchaseDate: faker.date.past({ years: 3 }),
        warrantyExpiration: faker.date.future({ years: 1 }),
        location: pick(officeLocations()),
        status: pick(["IN_USE", "IN_USE", "IN_USE", "IN_STORAGE"]),
        assignedEmployeeId: pick(deviceEligible).id,
      },
    });
  }
  for (let i = 0; i < 15; i++) {
    const assetTag = await makeAssetTag();
    await prisma.asset.create({
      data: {
        assetTag,
        serialNumber: faker.string.alphanumeric({ length: 10, casing: "upper" }),
        manufacturer: "HP",
        model: "Thunderbolt Dock G4",
        category: "DOCKING_STATION",
        purchaseDate: faker.date.past({ years: 2 }),
        warrantyExpiration: faker.date.future({ years: 1 }),
        location: pick(officeLocations()),
        status: "IN_USE",
        assignedEmployeeId: pick(deviceEligible).id,
      },
    });
  }
  for (let i = 0; i < 10; i++) {
    const assetTag = await makeAssetTag();
    await prisma.asset.create({
      data: {
        assetTag,
        serialNumber: faker.string.alphanumeric({ length: 10, casing: "upper" }),
        manufacturer: "Apple",
        model: pick(["iPhone 14", "iPad 10th Gen"]),
        category: "MOBILE",
        purchaseDate: faker.date.past({ years: 2 }),
        warrantyExpiration: faker.date.future({ years: 1 }),
        location: pick(officeLocations()),
        status: "IN_USE",
        assignedEmployeeId: pick(deviceEligible).id,
      },
    });
  }
  // Barcode scanners, switches, APs as asset-tracked hardware
  for (let i = 0; i < 20; i++) {
    const assetTag = await makeAssetTag();
    const category = i < 10 ? "SCANNER" : i < 16 ? "NETWORK_SWITCH" : "ACCESS_POINT";
    await prisma.asset.create({
      data: {
        assetTag,
        serialNumber: faker.string.alphanumeric({ length: 10, casing: "upper" }),
        manufacturer: category === "SCANNER" ? "Zebra" : category === "NETWORK_SWITCH" ? "Cisco" : "Ubiquiti",
        model: category === "SCANNER" ? "DS2208" : category === "NETWORK_SWITCH" ? "Catalyst 9200L" : "UniFi AP6",
        category,
        purchaseDate: faker.date.past({ years: 2 }),
        warrantyExpiration: faker.date.future({ years: 2 }),
        location: pick(officeLocations()),
        status: "IN_USE",
      },
    });
  }

  const assetCount = await prisma.asset.count();
  const deviceCount = await prisma.device.count();
  console.log(`Created ${assetCount} assets and ${deviceCount} devices.`);

  console.log("Seeding printers...");
  const printerNames = [
    "HQ-LaserJet-1F", "HQ-LaserJet-2F", "HQ-LaserJet-3F", "NorthYard-LaserJet-01", "SouthDepot-LaserJet-01",
    "Riverside-LaserJet-01", "CustomerService-LaserJet-01", "CustomerService-LaserJet-02", "Finance-LaserJet-01",
    "HR-LaserJet-01", "IT-LaserJet-01", "Ops-LaserJet-01", "Ops-LaserJet-02", "Transportation-LaserJet-01",
    "Transportation-LaserJet-02", "FieldSupport-LaserJet-01", "Legal-LaserJet-01", "Procurement-LaserJet-01",
    "HQ-ColorLaserJet-1F", "Zebra-LabelPrinter-Warehouse",
  ];
  const printers: { id: string; name: string }[] = [];
  for (const name of printerNames) {
    const isZebra = name.includes("Zebra");
    const printer = await prisma.printer.create({
      data: {
        name,
        model: isZebra ? "Zebra ZD621 Label Printer" : "HP LaserJet Enterprise M507",
        ipAddress: `10.30.${faker.number.int({ min: 1, max: 20 })}.${faker.number.int({ min: 10, max: 250 })}`,
        location: pick(officeLocations()),
        driverName: isZebra ? "ZDesigner ZD621" : "HP Universal Print Driver PCL6",
        sharedAs: `\\\\PRINTSRV01\\${name}`,
        status: "Online",
        spoolerRunning: true,
        queuedJobs: 0,
      },
    });
    printers.push(printer);
  }

  console.log("Seeding network infrastructure...");
  await prisma.networkResource.createMany({
    data: [
      { type: "DOMAIN_CONTROLLER", name: `${srv("DC01")}`, ipAddress: "10.10.1.10", subnet: "10.10.1.0/24", vlan: 10, status: "Online" },
      { type: "DOMAIN_CONTROLLER", name: `${srv("DC02")}`, ipAddress: "10.10.1.11", subnet: "10.10.1.0/24", vlan: 10, status: "Online" },
      { type: "DNS_SERVER", name: `${srv("DNS01")}`, ipAddress: "10.10.1.10", subnet: "10.10.1.0/24", vlan: 10, status: "Online" },
      { type: "DNS_SERVER", name: `${srv("DNS02")}`, ipAddress: "10.10.1.11", subnet: "10.10.1.0/24", vlan: 10, status: "Online" },
      { type: "DHCP_SERVER", name: `${srv("DHCP01")}`, ipAddress: "10.10.1.12", subnet: "10.10.1.0/24", vlan: 10, status: "Online" },
      { type: "FILE_SERVER", name: `${srv("FS01")}`, ipAddress: "10.10.2.20", subnet: "10.10.2.0/24", vlan: 20, status: "Online" },
      { type: "FILE_SERVER", name: `${srv("FS02")}`, ipAddress: "10.10.2.21", subnet: "10.10.2.0/24", vlan: 20, status: "Online" },
      { type: "PRINT_SERVER", name: "PRINTSRV01", ipAddress: "10.10.2.30", subnet: "10.10.2.0/24", vlan: 20, status: "Online" },
      { type: "APP_SERVER", name: `${srv("APP01")}`, ipAddress: "10.10.3.40", subnet: "10.10.3.0/24", vlan: 30, status: "Online" },
      { type: "APP_SERVER", name: `${srv("APP02")}`, ipAddress: "10.10.3.41", subnet: "10.10.3.0/24", vlan: 30, status: "Online" },
      { type: "SWITCH", name: "HQ-CORE-SW01", ipAddress: "10.10.0.2", subnet: "10.10.0.0/24", vlan: 1, status: "Online" },
      { type: "SWITCH", name: "HQ-FLOOR2-SW02", ipAddress: "10.10.0.3", subnet: "10.10.0.0/24", vlan: 1, status: "Online" },
      { type: "SWITCH", name: "NorthYard-SW01", ipAddress: "10.20.0.2", subnet: "10.20.0.0/24", vlan: 40, status: "Online" },
      { type: "SWITCH", name: "SouthDepot-SW01", ipAddress: "10.20.1.2", subnet: "10.20.1.0/24", vlan: 41, status: "Online" },
      { type: "ROUTER", name: "HQ-EDGE-RTR01", ipAddress: "10.10.0.1", subnet: "10.10.0.0/24", vlan: 1, status: "Online" },
      { type: "ROUTER", name: "DR-SITE-RTR01", ipAddress: "10.40.0.1", subnet: "10.40.0.0/24", vlan: 99, status: "Online" },
      { type: "ACCESS_POINT", name: "HQ-AP-1F-01", ipAddress: "10.10.5.11", subnet: "10.10.5.0/24", vlan: 50, status: "Online" },
      { type: "ACCESS_POINT", name: "HQ-AP-2F-01", ipAddress: "10.10.5.12", subnet: "10.10.5.0/24", vlan: 50, status: "Online" },
      { type: "ACCESS_POINT", name: "CustomerService-AP-01", ipAddress: "10.10.5.13", subnet: "10.10.5.0/24", vlan: 50, status: "Online" },
      { type: "VPN_GATEWAY", name: `${srv("VPN-GW01")}`, ipAddress: "203.0.113.5", subnet: "203.0.113.0/29", vlan: null, status: "Online" },
    ],
  });

  console.log("Seeding Group Policy Objects...");
  const gpoDefs = [
    { name: "Default Domain Password Policy", settings: { minLength: 8, complexity: true, maxAgeDays: 90, lockoutThreshold: 5 } },
    { name: "Desktop Restriction Policy - Standard Users", settings: { disableControlPanel: true, disableRegistryEditor: true } },
    { name: "Map Network Drives - Finance", settings: { drives: [{ letter: "F:", path: `\\\\${srv("FS01")}\\Finance` }] } },
    { name: "Deploy Printers - Headquarters", settings: { printers: ["HQ-LaserJet-1F", "HQ-LaserJet-2F", "HQ-ColorLaserJet-1F"] } },
    { name: "Windows Update Ring - Pilot", settings: { deferDays: 0, ring: "pilot" } },
  ];
  const gpoLinks: Record<string, string[]> = {
    // Password policy and the update ring are computer-targeted settings in real AD
    // (they apply at machine boot/policy refresh, not just user logon), so they must
    // also be linked at the Computers OU -- not just at user/department OUs -- or
    // `gpupdate /force` on a real seeded computer (which lives in Computers) will
    // correctly report "no GPOs linked" even though it looks like it should have one.
    // See CHECKLIST.md section 4 / TOMORROW.md for why this was previously a known gap.
    "Default Domain Password Policy": ["Headquarters", "Information Technology", "Human Resources", "Finance", "Operations", "Transportation", "Customer Service", "Network Services", "Field Support", "Legal and Compliance", "Procurement", "Computers"],
    "Desktop Restriction Policy - Standard Users": ["Customer Service", "Transportation", "Operations"],
    "Map Network Drives - Finance": ["Finance"],
    "Deploy Printers - Headquarters": ["Headquarters"],
    "Windows Update Ring - Pilot": ["Information Technology", "Computers"],
  };
  for (const def of gpoDefs) {
    const gpo = await prisma.groupPolicyObject.create({ data: { name: def.name, settingsJson: JSON.stringify(def.settings) } });
    for (const ouName of gpoLinks[def.name]) {
      const ou = ouByName.get(ouName)!;
      await prisma.gPOLink.create({ data: { gpoId: gpo.id, ouId: ou.id } });
    }
  }

  console.log("Seeding Intune configuration policies...");
  await prisma.configurationPolicy.createMany({
    data: [
      { name: "BitLocker - Require Encryption (All Devices)", type: "BITLOCKER", settingsJson: JSON.stringify({ requireEncryption: true, recoveryKeyBackup: "Entra ID" }), assignedGroup: "All-Employees" },
      { name: "Windows Defender - Standard Protection", type: "DEFENDER", settingsJson: JSON.stringify({ realTimeProtection: true, cloudProtection: true }), assignedGroup: "All-Employees" },
      { name: "Windows Firewall - Domain Profile Enforced", type: "FIREWALL", settingsJson: JSON.stringify({ domainProfile: "On", blockInbound: true }), assignedGroup: "All-Employees" },
      { name: "Windows Update - 7 Day Deferral", type: "WINDOWS_UPDATE", settingsJson: JSON.stringify({ deferralDays: 7 }), assignedGroup: "All-Employees" },
      { name: "Password Requirements - Mobile Devices", type: "PASSWORD", settingsJson: JSON.stringify({ minLength: 6, biometricsAllowed: true }), assignedGroup: "All-Employees" },
      { name: "Device Compliance - Encryption + Defender", type: "DEVICE_COMPLIANCE", settingsJson: JSON.stringify({ requireEncryption: true, requireDefender: true, requireFirewall: true }), assignedGroup: "All-Employees" },
      { name: "Security Baseline - Windows 11", type: "SECURITY_BASELINE", settingsJson: JSON.stringify({ baseline: "Windows 11 23H2 Security Baseline v2" }), assignedGroup: "IT-SystemAdmins" },
    ],
  });

  // ───────────────────────────── Inject faults for active tickets ─────────────────────────────
  console.log("Injecting fault scenarios...");

  // Pick a handful of random employees/devices to break in specific, ticket-backed ways.
  const itHelpdeskEmployees = allEmployees.filter((e) => e.jobTitle.startsWith("Help Desk"));
  const anyTech = itHelpdeskEmployees[0] ?? allEmployees[0];

  function randomPoolExcluding(pool: typeof brokenDeviceSlots, used: Set<string>) {
    const choices = pool.filter((p) => !used.has(p.employeeId));
    const chosen = pick(choices);
    used.add(chosen.employeeId);
    return chosen;
  }
  const usedForFaults = new Set<string>();

  // 1. Locked-out employee (customer service rep)
  const lockedSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.employee.update({ where: { id: lockedSlot.employeeId }, data: { adLockedOut: true, adBadPasswordCount: 5 } });

  // 2. Disabled Ethernet adapter -> device offline
  const ethernetSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.device.update({
    where: { id: ethernetSlot.deviceId },
    data: { ethernetEnabled: false, wifiEnabled: false, onlineStatus: "OFFLINE" },
  });

  // 3. Incorrect DNS servers
  const dnsSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.device.update({ where: { id: dnsSlot.deviceId }, data: { dnsServers: "8.8.8.8,1.1.1.1" } });

  // 4. Stopped Print Spooler
  const spoolerSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.deviceService.update({
    where: { deviceId_serviceName: { deviceId: spoolerSlot.deviceId, serviceName: "Spooler" } },
    data: { status: "Stopped" },
  });

  // 5. Noncompliant Intune device (encryption disabled)
  const complianceSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.device.update({
    where: { id: complianceSlot.deviceId },
    data: { complianceStatus: "NONCOMPLIANT", encryptionEnabled: false },
  });

  // 6. Disabled AD account (needs re-enable, separate from lockout)
  const disabledSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.employee.update({ where: { id: disabledSlot.employeeId }, data: { adEnabled: false, entraEnabled: false, entraSynced: true } });

  // 7. Failed laptop -> needs replacement (mark asset as IN_REPAIR)
  const failedLaptopSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.asset.updateMany({ where: { deviceId: failedLaptopSlot.deviceId }, data: { status: "IN_REPAIR", notes: "Motherboard failure — will not POST. Dispatched to vendor RMA." } });

  // 8. Offline / stuck-queue printer
  const stuckPrinter = printers[2];
  await prisma.printer.update({ where: { id: stuckPrinter.id }, data: { status: "Error", queuedJobs: 14, spoolerRunning: false, consumablesStatus: "Needs Maintenance" } });
  const offlinePrinter = printers[5];
  await prisma.printer.update({ where: { id: offlinePrinter.id }, data: { status: "Offline" } });

  // 9. MFA not registered + failed sign-in logs for a sample employee
  const mfaSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.employee.update({ where: { id: mfaSlot.employeeId }, data: { entraMfaRegistered: false } });
  await prisma.signInLog.createMany({
    data: [
      { employeeId: mfaSlot.employeeId, application: "Office 365 Exchange Online", ipAddress: "198.51.100.23", location: "Unknown — Eastern Europe", result: "Failure", failureReason: "MFA required but not registered", mfaUsed: false },
      { employeeId: mfaSlot.employeeId, application: "Office 365 Exchange Online", ipAddress: "10.10.5.40", location: `${org().shortName} Headquarters`, result: "Success", mfaUsed: false },
    ],
  });

  // 10. (Removed: the Outlook prompt-loop ticket had no verifiable fault.) The pick is
  // still drawn so every later seeded choice stays exactly as before.
  randomPoolExcluding(brokenDeviceSlots, usedForFaults);

  // 11. Domain trust / unreachable DC symptom device -- genuinely removed from the
  // domain (not just a cosmetic status flag), so fixing the ticket for real requires
  // the Intune "Join Domain" action, which the resolution check below actually verifies.
  const dcTrustSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.device.update({ where: { id: dcTrustSlot.deviceId }, data: { domainJoined: false } });

  // 12. Missing from Intune (device exists in AD but not enrolled)
  const missingIntuneSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.device.update({ where: { id: missingIntuneSlot.deviceId }, data: { intuneEnrolled: false, complianceStatus: "NOT_EVALUATED" } });

  // 13. BitLocker recovery screen — the key was read out to the user, so policy requires
  // rotating it (checked against the key's last six digits at seed time).
  const bitlockerSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  const bitlockerKeySuffix = (await prisma.device.findUniqueOrThrow({ where: { id: bitlockerSlot.deviceId } })).bitlockerRecoveryKey!.slice(-6);

  // 14. Shared drive access request — an employee who genuinely has no access to a
  // share (verified with the same effective-access engine the resolution check uses).
  const shareSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  let shareRequest: { id: string; name: string; uncPath: string } | null = null;
  for (const share of await prisma.fileShare.findMany({ orderBy: { name: "asc" } })) {
    const access = await effectiveShareAccess(shareSlot.employeeId, share.id, prisma);
    if (access.level === "NONE" && access.deniedBy.length === 0) {
      shareRequest = share;
      break;
    }
  }

  // 15. Corrupt profile — flag via event log entry
  const profileSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.eventLogEntry.create({
    data: { deviceId: profileSlot.deviceId, level: "Error", source: "User Profile Service", eventId: 1511, message: "Windows cannot find the local profile and is logging you on with a temporary profile." },
  });

  // 16. Local break-glass admin account disabled (field tech can't do hands-on repair
  // without domain connectivity) -- genuinely disables the seeded "localadmin" local
  // account; fixed via Enable-LocalUser / the Local Users console.
  const localAdminSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  await prisma.localUser.update({
    where: { deviceId_username: { deviceId: localAdminSlot.deviceId, username: "localadmin" } },
    data: { enabled: false },
  });

  // 17. Overly broad firewall block rule added by a previous technician, now blocking
  // a legitimate app's port -- fixed by disabling the specific rule, not the firewall
  // service (which stays running throughout, since that's a different, correct check).
  const firewallSlot = randomPoolExcluding(brokenDeviceSlots, usedForFaults);
  const FIREWALL_BLOCK_RULE = "Block - Legacy Billing Port 8080";
  await prisma.firewallRule.create({
    data: { deviceId: firewallSlot.deviceId, name: FIREWALL_BLOCK_RULE, direction: "Inbound", action: "Block", protocol: "TCP", localPort: "8080", enabled: true },
  });

  // ───────────────────────────── Tickets ─────────────────────────────
  console.log("Seeding tickets...");

  let ticketSeq = 1000;
  async function makeTicketNumber(type: "INC" | "REQ") {
    ticketSeq += 1;
    return `${type}${String(ticketSeq).padStart(7, "0")}`;
  }

  // Ticket.assignedTechnicianId is a foreign key to Operator (the real app login), not to the
  // fictional Employee directory — so assignment must come from the seeded Operator accounts.
  const operatorAdmin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  const operatorTech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  const technicians = [operatorAdmin, operatorTech];

  type SeedTicket = {
    type: "INC" | "REQ";
    shortDescription: string;
    description: string;
    category: string;
    subcategory?: string;
    priority: "P1" | "P2" | "P3" | "P4";
    impact: string;
    urgency: string;
    requestingEmployeeId: string;
    affectedDeviceId?: string;
    resolutionCheck?: string;
    status: "NEW" | "ASSIGNED" | "IN_PROGRESS" | "PENDING_USER" | "PENDING_VENDOR" | "RESOLVED" | "CLOSED" | "REOPENED";
    slaHoursFromNow: number;
    resolved?: boolean;
  };

  const activeTickets: SeedTicket[] = [
    {
      type: "INC", shortDescription: "Locked out of Active Directory account", category: "Account Management", subcategory: "Lockout",
      description: `Employee reports they cannot log in to their workstation — receiving "the referenced account is currently locked out" after several failed attempts.`,
      priority: "P2", impact: "Low", urgency: "High",
      requestingEmployeeId: lockedSlot.employeeId,
      resolutionCheck: `account_unlocked:${lockedSlot.employeeId}`,
      status: "NEW", slaHoursFromNow: 4,
    },
    {
      type: "INC", shortDescription: "Laptop shows network cable unplugged / cannot connect", category: "Networking", subcategory: "Connectivity",
      description: `User's laptop (${ethernetSlot.hostname}) will not connect to the network. Ethernet adapter reports "Network cable unplugged" and Wi-Fi is also unavailable.`,
      priority: "P2", impact: "Medium", urgency: "High",
      requestingEmployeeId: ethernetSlot.employeeId, affectedDeviceId: ethernetSlot.deviceId,
      resolutionCheck: `device_online:${ethernetSlot.deviceId}`,
      status: "ASSIGNED", slaHoursFromNow: 6,
    },
    {
      type: "INC", shortDescription: "Workstation has incorrect DNS settings, cannot reach internal resources", category: "Networking", subcategory: "DNS",
      description: `${dnsSlot.hostname} can reach the internet but cannot resolve internal hostnames like \\\\${srv("FS01")}. ipconfig /all shows DNS servers 8.8.8.8 and 1.1.1.1 instead of the corporate DNS servers.`,
      priority: "P3", impact: "Medium", urgency: "Medium",
      requestingEmployeeId: dnsSlot.employeeId, affectedDeviceId: dnsSlot.deviceId,
      resolutionCheck: `dns_correct:${dnsSlot.deviceId}`,
      status: "IN_PROGRESS", slaHoursFromNow: 18,
    },
    {
      type: "INC", shortDescription: "Print queue is stuck, nothing will print", category: "Printers", subcategory: "Spooler",
      description: `No one on the floor can print. The print spooler service appears to be stopped on ${spoolerSlot.hostname} after a Windows Update last night.`,
      priority: "P3", impact: "Medium", urgency: "Medium",
      requestingEmployeeId: spoolerSlot.employeeId, affectedDeviceId: spoolerSlot.deviceId,
      resolutionCheck: `service_running:${spoolerSlot.deviceId}:Spooler`,
      status: "NEW", slaHoursFromNow: 24,
    },
    {
      type: "INC", shortDescription: "Intune device reported as noncompliant", category: "Intune", subcategory: "Compliance",
      description: `${complianceSlot.hostname} is showing Noncompliant in Intune. Device encryption appears to be disabled, which fails the Device Compliance - Encryption + Defender policy.`,
      priority: "P3", impact: "Medium", urgency: "Medium",
      requestingEmployeeId: complianceSlot.employeeId, affectedDeviceId: complianceSlot.deviceId,
      resolutionCheck: `device_compliant:${complianceSlot.deviceId}`,
      status: "ASSIGNED", slaHoursFromNow: 48,
    },
    {
      type: "INC", shortDescription: "Employee cannot sign in — account disabled", category: "Account Management", subcategory: "Disabled Account",
      description: `Employee returned from extended leave and cannot sign in to any system. AD account was disabled during the leave and was not re-enabled on return.`,
      priority: "P2", impact: "Low", urgency: "High",
      requestingEmployeeId: disabledSlot.employeeId,
      resolutionCheck: `account_unlocked:${disabledSlot.employeeId}`,
      status: "NEW", slaHoursFromNow: 8,
    },
    {
      type: "REQ", shortDescription: "Employee needs a replacement laptop", category: "Hardware", subcategory: "Replacement",
      description: `Employee's laptop will not power on — hardware diagnostics indicate a motherboard failure. Device has been sent for vendor RMA; employee needs a loaner/replacement assigned immediately.`,
      priority: "P2", impact: "Medium", urgency: "High",
      requestingEmployeeId: failedLaptopSlot.employeeId,
      resolutionCheck: `asset_assigned:${failedLaptopSlot.employeeId}`,
      status: "ASSIGNED", slaHoursFromNow: 24,
    },
    {
      type: "INC", shortDescription: "Network printer is offline", category: "Printers", subcategory: "Connectivity",
      description: `${offlinePrinter.name} in the Customer Service area is showing Offline and cannot be reached from any workstation.`,
      priority: "P3", impact: "Medium", urgency: "Medium",
      requestingEmployeeId: anyTech.id,
      resolutionCheck: `printer_online:${offlinePrinter.id}`,
      status: "NEW", slaHoursFromNow: 24,
    },
    {
      type: "INC", shortDescription: "Domain trust relationship failure on workstation", category: "Active Directory", subcategory: "Domain Trust",
      description: `Workstation ${dcTrustSlot.hostname} shows "The trust relationship between this workstation and the primary domain failed" when attempting to log in with a domain account.`,
      priority: "P2", impact: "Medium", urgency: "High",
      requestingEmployeeId: dcTrustSlot.employeeId, affectedDeviceId: dcTrustSlot.deviceId,
      resolutionCheck: `domain_joined:${dcTrustSlot.deviceId}`,
      status: "NEW", slaHoursFromNow: 8,
    },
    {
      type: "INC", shortDescription: "BitLocker recovery screen appeared — rotate the disclosed key", category: "Security", subcategory: "BitLocker",
      description: `Employee's laptop (${bitlockerSlot.hostname}) prompted for its 48-digit BitLocker recovery key after a firmware update. The service desk read the key (ending …${bitlockerKeySuffix}) to the employee and the device booted. Policy: rotate a disclosed recovery key in Intune.`,
      priority: "P2", impact: "Low", urgency: "High",
      requestingEmployeeId: bitlockerSlot.employeeId, affectedDeviceId: bitlockerSlot.deviceId,
      resolutionCheck: `bitlocker_key_rotated:${bitlockerSlot.deviceId}:${bitlockerKeySuffix}`,
      status: "ASSIGNED", slaHoursFromNow: 6,
    },
    ...(shareRequest
      ? [
          {
            type: "REQ" as const, shortDescription: `Read access needed to ${shareRequest.uncPath}`, category: "File Services", subcategory: "Permissions",
            description: `Employee requires Read access to the ${shareRequest.name} shared drive at ${shareRequest.uncPath} for a cross-department report. Approved access group: FS-${shareRequest.name}-Read. Current effective access: None. Expected: Read.`,
            priority: "P4" as const, impact: "Low", urgency: "Low",
            requestingEmployeeId: shareSlot.employeeId,
            resolutionCheck: `share_access:${shareSlot.employeeId}:${shareRequest.id}:READ`,
            status: "NEW" as const, slaHoursFromNow: 72,
          },
        ]
      : []),
    {
      type: "INC", shortDescription: "Local admin account disabled on field device", category: "Windows", subcategory: "Local Accounts",
      description: `${localAdminSlot.hostname} is at a depot with intermittent domain connectivity. The break-glass "localadmin" local account used for hands-on repair there was disabled during a routine account cleanup pass and now rejects logins — field crew can't perform any offline maintenance on it.`,
      priority: "P2", impact: "Medium", urgency: "High",
      requestingEmployeeId: localAdminSlot.employeeId, affectedDeviceId: localAdminSlot.deviceId,
      resolutionCheck: `local_user_enabled:${localAdminSlot.deviceId}:localadmin`,
      status: "NEW", slaHoursFromNow: 8,
    },
    {
      type: "INC", shortDescription: "Billing terminal software can't reach the validator service", category: "Network", subcategory: "Firewall",
      description: `The billing client on ${firewallSlot.hostname} times out connecting to the validator service on TCP port 8080. A previous technician added a broad inbound block rule ("${FIREWALL_BLOCK_RULE}") during a security sweep that is also catching this legitimate traffic.`,
      priority: "P2", impact: "Medium", urgency: "High",
      requestingEmployeeId: firewallSlot.employeeId, affectedDeviceId: firewallSlot.deviceId,
      resolutionCheck: `firewall_rule_disabled:${firewallSlot.deviceId}:${FIREWALL_BLOCK_RULE}`,
      status: "NEW", slaHoursFromNow: 8,
    },
  ];

  for (const t of activeTickets) {
    const number = await makeTicketNumber(t.type);
    const assignedTechnicianId = t.status === "NEW" ? null : pick(technicians).id;
    const ticket = await prisma.ticket.create({
      data: {
        number,
        type: t.type,
        shortDescription: t.shortDescription,
        description: t.description,
        category: t.category,
        subcategory: t.subcategory,
        priority: t.priority,
        impact: t.impact,
        urgency: t.urgency,
        status: t.status,
        requestingEmployeeId: t.requestingEmployeeId,
        affectedDeviceId: t.affectedDeviceId,
        resolutionCheck: t.resolutionCheck,
        scenarioId: t.resolutionCheck ? scenarioForCheck(t.resolutionCheck, t.subcategory)?.id : undefined,
        scenarioDataJson: t.resolutionCheck ? JSON.stringify(scenarioDataFromCheck(t.resolutionCheck, t.requestingEmployeeId)) : undefined,
        difficulty: t.resolutionCheck ? scenarioForCheck(t.resolutionCheck, t.subcategory)?.tier : undefined,
        slaDeadline: new Date(Date.now() + t.slaHoursFromNow * 60 * 60 * 1000),
        assignedTechnicianId,
      },
    });
    await prisma.ticketActivity.create({ data: { ticketId: ticket.id, actor: "System", action: "CREATED", details: `Ticket ${number} created` } });
    if (assignedTechnicianId) {
      const techName = technicians.find((x) => x.id === assignedTechnicianId)?.displayName ?? "Technician";
      await prisma.ticketActivity.create({ data: { ticketId: ticket.id, actor: "System", action: "ASSIGNED", details: `Assigned to ${techName}` } });
    }
  }

  // Historical resolved/closed tickets (30+) covering the same categories, already fixed
  const HISTORICAL_TEMPLATES = [
    "Password reset for employee returning from leave",
    "Laptop docking station not detecting external monitors",
    "Windows 11 update failed with error 0x80070643",
    "Microsoft 365 license missing after department transfer",
    "VPN connection fails with authentication error",
    "Duplicate IP address conflict on workstation",
    "Printer driver reinstalled after queue corruption",
    "Employee requested access to a new shared drive",
    "Mobile device enrollment failed in Intune",
    "Monitor replaced under warranty after flickering display",
    "Wireless access point in Customer Service rebooted after outage",
    "New hire hardware provisioning completed",
    "Phone extension reassigned after desk move",
    "Software installation request — Visio",
    "Laptop battery replacement under warranty",
    "Group membership updated for department transfer",
    "Account expiration date extended for contractor",
    "Desk phone VoIP registration issue resolved",
    "Scanner offline due to loose USB connection",
    "Email distribution list membership updated",
    "File server disk space alert investigated and resolved",
    "Switch port reconfigured for new VLAN assignment",
    "Keyboard and mouse replaced for ergonomic request",
    "Outlook signature template deployed via GPO",
    "Decommissioned laptop wiped and retired",
    "Conference room display connectivity issue",
    "Shared mailbox permissions corrected",
    "Time clock terminal network connectivity restored",
    "Badge reader integration issue with AD group sync",
    "Legacy application compatibility issue on Windows 11",
    "Spam filter rule adjusted for external vendor domain",
    "Backup job failure alert investigated on file server",
  ];

  for (let i = 0; i < HISTORICAL_TEMPLATES.length; i++) {
    const desc = HISTORICAL_TEMPLATES[i];
    const requester = pick(allEmployees);
    const number = await makeTicketNumber(i % 4 === 0 ? "REQ" : "INC");
    const createdAt = faker.date.past({ years: 1 });
    const tech = pick(technicians);
    const closedAt = new Date(createdAt.getTime() + faker.number.int({ min: 2, max: 48 }) * 60 * 60 * 1000);
    const ticket = await prisma.ticket.create({
      data: {
        number,
        type: i % 4 === 0 ? "REQ" : "INC",
        shortDescription: desc,
        description: `${desc}. Diagnosed and resolved by IT support; verified with the employee before closing.`,
        category: pick(["Account Management", "Networking", "Hardware", "Printers", "Microsoft 365", "Software", "Active Directory", "Intune"]),
        priority: pick(["P2", "P3", "P3", "P4"]),
        impact: pick(["Low", "Medium"]),
        urgency: pick(["Low", "Medium"]),
        status: "CLOSED",
        requestingEmployeeId: requester.id,
        assignedTechnicianId: tech.id,
        slaDeadline: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000),
        createdAt,
        resolvedAt: closedAt,
        closedAt,
        resolutionNotes: `Root cause identified and corrected. ${desc}. Confirmed resolution with employee; no recurrence.`,
        resolutionVerified: true,
      },
    });
    await prisma.ticketActivity.create({ data: { ticketId: ticket.id, timestamp: createdAt, actor: "System", action: "CREATED" } });
    await prisma.ticketActivity.create({ data: { ticketId: ticket.id, timestamp: closedAt, actor: tech.displayName, action: "STATUS_CHANGED", details: "NEW -> CLOSED" } });
  }

  const ticketCount = await prisma.ticket.count();
  console.log(`Created ${ticketCount} tickets.`);

  // ───────────────────────────── Knowledge Base ─────────────────────────────
  console.log("Seeding knowledge base articles...");

  const kbArticles: {
    title: string; category: string; symptoms: string; prerequisites?: string; procedure: string;
    commands?: string; expectedResults?: string; alternatives?: string; escalationCriteria?: string;
  }[] = [
    {
      title: "Unlocking an Active Directory account locked out due to failed logons",
      category: "Account Management",
      symptoms: "User reports \"account is locked out\" or \"the referenced account is currently locked out\" when attempting to sign in.",
      prerequisites: "Help desk technician role (IT-Helpdesk-L1 or higher) in ADUC.",
      procedure:
        "1. Open Active Directory Users and Computers. 2. Search for the employee by username or display name. 3. Open account properties and confirm Locked Out = true. 4. Click Unlock Account (or use Unlock-ADAccount). 5. Confirm with the employee that they can log in. 6. Ask whether they changed their password recently on another device (common cause of repeated lockouts — a cached credential retrying the old password).",
      commands: "Get-ADUser -Identity <username> -Properties LockedOut\nUnlock-ADAccount -Identity <username>",
      expectedResults: "LockedOut property returns to False and the employee can authenticate.",
      alternatives: "If lockouts recur within minutes, check for a mapped drive, mobile device, or scheduled task using cached (old) credentials.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if the account relocks within 5 minutes with no identifiable cause.",
    },
    {
      title: "Resolving \"Network cable unplugged\" when the cable is connected",
      category: "Networking",
      symptoms: "Ethernet adapter shows a red X or \"Network cable unplugged\" status despite a connected cable; no network access.",
      procedure:
        "1. Open Device Manager and check the network adapter for a yellow warning icon. 2. Open Network Connections and verify the adapter is Enabled (not Disabled). 3. If disabled, right-click and Enable. 4. Run ipconfig /release then ipconfig /renew. 5. If still unplugged, test with Test-NetConnection to the default gateway.",
      commands: "Get-NetAdapter\nEnable-NetAdapter -Name \"Ethernet\"\nipconfig /release\nipconfig /renew\nTest-NetConnection 10.10.0.1",
      expectedResults: "Adapter status changes to Up and the device receives a valid IP configuration.",
      escalationCriteria: "Escalate to Network Services if the switch port is confirmed administratively down.",
    },
    {
      title: "Correcting incorrect DNS server settings on a workstation",
      category: "Networking",
      symptoms: `Internet access works but internal hostnames and shares (\\\\${srv("FS01")}) fail to resolve; ipconfig /all shows non-corporate DNS servers.`,
      procedure:
        "1. Run ipconfig /all and note the current DNS servers. 2. Open Network Adapter properties > IPv4 properties. 3. Set DNS servers to the corporate standard: 10.10.1.10 and 10.10.1.11. 4. Run ipconfig /flushdns. 5. Re-test name resolution with nslookup against an internal hostname.",
      commands: `ipconfig /all\nipconfig /flushdns\nnslookup ${srv("FS01")}\nGet-NetIPConfiguration`,
      expectedResults: "DNS servers show 10.10.1.10 / 10.10.1.11 and internal hostnames resolve successfully.",
      escalationCriteria: "Escalate to Network Services if DHCP is handing out incorrect DNS servers organization-wide.",
    },
    {
      title: "Restarting the Print Spooler service to clear a stuck print queue",
      category: "Printers",
      symptoms: "Print jobs queue but never print; spooler service shows Stopped in Services console.",
      procedure:
        "1. Open Services (services.msc) and locate Print Spooler. 2. If Stopped, right-click and Start (or Restart). 3. Clear any stuck jobs from the queue. 4. Print a test page to confirm. 5. If the spooler crashes repeatedly, check for a corrupt print job file and delete .SPL/.SHD files from the spool directory before restarting.",
      commands: "Get-Service -Name Spooler\nRestart-Service -Name Spooler\nGet-PrintJob -PrinterName \"<printer>\"",
      expectedResults: "Spooler status is Running and queued jobs print successfully.",
      escalationCriteria: "Escalate to the print server owner if the spooler crashes immediately after every restart.",
    },
    {
      title: "Investigating and remediating a noncompliant Intune device",
      category: "Intune",
      symptoms: "Device shows Noncompliant in the Intune console, often due to disabled encryption, outdated Defender signatures, or missing updates.",
      procedure:
        "1. Open the device in Intune Admin Center and review the Device Compliance tab for the specific failed check. 2. For encryption failures, verify BitLocker is enabled locally (manage-bde -status) and re-enable if needed. 3. Trigger a device sync. 4. Confirm the compliance status updates to Compliant within one check-in cycle.",
      expectedResults: "Compliance status returns to Compliant after the underlying configuration is corrected and a sync completes.",
      escalationCriteria: "Escalate if the device fails to report compliance after three consecutive sync attempts.",
    },
    {
      title: "Replacing a failed laptop and transferring the employee's assignment",
      category: "Hardware",
      symptoms: "Laptop will not power on, repeated BSODs, or failed hardware diagnostics; employee needs a working device immediately.",
      procedure:
        "1. In Asset Management, mark the failed asset as In Repair and note the fault. 2. Locate an available (In Storage) laptop of comparable spec. 3. Assign the replacement to the employee in Asset Management. 4. Create/verify the corresponding Device record and enroll it in Intune. 5. Update the ticket with the new asset tag and close once the employee confirms the replacement is working.",
      expectedResults: "Employee has an IN_USE laptop or desktop assigned; the failed unit is tracked separately for RMA/repair.",
      escalationCriteria: "Escalate to IT Director if no replacement hardware is available in storage.",
    },
    {
      title: "Bringing an offline network printer back online",
      category: "Printers",
      symptoms: "Printer shows Offline in the print management console; no jobs can be sent to it.",
      procedure:
        "1. Ping the printer's IP address to confirm network reachability. 2. If unreachable, check the printer's physical network connection and power. 3. From the print server, restart the print spooler. 4. Re-add or update the printer port if the IP changed (common after a DHCP lease renewal on a non-reserved address).",
      commands: "Test-Connection <printer-ip>\nGet-Printer\nRestart-Service -Name Spooler",
      expectedResults: "Printer status returns to Online and a test page prints successfully.",
    },
    {
      title: "Guiding a user through MFA registration",
      category: "Security",
      symptoms: "User cannot complete sign-in because MFA registration is required but was never completed, or registration fails.",
      procedure:
        "1. In Entra ID > Authentication methods, verify the user's current registration state. 2. If registration is required, have the user visit aka.ms/mfasetup from a trusted device. 3. Walk them through registering the Microsoft Authenticator app or a phone number. 4. Confirm sign-in succeeds with MFA afterward.",
      expectedResults: "User's entraMfaRegistered flag is true and subsequent sign-ins succeed with MFA challenge.",
      escalationCriteria: "Escalate to Security if sign-in attempts are coming from an unrecognized geographic location.",
    },
    {
      title: "Resolving repeated Outlook credential prompts",
      category: "Microsoft 365",
      symptoms: "Outlook repeatedly asks for a password even after entering correct credentials; often caused by stale cached credentials or a modern-auth/basic-auth mismatch.",
      procedure:
        "1. Close Outlook. 2. Open Credential Manager and remove any stored entries for office365 / outlook. 3. Verify the account doesn't have an expired password or pending password change. 4. Reopen Outlook and sign in fresh. 5. If it persists, repair the Office installation.",
      expectedResults: "Outlook opens and stays signed in without repeated prompts.",
    },
    {
      title: "Fixing a broken domain trust relationship on a workstation",
      category: "Active Directory",
      symptoms: "\"The trust relationship between this workstation and the primary domain failed\" appears at logon.",
      procedure:
        `1. Log in locally with a local administrator account. 2. Confirm the computer can reach a domain controller (Test-NetConnection -ComputerName ${srv("DC01")} -Port 389). 3. Remove the computer from the domain, restart, then rejoin the domain. 4. Restart and confirm domain logon succeeds.`,
      commands: `Test-NetConnection -ComputerName ${srv("DC01")} -Port 389\nRemove-Computer -UnjoinDomainCredential (Get-Credential) -Restart\nAdd-Computer -DomainName ${org().adDomain} -Restart`,
      expectedResults: "Workstation successfully authenticates against the domain controller after rejoining.",
      escalationCriteria: "Escalate to Network Services if multiple workstations lose trust simultaneously — may indicate a DC issue.",
    },
    {
      title: "Enrolling a domain-joined computer that is missing from Intune",
      category: "Intune",
      symptoms: "Computer object exists in AD/Entra but never appears in the Intune device list; compliance/configuration policies never apply.",
      procedure:
        "1. Confirm hybrid Entra join status with dsregcmd /status on the device. 2. If not registered, run the Microsoft Intune Management Extension enrollment task manually. 3. Force a group policy update (gpupdate /force) to trigger the scheduled task. 4. Confirm the device appears in Intune within 5–10 minutes and check in.",
      commands: "dsregcmd /status\ngpupdate /force",
      expectedResults: "Device appears in the Intune console with Enrolled = true and begins receiving assigned policies.",
    },
    {
      title: "Handling a BitLocker recovery key prompt at startup",
      category: "Security",
      symptoms: "Device boots directly to the BitLocker recovery screen asking for a 48-digit key, usually after a firmware/TPM change.",
      procedure:
        "1. Look up the device's BitLocker recovery key in Intune (Device > Recovery Keys) or Entra ID device details. 2. Provide the key to the employee to unlock the drive. 3. Once booted, verify TPM status and re-seal BitLocker if the firmware change caused the measurement mismatch. 4. Rotate the recovery key afterward as a security best practice.",
      expectedResults: "Device boots normally; a fresh recovery key is generated and backed up.",
      escalationCriteria: "Escalate to Security if the device was not expected to have pending firmware changes (possible tampering).",
    },
    {
      title: "Restoring access to a shared network drive",
      category: "File Services",
      symptoms: "\"Access is denied\" when browsing to a network share the employee previously had access to.",
      procedure:
        "1. Confirm the employee's AD group memberships include the group that grants access to the share (e.g., Finance-ReadOnly or a department group). 2. Check if the employee was recently moved to a different OU/department, which may have changed their automatic group assignment. 3. Add the employee to the correct group if missing. 4. Have them sign out and back in (or run gpupdate /force) to refresh their Kerberos token group membership.",
      commands: "Get-ADGroupMember -Identity \"Finance-ReadOnly\"\nAdd-ADGroupMember -Identity \"Finance-ReadOnly\" -Members <username>\ngpupdate /force",
      expectedResults: "Employee can browse to and open files on the share without an access-denied error.",
    },
    {
      title: "Repairing a corrupted Windows user profile (temporary profile)",
      category: "Windows 11",
      symptoms: "\"You've been signed in with a temporary profile\" banner; user's files, settings, and desktop are missing after login.",
      procedure:
        "1. Check Event Viewer under Application log for User Profile Service errors (Event ID 1511/1515). 2. Log in with a local admin account and check the registry under ProfileList for a corrupted .bak key. 3. Back up the user's data folder if accessible. 4. Rename the corrupted profile folder and the correct the ProfileList registry entries, or delete the broken profile entirely and let Windows recreate it on next logon. 5. Restore the user's data into the new profile.",
      expectedResults: "User logs in to their normal (non-temporary) profile with files and settings intact.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if roaming profile data on the file server is also missing.",
    },
    {
      title: "Provisioning accounts and hardware for a new employee (onboarding)",
      category: "Onboarding and Offboarding",
      symptoms: "N/A — proactive workflow triggered by an HR onboarding request ticket.",
      procedure:
        "1. Create the AD account in the correct OU with the employee's department and manager set. 2. Add the employee to the appropriate department security group and any role-based groups. 3. Confirm Entra ID sync completes and assign an M365 license. 4. Assign an available laptop/desktop asset and create the corresponding Device record. 5. Enroll the device in Intune and confirm compliance policies apply. 6. Document all provisioning steps in the onboarding ticket and close once the employee's first login succeeds.",
      expectedResults: "New employee has a working AD/Entra account, licensed mailbox, and an enrolled, compliant device on day one.",
    },
    {
      title: "Offboarding a terminated employee",
      category: "Onboarding and Offboarding",
      symptoms: "N/A — proactive workflow triggered by an HR termination notice.",
      procedure:
        "1. Disable the AD account immediately (do not delete, to preserve mailbox/ticket history). 2. Move the account to the Disabled Accounts OU. 3. Revoke all active Entra sessions and remove MFA methods. 4. Unassign and collect hardware; check the asset back into inventory. 5. Reassign or delegate the employee's mailbox per manager's request. 6. Remove license assignments after any required retention period.",
      expectedResults: "Account is disabled and isolated, hardware is recovered, and no further sign-ins succeed.",
    },
    {
      title: "Diagnosing a duplicate IP address conflict",
      category: "Networking",
      symptoms: "Windows displays \"Windows has detected an IP address conflict\" and network connectivity becomes intermittent.",
      procedure:
        "1. Run ipconfig /all to see the current (conflicting) address. 2. Release the address with ipconfig /release and renew with ipconfig /renew to get a fresh DHCP lease. 3. If the device uses a static IP, confirm it isn't inside the active DHCP scope and reassign if necessary. 4. Check the DHCP server for duplicate reservations.",
      commands: "ipconfig /release\nipconfig /renew\nipconfig /all",
      expectedResults: "Device receives a unique address and the conflict warning stops appearing.",
    },
    {
      title: "Reinstalling a corrupted printer driver",
      category: "Printers",
      symptoms: "Print jobs fail silently or produce garbled output; printer shows an error status that persists after a spooler restart.",
      procedure:
        "1. Remove the printer and its driver from the workstation. 2. Restart the Print Spooler service. 3. Reinstall the printer from the print server share (\\\\PRINTSRV01\\<printer>) so the correct driver is pushed automatically. 4. Print a test page.",
      expectedResults: "Printer reinstalls cleanly and prints a correct test page.",
    },
    {
      title: "Resolving a VPN authentication failure",
      category: "Networking",
      symptoms: "Remote employee cannot establish a VPN connection; receives an authentication error despite correct credentials.",
      procedure:
        "1. Confirm the employee's account is a member of VPN-Users or VPN-FieldTechs. 2. Check whether the account is locked, disabled, or has an expired password. 3. Confirm MFA registration status if the VPN gateway enforces MFA. 4. Review VPN gateway logs for the specific rejection reason.",
      expectedResults: "VPN connection establishes successfully and the employee can reach internal resources.",
    },
    {
      title: "Running gpupdate /force and interpreting gpresult output",
      category: "Common Troubleshooting Procedures",
      symptoms: "A Group Policy change (drive mapping, printer deployment, password policy) hasn't applied to a computer yet.",
      procedure:
        "1. Run gpupdate /force on the target computer to apply policy immediately rather than waiting for the refresh interval. 2. Run gpresult /r to see which GPOs are applied and which were denied/filtered. 3. Compare against the GPOs linked to the computer's OU in Group Policy Management.",
      commands: "gpupdate /force\ngpresult /r",
      expectedResults: "gpresult shows the expected GPOs applied with no errors.",
    },
    {
      title: "Using Event Viewer to triage a crashing application",
      category: "Windows 11",
      symptoms: "An application crashes repeatedly or the system behaves unexpectedly after a crash.",
      procedure:
        "1. Open Event Viewer > Windows Logs > Application. 2. Filter for Error/Critical level events around the time of the crash. 3. Note the Event ID and source, and cross-reference with the application vendor's documentation or this knowledge base. 4. Check System log for any related hardware/driver errors.",
      commands: "Get-WinEvent -LogName Application -MaxEvents 50 | Where-Object { $_.LevelDisplayName -eq 'Error' }",
      expectedResults: "Root cause event identified, enabling a targeted fix (reinstall, driver update, or escalation).",
    },
    {
      title: "Running SFC and DISM to repair Windows system files",
      category: "Windows 11",
      symptoms: "Unexplained application errors, failed updates, or general system instability that doesn't match a known hardware or driver issue.",
      procedure:
        "1. Open an elevated Command Prompt. 2. Run sfc /scannow and let it complete fully. 3. If SFC reports it could not fix all issues, run DISM /Online /Cleanup-Image /RestoreHealth, which repairs the underlying component store that SFC relies on. 4. Re-run sfc /scannow afterward.",
      commands: "sfc /scannow\nDISM /Online /Cleanup-Image /RestoreHealth",
      expectedResults: "SFC reports no integrity violations after the repair sequence completes.",
    },
    {
      title: "Checking and resetting a local user account with net user / Get-LocalUser",
      category: "Account Management",
      symptoms: "Need to inspect or reset a LOCAL (non-domain) Windows account on a workstation, distinct from an AD account.",
      procedure:
        "1. Use Get-LocalUser to list local accounts and their enabled/disabled state. 2. Use net user <username> * to interactively reset a local password, or Set-LocalUser for scripted resets. 3. Confirm the account can log in locally if needed for troubleshooting.",
      commands: "Get-LocalUser\nnet user <username> *\nSet-LocalUser -Name <username> -Password (ConvertTo-SecureString \"NewPass!\" -AsPlainText -Force)",
      expectedResults: "Local account password reset and verified without touching the domain account.",
    },
    {
      title: "Diagnosing high CPU/memory with Task Manager and Get-Process",
      category: "Common Troubleshooting Procedures",
      symptoms: "Workstation is slow or unresponsive; user suspects a runaway process.",
      procedure:
        "1. Open Task Manager and sort by CPU/Memory to find the offending process. 2. Cross-check with Get-Process for exact resource usage from PowerShell. 3. If safe, end the task; if it's a known problematic service, consider Restart-Service instead of a hard kill. 4. Document the process name for pattern detection across the fleet.",
      commands: "Get-Process | Sort-Object CPU -Descending | Select-Object -First 10\ntaskkill /PID <pid> /F",
      expectedResults: "Resource usage returns to normal and the workstation becomes responsive again.",
    },
    {
      title: "Using netstat to identify suspicious or unwanted network connections",
      category: "Security",
      symptoms: "Suspected malware, unexpected outbound traffic, or a port conflict reported by a user or monitoring tool.",
      procedure:
        "1. Run netstat -ano to list active connections with owning process IDs. 2. Cross-reference suspicious remote IPs/ports against known-bad indicators. 3. Use tasklist /svc or Get-Process -Id <pid> to identify the owning application. 4. Escalate to Security if malicious activity is confirmed.",
      commands: "netstat -ano\ntasklist /svc\nGet-Process -Id <pid>",
      expectedResults: "Connection traced to a known-good or known-bad process, with appropriate remediation taken.",
    },
    {
      title: "Checking service status and dependencies with Get-Service",
      category: "Common Troubleshooting Procedures",
      symptoms: "A feature depending on a Windows service (printing, networking, updates) isn't working and the root service state is unknown.",
      procedure:
        "1. Run Get-Service <name> to check Status and StartType. 2. If Stopped and StartType is Automatic, start it with Start-Service and investigate why it stopped. 3. Check service dependencies — a stopped dependency can prevent a dependent service from starting.",
      commands: "Get-Service -Name Spooler\nStart-Service -Name Spooler\nGet-Service -Name Spooler -RequiredServices",
      expectedResults: "Target service and its dependencies report Running.",
    },
    {
      title: "Resetting an AD password and communicating it securely",
      category: "Account Management",
      symptoms: "Employee forgot their password or it expired and needs a reset by the help desk.",
      procedure:
        "1. Verify the employee's identity per the identity-verification policy before resetting. 2. Reset the password in ADUC or with Set-ADAccountPassword, and require a change at next logon. 3. Communicate the temporary password through an approved secure channel only — never by unencrypted email. 4. Confirm the employee can log in and set a new password.",
      commands: "Unlock-ADAccount -Identity <username>\nSet-ADAccountPassword -Identity <username> -Reset -NewPassword (ConvertTo-SecureString \"Temp!2024\" -AsPlainText -Force)",
      expectedResults: "Employee successfully logs in and sets a new permanent password.",
      escalationCriteria: "Escalate to Security if the reset request looks like a social-engineering attempt.",
    },
    {
      title: "Adding and removing members from a security group",
      category: "Active Directory",
      symptoms: "An employee needs (or should no longer have) access granted through group membership — shared drives, VPN, software, etc.",
      procedure:
        "1. Identify the correct group for the access being requested — check the group's description in ADUC. 2. Use Add-ADGroupMember / Remove-ADGroupMember or the ADUC Members tab. 3. Verify the change with Get-ADGroupMember. 4. Have the employee sign out/in (or gpupdate /force) to refresh their token.",
      commands: "Get-ADGroupMember -Identity \"Finance-ReadOnly\"\nAdd-ADGroupMember -Identity \"Finance-ReadOnly\" -Members <username>\nRemove-ADGroupMember -Identity \"Finance-ReadOnly\" -Members <username>",
      expectedResults: "Membership change reflected immediately in Get-ADGroupMember output and takes effect after the employee's token refreshes.",
    },
    {
      title: "Checking Entra ID sign-in logs for failed authentication attempts",
      category: "Entra ID",
      symptoms: "User reports they can't sign in, or Security asks IT to investigate suspicious sign-in activity.",
      procedure:
        "1. Open the employee's record and review the Sign-in activity tab. 2. Identify failure reasons (bad password, MFA not satisfied, Conditional Access block, impossible travel). 3. Cross-reference IP/location against the employee's known work locations. 4. Take action based on the cause — reset password, re-register MFA, or escalate a suspicious sign-in to Security.",
      expectedResults: "Root cause of the failed sign-in identified and remediated appropriately.",
    },
    {
      title: "Reviewing and relinking a Group Policy Object",
      category: "Active Directory",
      symptoms: "Policy settings (password policy, drive maps, printer deployment) aren't reaching the expected set of computers/users.",
      procedure:
        "1. Open Group Policy Management and confirm the GPO is linked to the correct OU. 2. Check link order and any Block Inheritance / Enforced settings on parent OUs. 3. Run gpresult /r on an affected computer to confirm which GPOs actually apply. 4. Relink or reorder as needed and re-test.",
      commands: "gpupdate /force\ngpresult /r",
      expectedResults: "The intended GPO appears as Applied in gpresult on target computers.",
    },
    {
      title: "Rotating a device's BitLocker recovery key after a support incident",
      category: "Security",
      symptoms: "Best-practice follow-up after any incident where a BitLocker recovery key was disclosed to a technician or employee.",
      procedure:
        "1. In Intune, select the device and choose Rotate BitLocker Keys. 2. Confirm the new key is backed up to Entra ID / Intune. 3. Verify on next device check-in that the recovery key on file has changed.",
      expectedResults: "A new, unique recovery key is generated and the old one is invalidated.",
    },
    {
      title: "Troubleshooting a docking station that won't detect external monitors",
      category: "Hardware",
      symptoms: "Laptop docks normally (charges, keyboard/mouse work) but one or both external monitors stay blank.",
      procedure:
        "1. Check Device Manager for a flagged display adapter or dock driver. 2. Update or reinstall the docking station driver from the manufacturer. 3. Confirm display cables are seated in the correct dock ports (some docks have dedicated DisplayPort vs HDMI limits). 4. Test with a single monitor at a time to isolate a bad cable/port vs. a driver issue.",
      expectedResults: "Both external monitors are detected and display correctly through the dock.",
    },
    {
      title: "Escalation criteria overview for Tier 1 help desk technicians",
      category: "Common Troubleshooting Procedures",
      symptoms: "General reference — when a Tier 1 technician should hand a ticket to Tier 2 / Network Services / Security rather than continue troubleshooting.",
      procedure:
        "Escalate when: the issue affects multiple users/sites simultaneously; a fix requires server-side or domain-controller-level changes; the issue has security implications (suspicious sign-in, malware, data exposure); or the ticket has been open past 2x its SLA without a clear root cause.",
      expectedResults: "N/A — reference article.",
    },
  ];

  // Additional hand-written reference articles, at the same depth as the articles
  // above (prerequisites/commands/alternatives/escalation criteria, not a lighter
  // template) -- a real IT department's KB documents far more than what this
  // simulator deeply models state for, so some of these are general Windows/M365
  // reference material; two (domain join/removal, firewall rules) specifically
  // ground themselves in this simulator's actual interactive actions.
  const moreArticles: typeof kbArticles = [
    {
      title: "Clearing a corrupted Microsoft Store cache",
      category: "Windows 11",
      symptoms: "Microsoft Store won't open, or apps fail to install/update with a generic error code.",
      prerequisites: "None — wsreset.exe does not require elevation.",
      procedure:
        "1. Close the Microsoft Store if it's open. 2. Press Win+R and run wsreset.exe; a blank window opens and closes automatically after a few seconds — this is expected, not a hang. 3. The Store relaunches automatically when done. 4. If the issue persists, re-register the Store package via PowerShell. 5. Confirm the employee can browse and install an app.",
      commands: "wsreset.exe\nGet-AppxPackage -AllUsers Microsoft.WindowsStore | Reset-AppxPackage",
      expectedResults: "Microsoft Store opens normally and app installs/updates complete without error.",
      alternatives: "If re-registering doesn't help, test from a new local user profile to rule out profile-specific corruption.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if the error code indicates a licensing/activation issue rather than a cache problem.",
    },
    {
      title: "Resetting the TCP/IP stack with netsh",
      category: "Networking",
      symptoms: "Persistent connectivity issues (intermittent drops, DHCP failures) that survive an adapter re-enable and DNS flush, across multiple networks.",
      prerequisites: "Local administrator rights; a restart after running the reset.",
      procedure:
        "1. Open Command Prompt as Administrator. 2. Run netsh int ip reset to reset the TCP/IP stack to its default state. 3. Run netsh winsock reset to reset the Winsock catalog. 4. Restart the device. 5. Re-verify connectivity with ipconfig /all and Test-NetConnection.",
      commands: "netsh int ip reset\nnetsh winsock reset\nipconfig /all\nTest-NetConnection 10.10.0.1",
      expectedResults: "The adapter obtains a valid IP configuration and sustains a connection without dropping.",
      alternatives: "If the problem is isolated to one application rather than all network traffic, suspect a corrupted Winsock LSP installed by that application, not the whole stack.",
      escalationCriteria: "Escalate to Network Services if the same symptom follows the user to a different, known-good device on the same network.",
    },
    {
      title: "Updating a graphics driver safely",
      category: "Hardware",
      symptoms: "Flickering, rendering artifacts, incorrect resolution, or application crashes referencing the GPU; Device Manager shows a warning icon on the display adapter.",
      prerequisites: "The exact GPU model and manufacturer (Device Manager > Display adapters).",
      procedure:
        "1. Open Device Manager > Display adapters and note the exact model. 2. Download the latest driver directly from the manufacturer's site, not a generic third-party updater. 3. Uninstall the current driver, checking \"Delete the driver software for this device\" if a clean install is needed. 4. Restart, then run the downloaded installer. 5. Confirm Device Manager shows no warning and the display renders correctly.",
      expectedResults: "Device Manager shows no warning icon on the adapter and the reported visual issue no longer reproduces.",
      alternatives: "If artifacts persist after a clean reinstall, suspect failing GPU hardware rather than software.",
      escalationCriteria: "Escalate to Asset Management for hardware replacement if the issue reproduces on a freshly installed driver.",
    },
    {
      title: "Joining a computer to the domain",
      category: "Networking",
      symptoms: "A new or re-imaged workstation shows as not domain-joined; domain accounts can't authenticate on it locally.",
      prerequisites: "Device Join permission (IT-Helpdesk-L1 or higher) in Intune; the device must already have an Intune record.",
      procedure:
        "1. Open the Intune Admin Center and locate the device. 2. Confirm Device Detail shows Domain joined: No. 3. Click \"Join Domain.\" 4. Confirm the field flips to Yes and verify with the employee that they can authenticate with their domain account.",
      expectedResults: "Device Detail shows Domain joined: Yes, and the employee can log on with their AD credentials.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if the device doesn't stay joined — that points to a broken machine account password, not a one-time join failure.",
    },
    {
      title: "Removing a computer from the domain",
      category: "Networking",
      symptoms: "A workstation is being retired, repurposed off the corporate network, or rebuilt, and shouldn't retain domain trust in the meantime.",
      prerequisites: "Device Join permission in Intune; confirm no open ticket on this device still requires domain connectivity.",
      procedure:
        "1. Open the Intune Admin Center and locate the device. 2. Click \"Remove from Domain.\" 3. Confirm Device Detail now shows Domain joined: No. 4. Domain accounts will correctly be rejected on this device — that \"trust relationship\" failure is expected until it's rejoined, not a bug.",
      expectedResults: "Device Detail shows Domain joined: No; domain logins are rejected until the device is rejoined.",
      escalationCriteria: "N/A — this is a deliberate action. Pair with the asset retirement workflow if the device is leaving the fleet permanently.",
    },
    {
      title: "Mapping a network drive manually via net use",
      category: "Networking",
      symptoms: "An employee needs access to a shared location that isn't already mapped, e.g. a newly provisioned department share.",
      prerequisites: "Confirm the employee's security group membership grants access to the target share before mapping it.",
      procedure:
        "1. Verify group membership with Get-ADGroupMember against the relevant security group. 2. From Command Prompt, run net use <drive letter>: \\\\<server>\\<share> (add /persistent:yes if it should survive reboots). 3. Confirm the drive appears and the employee can browse it.",
      commands: `net use Z: \\\\${srv("FS01")}\\Finance /persistent:yes\nnet use`,
      expectedResults: "net use lists the new mapping, and the employee can browse the share in File Explorer.",
      alternatives: "If access is denied, the fix is group membership, not the mapping syntax — verify with Get-ADGroupMember before retrying.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if the share itself is unreachable server-side rather than a permissions issue.",
    },
    {
      title: "Diagnosing slow Wi-Fi roaming between access points",
      category: "Networking",
      symptoms: "A mobile device experiences brief drops or slowdowns while the employee moves between floors or buildings.",
      procedure:
        "1. Check Get-NetAdapter for the wireless adapter's current status and signal. 2. If the adapter is pinned to a specific band (2.4GHz vs 5GHz), confirm band steering isn't forcing a slow roam. 3. Test with only that adapter's driver updated to the latest version before escalating.",
      commands: "Get-NetAdapter -Name \"Wi-Fi\"\nGet-NetIPConfiguration",
      expectedResults: "The device maintains a stable connection while moving between access points with no manual re-association required.",
      alternatives: "A driver update (see \"Updating a graphics driver safely\" for the general pattern, applied to the Wi-Fi adapter instead) often resolves roaming issues tied to a specific chipset.",
      escalationCriteria: "Escalate to Network Services if multiple devices in the same physical area report the same symptom — that's a coverage/AP issue, not a single device fault.",
    },
    {
      title: "Installing a trusted root certificate for an internal application",
      category: "Security",
      symptoms: `A browser or application shows "certificate not trusted" when accessing an internal ${org().shortName} application using an internally-issued certificate.`,
      prerequisites: "The correct internal root CA certificate file, obtained from IT Security.",
      procedure:
        "1. Confirm the warning references the internal CA, not a legitimately expired or misconfigured server-side certificate. 2. Open the certificate file and select \"Install Certificate.\" 3. Choose \"Local Machine\" (requires admin rights) and place it in \"Trusted Root Certification Authorities.\" 4. Restart the browser and re-test.",
      commands: "certutil -addstore \"Root\" <path-to-cert>",
      expectedResults: "The browser/application loads the internal site without a certificate warning.",
      alternatives: "If needed fleet-wide, request the certificate be pushed via Intune/Group Policy instead of installed manually per device.",
      escalationCriteria: "Escalate to IT Security if the certificate itself appears expired or improperly issued, rather than simply untrusted on this one device.",
    },
    {
      title: "Configuring Windows Firewall rules for a line-of-business app",
      category: "Security",
      symptoms: "An application can't communicate over the network despite the device having general connectivity — usually because its required port is blocked by an inbound rule.",
      prerequisites: "The application's required port and protocol (confirm with the vendor or application owner).",
      procedure:
        "1. Connect to the device (Connect-Computer <hostname>, or open a Remote Desktop session and use its \"Windows Defender Firewall\" tab). 2. Review existing rules with Get-NetFirewallRule and check for a conflicting block rule on the required port. 3. If a block rule is the cause, disable it with Disable-NetFirewallRule -DisplayName \"<rule name>\" rather than deleting it, preserving the audit trail. 4. If no allow rule exists at all, create one with New-NetFirewallRule. 5. Re-test the application's connectivity.",
      commands:
        "Get-NetFirewallRule\nDisable-NetFirewallRule -DisplayName \"<rule name>\"\nNew-NetFirewallRule -DisplayName \"<name>\" -Direction Inbound -Action Allow -Protocol TCP -LocalPort <port>",
      expectedResults: "Get-NetFirewallRule shows the corrected rule state and the application connects successfully.",
      alternatives: "The same changes can be made from Remote Desktop's \"Windows Defender Firewall\" tab without the terminal.",
      escalationCriteria: "Escalate to IT Security before disabling or creating a rule on a shared/multi-user device — firewall changes there affect every user.",
    },
    {
      title: "Resolving a frozen Remote Desktop session",
      category: "Remote Support",
      symptoms: "A technician's Remote Desktop session to an employee's workstation stops responding to input.",
      procedure:
        "1. Disconnect the session cleanly rather than force-closing the window. 2. Reconnect — most freezes are a transient network hiccup, not a crashed remote machine. 3. If reconnecting also hangs, check the device's online status in Intune before assuming the session is at fault. 4. If the device shows online but sessions keep freezing, restart it.",
      commands: "Restart-Computer -ComputerName <hostname>",
      expectedResults: "A fresh session connects normally and responds to input.",
      alternatives: "If restart doesn't help and the device still shows online, suspect the technician's own network path — test against a second device.",
      escalationCriteria: "Escalate if the device goes offline after the restart and doesn't come back — that's a hardware/connectivity issue, not a session issue.",
    },
    {
      title: "Troubleshooting a webcam that isn't detected in Teams",
      category: "Hardware",
      symptoms: "Teams reports \"no camera found\" even though the device has a built-in or USB webcam.",
      procedure:
        "1. Confirm the camera shows with no warning icon in Device Manager > Cameras. 2. Confirm Teams has camera access under Windows Settings > Privacy > Camera. 3. Close and reopen Teams after confirming the permission. 4. If still undetected, reinstall the driver (uninstall in Device Manager, then restart to let Windows redetect it).",
      expectedResults: "The camera appears and previews correctly in Teams' device settings.",
      alternatives: "For a USB webcam, try a different port before assuming a driver problem — some front-panel ports are wired through a hub that doesn't negotiate video bandwidth correctly.",
      escalationCriteria: "Escalate to Asset Management for hardware replacement if the camera doesn't appear in Device Manager at all.",
    },
    {
      title: "Clearing stuck Windows Update downloads",
      category: "Windows 11",
      symptoms: "Windows Update shows a download stuck at a fixed percentage, or repeatedly fails with a generic error.",
      prerequisites: "Local administrator rights.",
      procedure:
        "1. Stop the Windows Update service. 2. Clear the SoftwareDistribution download cache. 3. Restart the Windows Update service. 4. Re-check for updates.",
      commands: "Stop-Service -Name wuauserv\nRemove-Item \"C:\\Windows\\SoftwareDistribution\\Download\\*\" -Recurse -Force\nStart-Service -Name wuauserv",
      expectedResults: "Windows Update successfully downloads and installs the pending update on the next check.",
      alternatives: "If this recurs repeatedly, run the built-in Windows Update troubleshooter instead of clearing the cache manually each time.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if the same update fails across multiple unrelated devices — likely a packaging issue with that update, not a per-device fault.",
    },
    {
      title: "Re-pairing a Bluetooth keyboard or mouse",
      category: "Hardware",
      symptoms: "A previously working Bluetooth peripheral stops responding, or won't reconnect after the device wakes from sleep.",
      procedure:
        "1. Remove the existing pairing under Settings > Bluetooth & devices. 2. Put the peripheral into pairing mode. 3. Re-add it from Windows Settings. 4. Confirm it reconnects reliably, including after a sleep/wake cycle.",
      expectedResults: "The peripheral reconnects automatically on wake and responds to input without re-pairing.",
      alternatives: "If it disconnects specifically on wake, update the Bluetooth adapter driver — a known issue class with some adapter chipsets' power management.",
      escalationCriteria: "Escalate to Asset Management for a replacement peripheral if re-pairing only resolves it temporarily and it recurs within days.",
    },
    {
      title: "Diagnosing a workstation that won't wake from sleep",
      category: "Hardware",
      symptoms: "Pressing a key or moving the mouse doesn't wake the device from sleep; a hard power cycle is required.",
      procedure:
        "1. Confirm in Power Options that the mouse/keyboard are allowed to wake the computer. 2. Check each peripheral's Power Management tab in Device Manager. 3. Test waking with only a minimal set of peripherals connected if a specific USB device is suspected. 4. Update chipset/USB drivers if the issue is isolated to one device model.",
      commands: "powercfg /lastwake\npowercfg /devicequery wake_armed",
      expectedResults: "The device wakes reliably from sleep via keyboard/mouse input.",
      alternatives: "If powercfg /lastwake points to a scheduled task or network adapter rather than user input, the device may be waking unexpectedly rather than failing to wake — a different root cause (wake timers).",
      escalationCriteria: "Escalate to Asset Management if the issue persists after driver updates — likely failing power/sleep-state hardware.",
    },
    {
      title: "Fixing a scanner that isn't detected by Windows",
      category: "Hardware",
      symptoms: "A USB or network scanner doesn't appear in scanning software.",
      procedure:
        "1. Confirm the scanner is powered on and, if network-attached, reachable. 2. Check Device Manager (USB scanners) for a warning icon under Imaging devices. 3. Reinstall the scanner's driver/software package from the manufacturer. 4. For network scanners, confirm it's on the same subnet or correctly addressed in the scanning software.",
      commands: "Test-Connection <scanner-ip>",
      expectedResults: "The scanner appears in the scanning software's device list and completes a test scan.",
      alternatives: "If multiple scanners of the same model fail identically, suspect a software/driver packaging issue rather than individual hardware failures.",
      escalationCriteria: "Escalate to Asset Management for hardware replacement if the device isn't recognized by any software after a driver reinstall.",
    },
    {
      title: "Resolving a OneDrive sync conflict",
      category: "Microsoft 365",
      symptoms: "A file shows a \"(1)\" suffix in OneDrive, or the employee reports seeing duplicate copies of the same document.",
      procedure:
        "1. Confirm OneDrive sync is currently running, not paused or in an error state. 2. Identify the two conflicting versions by modification time. 3. Open each to confirm which has the intended, most recent changes. 4. Keep the correct version, merge in any missing content, and delete the duplicate. 5. Confirm no further conflict copies appear after a sync cycle.",
      expectedResults: "Only one current version of the file remains, and sync status shows up to date.",
      alternatives: "If conflicts recur frequently for one employee, the same file is usually being edited from two devices at once without closing it on the first — a workflow issue, not a OneDrive defect.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if sync itself is failing (not just producing conflicts) — check the OneDrive status icon for an error state first.",
    },
    {
      title: "Troubleshooting Teams audio/video call quality issues",
      category: "Microsoft 365",
      symptoms: "Choppy audio, frozen video, or repeated \"Teams is having network trouble\" banners during calls.",
      procedure:
        "1. Prefer wired Ethernet over Wi-Fi for calls, and confirm basic connectivity with Test-NetConnection. 2. Check Teams' built-in call health stats during or after a call. 3. Close bandwidth-heavy background applications. 4. If on Wi-Fi, test on wired Ethernet to isolate whether the wireless connection is the cause.",
      commands: "Test-NetConnection -ComputerName teams.microsoft.com -Port 443",
      expectedResults: "Calls complete without dropped audio/video, and Teams' call health stats show no significant packet loss.",
      alternatives: "If the issue is specific to one conference room or building area, it points to local network congestion rather than the individual device.",
      escalationCriteria: "Escalate to Network Services if wired Ethernet shows the same quality issue as Wi-Fi — this rules out the wireless adapter as the cause.",
    },
    {
      title: "Recovering a deleted file from OneDrive/SharePoint version history",
      category: "Microsoft 365",
      symptoms: "An employee accidentally deleted or overwrote a file and needs a prior version restored.",
      procedure:
        "1. For a deleted file, check the Recycle Bin first (recoverable for up to 93 days by default). 2. For an overwritten file, use Version History on the file to view and restore a prior version. 3. Confirm the restored content with the employee before considering the ticket resolved.",
      expectedResults: "The employee confirms the restored file matches the content they expected.",
      alternatives: "If the Recycle Bin has already been purged, check the SharePoint site collection's second-stage recycle bin, or escalate for a tenant-level backup restore.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if the retention window has passed and the file isn't in any recycle bin.",
    },
    {
      title: "Configuring out-of-office replies on behalf of a user",
      category: "Microsoft 365",
      symptoms: "An employee is unexpectedly out (e.g. medical leave) and needs IT to configure their automatic reply on their behalf.",
      prerequisites: `Written authorization from the employee's manager or HR, per ${org().shortName}'s acceptable use policy — never on a verbal request alone.`,
      procedure:
        "1. Confirm written authorization is attached to the ticket. 2. Access the mailbox via the admin center, not the employee's own cached credentials. 3. Set the automatic reply using the exact message content provided by the requester. 4. Document in the ticket who authorized the change and the exact text used.",
      expectedResults: "The automatic reply is active and matches the authorized text exactly.",
      alternatives: "None — this is a policy-sensitive action with a fixed required procedure.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 or HR immediately if authorization is missing or ambiguous — do not proceed without it.",
    },
    {
      title: "Resolving a low disk space warning",
      category: "Windows 11",
      symptoms: "Windows displays a persistent \"Low disk space\" notification; the system drive shows under 10% free space.",
      procedure:
        "1. Open Settings > System > Storage to identify the largest space consumers. 2. Run Disk Cleanup, including \"Clean up system files,\" to remove old Windows Update files and temp data. 3. Empty the Recycle Bin. 4. If OneDrive is enabled, check for large local-only copies of shared folders and consider Files On-Demand. 5. Confirm free space returns above a safe threshold (15-20%).",
      commands: "cleanmgr /sageset:1\nGet-PSDrive C",
      expectedResults: "Free space on the system drive returns above 15-20%, and the warning no longer appears.",
      alternatives: "If cleanup only recovers a small amount of space, the device may need a storage upgrade — check the asset's provisioned storage against the employee's role.",
      escalationCriteria: "Escalate to Asset Management if the drive is consistently near-full even after cleanup.",
    },
    {
      title: "Resolving \"This app can't run on your PC\" errors",
      category: "Software",
      symptoms: "Installing or running an application produces \"This app can't run on your PC\" or a similar architecture-mismatch message.",
      procedure:
        "1. Confirm whether the installer is 32-bit or 64-bit. 2. Confirm the device's OS architecture with systeminfo. 3. Download the matching-architecture installer — most modern software defaults to 64-bit, but some legacy line-of-business tools still require 32-bit. 4. Re-run the correct installer.",
      commands: "systeminfo",
      expectedResults: "The application installs and launches without an architecture error.",
      alternatives: "If the application has no 64-bit build and the device is ARM64, it likely can't run on that device at all — escalate for a compatible replacement device rather than continuing to troubleshoot the install.",
      escalationCriteria: "Escalate to IT-Helpdesk-L2 if the correct-architecture installer still fails — likely a missing runtime dependency (.NET, Visual C++ Redistributable) rather than an architecture issue.",
    },
  ];

  let articleSeq = 0;
  for (const a of [...kbArticles, ...moreArticles]) {
    articleSeq += 1;
    await prisma.knowledgeArticle.create({
      data: {
        articleId: `KB${String(articleSeq).padStart(4, "0")}`,
        title: a.title,
        category: a.category,
        symptoms: a.symptoms,
        prerequisites: a.prerequisites,
        procedure: a.procedure,
        commands: a.commands,
        expectedResults: a.expectedResults,
        alternatives: a.alternatives,
        escalationCriteria: a.escalationCriteria,
      },
    });
  }
  console.log(`Created ${kbArticles.length + moreArticles.length} knowledge base articles.`);
  // Bring them up to date with the maintained catalog (one article per scenario, plus the rewrites).
  const kbSync = await ensureKnowledgeBase();
  console.log(`Knowledge Base: ${kbSync.created.length} maintained article(s) added, ${kbSync.updated.length} updated.`);

  // ───────────────────────────── Training scenarios ─────────────────────────────
  // Linked to real seeded tickets (found by resolutionCheck prefix, not hardcoded
  // numbers) so a training attempt has a genuine ticket to diagnose and resolve.
  console.log("Seeding training scenarios...");
  const lockoutTicketForTraining = await prisma.ticket.findFirst({ where: { resolutionCheck: { startsWith: "account_unlocked:" } } });
  const dnsTicketForTraining = await prisma.ticket.findFirst({ where: { resolutionCheck: { startsWith: "dns_correct:" } } });
  const spoolerTicketForTraining = await prisma.ticket.findFirst({ where: { resolutionCheck: { startsWith: "service_running:" } } });

  await prisma.trainingScenario.createMany({
    data: [
      {
        title: "Account Lockout Triage",
        mode: "GUIDED",
        description: "Walk through diagnosing and resolving an AD account lockout end-to-end.",
        difficulty: 1,
        relatedTicketId: lockoutTicketForTraining?.id,
      },
      {
        title: "Silent DNS Misconfiguration",
        mode: "INDEPENDENT",
        description: "A workstation has partial connectivity with no hints about the cause — find and fix it.",
        difficulty: 2,
        relatedTicketId: dnsTicketForTraining?.id,
      },
      {
        title: "Print Spooler Outage",
        mode: "CHALLENGE",
        description: "A printer stops accepting jobs with a misleading error status — diagnose and restart the real cause.",
        difficulty: 3,
        relatedTicketId: spoolerTicketForTraining?.id,
      },
    ],
  });

  // ───────────────────────────── Compute real Intune compliance ─────────────────────────────
  // Rather than hand-labeling complianceStatus per device, run every device through the
  // same policy-evaluation engine the "Sync device" button uses, so seeded compliance
  // states are provably consistent with the actual device fields and ConfigurationPolicy
  // assignments — not just a cosmetic label.
  console.log("Computing Intune compliance for all devices against assigned policies...");
  const allDeviceIds = (await prisma.device.findMany({ select: { id: true } })).map((d) => d.id);
  let compliantCount = 0;
  let noncompliantCount = 0;
  for (const deviceId of allDeviceIds) {
    const { compliant } = await evaluateDeviceCompliance(deviceId);
    await prisma.device.update({ where: { id: deviceId }, data: { complianceStatus: compliant ? "COMPLIANT" : "NONCOMPLIANT" } });
    if (compliant) compliantCount++;
    else noncompliantCount++;
  }
  // The "missing from Intune" scenario device should read NOT_EVALUATED, not computed —
  // it's not enrolled, so Intune has no compliance data for it at all (matches real behavior).
  await prisma.device.update({ where: { id: missingIntuneSlot.deviceId }, data: { complianceStatus: "NOT_EVALUATED" } });
  console.log(`Computed compliance: ${compliantCount} compliant, ${noncompliantCount} noncompliant (1 left NOT_EVALUATED — unenrolled device).`);

  // ───────────────────────────── Audit bootstrap entry ─────────────────────────────
  await prisma.auditEvent.create({
    data: {
      actorId: operatorAdmin.id,
      actorName: operatorAdmin.displayName,
      action: "SYSTEM_SEED",
      targetType: "Organization",
      details: "Initial fictional organization data loaded by prisma/seed.ts",
    },
  });

  // Optional demo self-service portal login (EMPLOYEE role). Created only when
  // MRTA_DEMO_EMPLOYEE_PASSWORD is set in the local, gitignored .env — never a default
  // password in source. The account is the first active non-IT employee (by username)
  // who has an assigned laptop, so the portal has devices to show.
  const demoPortalPassword = process.env.MRTA_DEMO_EMPLOYEE_PASSWORD?.trim();
  if (demoPortalPassword) {
    const demo = await prisma.employee.findFirst({
      where: { employmentStatus: "ACTIVE", adEnabled: true, adLockedOut: false, department: { name: { not: "Information Technology" } }, devices: { some: { deviceType: "WINDOWS_LAPTOP", retired: false } } },
      orderBy: { username: "asc" },
    });
    if (demo) {
      await prisma.operator.create({ data: { username: demo.username, displayName: demo.displayName, role: "EMPLOYEE", employeeId: demo.id, passwordHash: await bcrypt.hash(demoPortalPassword, 10) } });
      console.log(`Demo portal login created for employee ${demo.username} (password from MRTA_DEMO_EMPLOYEE_PASSWORD).`);
    }
  }

  // Staff logins are real employees (AD account, groups, Entra, license, enrolled laptop),
  // then every SKU's capacity covers the whole organisation. Neither uses randomness.
  for (const r of await ensureStaffIdentities()) if (r.error) console.warn(`Staff identity for ${r.username} not completed: ${r.error}`);
  await ensureLicenseCapacity(prisma);

  // No simulation session is seeded: the first sign-in shows the workload picker, and
  // starting a session archives these pre-session tickets and deals a fresh workload.

  console.log("Seed complete.");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
