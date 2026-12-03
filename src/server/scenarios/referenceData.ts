import { prisma } from "@/lib/prisma";
import type { Prisma, PrismaClient } from "@prisma/client";
import { perOrg, srv } from "@/lib/org";

/**
 * Reference data the scenario engine depends on: the approved software catalog and
 * the file shares on the file server with their AGDLP permission groups. Upserted
 * idempotently (by unique name) from both the seed script and server startup, so an
 * existing database gains them without a reseed and nothing is duplicated.
 */

type Db = PrismaClient | Prisma.TransactionClient;

/** Built per organization: the line-of-business app carries the organization's name. */
export const softwareCatalog = perOrg((o) => [
  { name: "Adobe Acrobat Reader DC", publisher: "Adobe", version: "24.002", description: "PDF viewer for reading and signing documents." },
  { name: "Google Chrome", publisher: "Google", version: "128.0.6613", description: "Managed enterprise web browser." },
  { name: "Zoom Workplace", publisher: "Zoom", version: "6.1.9", description: "Video meetings client." },
  { name: "Slack", publisher: "Slack Technologies", version: "4.39.95", description: "Team messaging client." },
  { name: "7-Zip", publisher: "Igor Pavlov", version: "24.07", description: "File archiver." },
  { name: "Notepad++", publisher: "Notepad++ Team", version: "8.6.9", description: "Text and code editor." },
  { name: "Microsoft Power BI Desktop", publisher: "Microsoft", version: "2.132", description: "Report authoring for Power BI." },
  { name: "Microsoft 365 Apps for Enterprise", publisher: "Microsoft", version: "16.0.17029", description: "Word, Excel, PowerPoint, Outlook." },
  { name: `${o.shortName} Billing Client`, publisher: o.shortName, version: "3.4.2", description: "Line-of-business billing terminal software.", formerNames: [`${o.shortName} Fare Collection Client`] },
  { name: "Microsoft Visio Plan 2", publisher: "Microsoft", version: "16.0.17029", description: "Diagramming. Requires a Visio Plan 2 license.", requiredLicenseSku: "Visio Plan 2" },
  { name: "Adobe Creative Cloud", publisher: "Adobe", version: "6.3.0", description: "Design suite. Requires approval via the Software-AdobeCC group.", requiredGroupName: "Software-AdobeCC" },
  { name: "Microsoft Project Professional", publisher: "Microsoft", version: "16.0.17029", description: "Project scheduling. Requires approval via the Software-VisioProject group.", requiredGroupName: "Software-VisioProject" },
  { name: "Autodesk AutoCAD LT", publisher: "Autodesk", version: "2025", description: "Not packaged for Intune — install requests must be escalated to Procurement.", availableInIntune: false },
]);

/** Each share gets FS-<Name>-Read and FS-<Name>-Modify groups; the owning department's
 * group is nested inside the Modify group, so department staff have Modify by default. */
export const FILE_SHARES: readonly {
  name: string;
  department: string | null;
  modifyNested?: readonly string[];
  readNested: readonly string[];
  deny: boolean;
  description: string;
  /** Department whose director/manager owns the share (approves access requests). */
  ownerDepartment: string | null;
  /** Drive letter the department drive-map GPO gives members (targeted to the Modify/Read groups). */
  letter?: string;
}[] = [
  { name: "Finance", department: "Dept-Finance", readNested: ["Finance-ReadOnly"], deny: false, description: "Budgets, payables and payroll working files.", ownerDepartment: "Finance" },
  { name: "Operations", department: "Dept-Operations", readNested: [], deny: false, description: "Service planning and operations reports.", ownerDepartment: "Operations", letter: "O:" },
  { name: "HumanResources", department: "Dept-HumanResources", readNested: [], deny: true, description: "Personnel files (restricted).", ownerDepartment: "Human Resources", letter: "R:" },
  { name: "Legal", department: "Dept-LegalCompliance", readNested: [], deny: true, description: "Contracts and compliance records (restricted).", ownerDepartment: "Legal and Compliance", letter: "L:" },
  { name: "Procurement", department: "Dept-Procurement", readNested: [], deny: false, description: "Purchase orders and vendor quotes.", ownerDepartment: "Procurement", letter: "P:" },
  { name: "Transportation", department: "Dept-Transportation", readNested: [], deny: false, description: "Delivery routes and fleet schedules.", ownerDepartment: "Transportation", letter: "T:" },
  { name: "IT", department: null, modifyNested: ["IT-Helpdesk-L1", "IT-Helpdesk-L2", "IT-SystemAdmins", "IT-NetworkEngineers", "IT-SecurityAnalysts"], readNested: [], deny: false, description: "IT runbooks, installers and team documents.", ownerDepartment: "Information Technology", letter: "I:" },
  // Everyone can work here; there is no owner, so access requests go to administrative review.
  // All-Employees is a distribution list (it can't hold permissions), so the department
  // and IT security groups are nested instead.
  { name: "Public", department: null, modifyNested: ["Dept-CustomerService", "Dept-FieldSupport", "Dept-Finance", "Dept-HeadquartersExecutive", "Dept-HumanResources", "Dept-LegalCompliance", "Dept-NetworkServices", "Dept-Operations", "Dept-Procurement", "Dept-Transportation", "IT-Helpdesk-L1", "IT-Helpdesk-L2", "IT-SystemAdmins", "IT-NetworkEngineers", "IT-SecurityAnalysts"], readNested: [], deny: false, description: "Organization-wide shared space.", ownerDepartment: null, letter: "S:" },
];

/** The GPO that maps department drives (S: for everyone, the rest targeted by group). */
export const DEPARTMENT_DRIVES_GPO = "Map Network Drives - Department Shares";

const LOCAL_ROOT = "D:\\Shares";
const KB = 1024;
/** Starter content for a share the first time it exists. */
function starterContent(share: string): { path: string; folder?: boolean; size?: number; text?: string; inherit?: boolean }[] {
  const common = [
    { path: "Reports", folder: true },
    { path: "Archive", folder: true },
    { path: "Templates", folder: true },
    { path: "README.txt", text: `${share} shared drive\r\n\r\nKeep working files in Reports. Move anything older than a year to Archive.\r\nAsk the share owner before granting access to anyone outside the team.` },
    { path: "Templates/Memo template.docx", size: 48 * KB },
    { path: `Reports/${share} weekly summary.xlsx`, size: 212 * KB },
    { path: "Archive/2025", folder: true },
    { path: `Archive/2025/${share} annual review.pdf`, size: 1_800 * KB },
  ];
  if (share === "Finance") return [...common, { path: "Payroll", folder: true, inherit: false }, { path: "Payroll/Payroll register.xlsx", size: 640 * KB }, { path: "Budgets", folder: true }, { path: "Budgets/FY26 operating budget.xlsx", size: 980 * KB }];
  if (share === "HumanResources") return [...common, { path: "Personnel", folder: true }, { path: "Personnel/Org chart.vsdx", size: 320 * KB }];
  if (share === "IT") return [...common, { path: "Installers", folder: true }, { path: "Installers/Agent setup.msi", size: 64_000 * KB }, { path: "Runbooks", folder: true }, { path: "Runbooks/File server checklist.txt", text: "1. Check the Server service.\r\n2. Check free space on D:.\r\n3. Check DNS for the server name." }];
  return common;
}

/** The line-of-business apps scenarios and hints name. */
export const DISPATCH_APP = "FieldOps Dispatch";
export const REVENUE_PORTAL = "Revenue Reporting Portal";

/**
 * Names these apps had before the rebrand. Databases and environments created earlier keep the old names in their
 * data; nothing renames them. The reconciler below treats an app present under a former name as present (no
 * duplicate), and scenarios and hints use whichever name the database actually has (lobAppName).
 */
export const FORMER_APP_NAMES: Record<string, string[]> = {
  [DISPATCH_APP]: ["TransitOps Dispatch"],
  [REVENUE_PORTAL]: ["Fare Revenue Portal"],
};

/** The name a line-of-business enterprise app has in this database: the current one, or a former one still in use. */
export async function lobAppName(db: Db, current: string): Promise<string> {
  const names = [current, ...(FORMER_APP_NAMES[current] ?? [])];
  const found = await db.enterpriseApp.findMany({ where: { name: { in: names } }, select: { name: true } });
  return names.find((n) => found.some((f) => f.name === n)) ?? current;
}

/** Entra enterprise applications (SSO) and who is assigned to them by default. */
export const enterpriseApps = perOrg((o) => [
  { name: "Microsoft 365", publisher: "Microsoft", ssoMode: "OIDC", assignmentRequired: false, requireCompliantDevice: false, groups: [] as string[] },
  { name: "Workday", publisher: "Workday, Inc.", ssoMode: "SAML", assignmentRequired: true, requireCompliantDevice: false, groups: ["All-Employees"] },
  { name: "ServiceNow", publisher: "ServiceNow", ssoMode: "SAML", assignmentRequired: true, requireCompliantDevice: false, groups: ["IT-Helpdesk-L1", "IT-Helpdesk-L2", "IT-SystemAdmins"] },
  { name: DISPATCH_APP, publisher: `${o.shortName} (line-of-business)`, ssoMode: "OIDC", assignmentRequired: true, requireCompliantDevice: true, groups: ["Dept-Operations", "Dept-Transportation"], formerNames: FORMER_APP_NAMES[DISPATCH_APP] },
  { name: REVENUE_PORTAL, publisher: `${o.shortName} (line-of-business)`, ssoMode: "SAML", assignmentRequired: true, requireCompliantDevice: true, groups: ["Dept-Finance"], formerNames: FORMER_APP_NAMES[REVENUE_PORTAL] },
  { name: "Concur Expense", publisher: "SAP Concur", ssoMode: "SAML", assignmentRequired: true, requireCompliantDevice: false, groups: ["Dept-Finance", "Dept-Procurement"] },
]);

/** The file server that hosts the department shares (FS01 under the current prefix). */
export const fileServer = () => srv("FS01");
export const DENY_GROUP = "FS-Deny-Contractors";

export function uncPathFor(share: string) {
  return `\\\\${fileServer()}\\${share}`;
}

async function upsertGroup(db: Db, name: string, description: string) {
  return db.securityGroup.upsert({ where: { name }, update: {}, create: { name, type: "SECURITY", description } });
}

async function nest(db: Db, parentGroupId: string, childGroupId: string) {
  await db.nestedGroupMembership.upsert({
    where: { parentGroupId_childGroupId: { parentGroupId, childGroupId } },
    update: {},
    create: { parentGroupId, childGroupId },
  });
}

export async function ensureReferenceData(db: Db = prisma) {
  for (const app of softwareCatalog()) {
    // Present under a former name (a database from before the rebrand): leave it as it is.
    const former = ("formerNames" in app ? app.formerNames : undefined) ?? [];
    if (former.length && (await db.softwareCatalogApp.count({ where: { name: { in: former } } })) > 0) continue;
    await db.softwareCatalogApp.upsert({
      where: { name: app.name },
      update: {},
      create: {
        name: app.name,
        publisher: app.publisher,
        version: app.version,
        description: app.description,
        availableInIntune: "availableInIntune" in app ? app.availableInIntune : true,
        requiredLicenseSku: "requiredLicenseSku" in app ? app.requiredLicenseSku : null,
        requiredGroupName: "requiredGroupName" in app ? app.requiredGroupName : null,
      },
    });
  }

  for (const def of enterpriseApps()) {
    const existing = await db.enterpriseApp.findFirst({ where: { name: { in: [def.name, ...(def.formerNames ?? [])] } } });
    if (existing) continue;
    const app = await db.enterpriseApp.create({
      data: { name: def.name, publisher: def.publisher, ssoMode: def.ssoMode, assignmentRequired: def.assignmentRequired, requireCompliantDevice: def.requireCompliantDevice },
    });
    for (const groupName of def.groups) {
      const g = await db.securityGroup.findUnique({ where: { name: groupName } });
      if (g) await db.enterpriseAppAssignment.create({ data: { appId: app.id, groupId: g.id } });
    }
  }

  // Baseline directory-role holders: IT system admins hold Global Administrator, L1
  // help desk holds Helpdesk Administrator, security analysts Security Reader. Privileged
  // roles need MFA, so it is set here.
  if ((await db.entraRoleAssignment.count()) === 0) {
    for (const [groupName, roleName, limit] of [["IT-SystemAdmins", "Global Administrator", 2], ["IT-Helpdesk-L1", "Helpdesk Administrator", 3], ["IT-SecurityAnalysts", "Security Reader", 2]] as const) {
      const members = await db.groupMembership.findMany({ where: { group: { name: groupName }, employee: { employmentStatus: "ACTIVE", entraEnabled: true } }, include: { employee: true }, take: limit, orderBy: { employeeId: "asc" } });
      for (const m of members) {
        if (!m.employee.entraMfaRegistered) await db.employee.update({ where: { id: m.employeeId }, data: { entraMfaRegistered: true } });
        await db.entraRoleAssignment.create({ data: { employeeId: m.employeeId, roleName, assignedBy: "Tenant setup" } });
      }
    }
  }

  const admins = await db.securityGroup.findUnique({ where: { name: "IT-SystemAdmins" } });
  const deny = await upsertGroup(db, DENY_GROUP, "Contractor accounts explicitly denied access to restricted shares");
  const driveItems: { letter: string; path: string; group: string | null }[] = [];
  for (const def of FILE_SHARES) {
    // By stable key, so a share renamed by an administrator (or a scenario) isn't recreated.
    let share = (await db.fileShare.findUnique({ where: { key: def.name } })) ?? (await db.fileShare.findUnique({ where: { name: def.name } }));
    const created = !share;
    if (!share) share = await db.fileShare.create({ data: { key: def.name, name: def.name, server: fileServer(), uncPath: uncPathFor(def.name), description: def.description, localPath: `${LOCAL_ROOT}\\${def.name}` } });
    else if (!share.key || !share.localPath) share = await db.fileShare.update({ where: { id: share.id }, data: { key: share.key ?? def.name, localPath: share.localPath || `${LOCAL_ROOT}\\${share.name}` } });
    const read = await upsertGroup(db, `FS-${def.name}-Read`, `Read access to ${uncPathFor(def.name)}`);
    const modify = await upsertGroup(db, `FS-${def.name}-Modify`, `Modify access to ${uncPathFor(def.name)}`);
    // Nesting is only established when the share is first set up: an administrator (or a
    // scenario fault) may later remove it, and a restart must not quietly undo that.
    const firstSetup = created || (await db.shareItem.count({ where: { shareId: share.id } })) === 0;
    if (firstSetup) {
      for (const name of [def.department, ...(def.modifyNested ?? [])].filter((x): x is string => !!x)) {
        const g = await db.securityGroup.findUnique({ where: { name } });
        if (g) await nest(db, modify.id, g.id);
      }
    }
    if (def.letter) driveItems.push({ letter: def.letter, path: uncPathFor(def.name), group: def.name === "Public" ? null : `FS-${def.name}-Modify` });
    for (const nestedName of def.readNested) {
      const g = await db.securityGroup.findUnique({ where: { name: nestedName } });
      if (g) await nest(db, read.id, g.id);
    }

    const sharePerms: [string, string][] = [[read.id, "READ"], [modify.id, "CHANGE"]];
    const ntfsPerms: [string, string, string][] = [[read.id, "READ", "ALLOW"], [modify.id, "MODIFY", "ALLOW"]];
    if (admins) {
      sharePerms.push([admins.id, "FULL"]);
      ntfsPerms.push([admins.id, "FULL_CONTROL", "ALLOW"]);
    }
    if (def.deny) ntfsPerms.push([deny.id, "READ", "DENY"]);
    if (firstSetup) {
      for (const [groupId, access] of sharePerms) {
        await db.sharePermission.upsert({ where: { shareId_groupId: { shareId: share.id, groupId } }, update: {}, create: { shareId: share.id, groupId, access } });
      }
    }
    if (firstSetup) {
      for (const [groupId, access, type] of ntfsPerms) {
        await db.ntfsPermission.upsert({
          where: { shareId_groupId_type: { shareId: share.id, groupId, type } },
          update: {},
          create: { shareId: share.id, groupId, access, type },
        });
      }
      if (!share.ownerEmployeeId && def.ownerDepartment) {
        const owner = await pickOwner(db, def.ownerDepartment);
        if (owner) await db.fileShare.update({ where: { id: share.id }, data: { ownerEmployeeId: owner } });
      }
      if ((await db.shareAccessLog.count({ where: { shareId: share.id } })) === 0) await seedContent(db, share.id, def.name, modify.id, admins?.id ?? null);
    }
  }
  await ensureDepartmentDrivesGpo(db, driveItems);
}

/** The department's director (else manager, else chief), deterministically. */
async function pickOwner(db: Db, department: string) {
  const people = await db.employee.findMany({ where: { department: { name: department }, employmentStatus: "ACTIVE", adEnabled: true, deletedAt: null }, select: { id: true, jobTitle: true, username: true }, orderBy: { username: "asc" } });
  for (const re of [/Director/i, /Manager/i, /Chief|Head of/i]) {
    const hit = people.find((p) => re.test(p.jobTitle));
    if (hit) return hit.id;
  }
  return null;
}

async function seedContent(db: Db, shareId: string, shareName: string, modifyGroupId: string, adminsId: string | null) {
  const byPath = new Map<string, string>();
  const by = "Data migration";
  for (const item of starterContent(shareName)) {
    const parts = item.path.split("/");
    const name = parts.pop()!;
    const parentId = parts.length ? (byPath.get(parts.join("/")) ?? null) : null;
    const content = item.text ?? null;
    const row = await db.shareItem.create({ data: { shareId, parentId, name, isFolder: !!item.folder, content, sizeBytes: content != null ? Buffer.byteLength(content, "utf8") : (item.size ?? 0), inheritPermissions: item.inherit ?? true, createdByName: by, modifiedByName: by } });
    byPath.set(item.path, row.id);
    if (item.folder && item.inherit === false) {
      // A protected folder: inheritance off, only the team's Modify group and admins.
      await db.folderPermission.create({ data: { itemId: row.id, groupId: modifyGroupId, access: "MODIFY" } });
      if (adminsId) await db.folderPermission.create({ data: { itemId: row.id, groupId: adminsId, access: "FULL_CONTROL" } });
    }
  }
}

/** Created once with links to every department OU; administrators own it afterwards. */
async function ensureDepartmentDrivesGpo(db: Db, drives: { letter: string; path: string; group: string | null }[]) {
  if (await db.groupPolicyObject.findUnique({ where: { name: DEPARTMENT_DRIVES_GPO } })) return;
  const gpo = await db.groupPolicyObject.create({ data: { name: DEPARTMENT_DRIVES_GPO, description: "User Configuration > Preferences > Drive Maps: S: for everyone, department drives targeted to each share's Modify group.", settingsJson: JSON.stringify({ drives }) } });
  const skip = /\/(Disabled Accounts|Computers|Servers|Security Groups)$/;
  const ous = await db.organizationalUnit.findMany({ where: { parentId: null } });
  for (const ou of ous.filter((o) => !skip.test(o.path))) await db.gPOLink.create({ data: { gpoId: gpo.id, ouId: ou.id } });
}
