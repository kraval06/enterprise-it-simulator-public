/**
 * Organization migration: rename the simulated organization (name, short name, mail and AD
 * domains, computer-name prefix, Service Desk and portal names) in place.
 *
 * Nothing is recreated. Rows keep their ids, so every relationship (tickets, devices,
 * assets, licenses, groups, Intune enrollment, audit history) still points at the same
 * person or computer; only identifiers change. Three kinds of data:
 *
 *   - Structured identifiers, rewritten by rule: e-mail addresses (mail domain suffix),
 *     distinguished names (DC= components), OU paths (AD domain root), computer and server
 *     names (prefix, keeping the number), live onboarding reservations.
 *   - Current-state descriptions, where only exact old identifiers are replaced (the old
 *     names of renamed computers/servers, the domains, the organization's names): file
 *     shares, GPO drive maps, group descriptions, certificates, locations, local admin
 *     names, the line-of-business app, registry overrides, Knowledge Base procedures, and
 *     the scenario metadata of open tickets.
 *   - History, never rewritten: audit events, event logs, ticket text and comments,
 *     activity, sign-in logs, incident updates, session summaries. Open tickets whose text
 *     names an old identifier get an internal note mapping old → new.
 *
 * planMigration() is read-only (the dry run). applyMigration() re-plans inside one
 * transaction, applies, verifies (counts, password hashes, relationships, foreign keys,
 * integrity, no structured identifier left behind) and only then commits; any failure
 * rolls everything back. The CLI (scripts/org-migrate.ts) takes and verifies a backup first.
 */
import { createHash } from "node:crypto";
import type { PrismaClient, Prisma } from "@prisma/client";
import { DEFAULT_ORG, IDENTITY_FIELDS, MAX_HOSTNAME_LENGTH, dcComponents, identityProblems, type OrgConfig, type OrgIdentity } from "@/lib/org";
import { ORG_ROW_ID, identityOf, readOrganization } from "@/server/services/organizationService";

type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;

export interface FieldChange {
  model: string;
  id: string;
  field: string;
  from: string;
  to: string;
}

export interface MigrationCounts {
  employeeIdentities: number;
  emailAddresses: number;
  userPrincipalNames: number;
  distinguishedNames: number;
  organizationalUnits: number;
  directoryRecords: number;
  computerHostnames: number;
  serverNames: number;
  reservations: number;
  deviceReferences: number;
  fileShares: number;
  driveMaps: number;
  monitoredDevices: number;
  groupDescriptions: number;
  groupPolicies: number;
  certificates: number;
  locations: number;
  localAccounts: number;
  softwareRecords: number;
  registryValues: number;
  knowledgeArticles: number;
  openTicketMetadata: number;
  openTicketsNoted: number;
  totalFieldChanges: number;
}

export interface MigrationPlan {
  from: OrgConfig;
  to: OrgIdentity;
  /** Nothing would change (same identity). */
  noop: boolean;
  /** Blockers: the migration refuses to run while any exist. */
  conflicts: string[];
  /** Records left as they are (not under the old prefix/domain, or historical). */
  notMigrated: string[];
  counts: MigrationCounts;
  /** Computer/server renames, old → new. */
  hostRenames: Record<string, string>;
  changes: FieldChange[];
  /** Open tickets that will get an internal note, with the identifiers their text mentions. */
  ticketNotes: { ticketId: string; number: string; mappings: [string, string][] }[];
  /** Historical rows kept exactly as written (for the preview). */
  historyKept: Record<string, number>;
}

export class MigrationError extends Error {}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lower = (s: string) => s.toLowerCase();

// ── identifier rules ─────────────────────────────────────────────────────────────────────

/** "MRTA-LT0148" under old prefix MRTA → "NST-LT0148"; null when not under the old prefix. */
export function renameHost(host: string, from: OrgIdentity, to: OrgIdentity): string | null {
  const m = new RegExp(`^${esc(from.hostnamePrefix)}-(.+)$`, "i").exec(host);
  return m ? `${to.hostnamePrefix}-${m[1]}` : null;
}

export function renameEmail(email: string, from: OrgIdentity, to: OrgIdentity): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0 || lower(email.slice(at + 1)) !== lower(from.emailDomain)) return null;
  return `${email.slice(0, at)}@${to.emailDomain}`;
}

export function renameDn(dn: string, from: OrgIdentity, to: OrgIdentity): string | null {
  const old = dcComponents(from.adDomain);
  if (!lower(dn).endsWith(lower(old))) return null;
  return dn.slice(0, dn.length - old.length) + dcComponents(to.adDomain);
}

export function renameOuPath(path: string, from: OrgIdentity, to: OrgIdentity): string | null {
  if (lower(path) === lower(from.adDomain)) return to.adDomain;
  if (lower(path).startsWith(`${lower(from.adDomain)}/`)) return to.adDomain + path.slice(from.adDomain.length);
  return null;
}

/**
 * Exact replacements for current-state text: each renamed computer/server name (any case,
 * whole token), the domains, the DN suffix, the names, and other prefixed names (VPN profile,
 * Wi-Fi, image). Asset tags (<prefix>-AST-n) are never touched: they're printed on hardware.
 */
export function identifierReplacer(from: OrgIdentity, to: OrgIdentity, hostRenames: Record<string, string>) {
  // One left-to-right pass over the text with every rule as an alternative, in priority
  // order. Replaced text is never scanned again, so a new value can't be re-matched by a
  // later rule (e.g. when the new AD domain contains the old mail domain).
  type Rule = { src: string; flags: "i" | ""; to: (m: string) => string };
  const rules: Rule[] = [];
  const keepCase = (src: string, out: string) => (src === src.toLowerCase() ? out.toLowerCase() : out);
  const hosts = Object.keys(hostRenames).sort((a, b) => b.length - a.length);
  if (hosts.length) rules.push({ src: `(?<![A-Za-z0-9-])(?:${hosts.map(esc).join("|")})(?![A-Za-z0-9-])`, flags: "i", to: (m) => keepCase(m, hostRenames[m.toUpperCase()] ?? m) });
  if (lower(from.hostnamePrefix) !== lower(to.hostnamePrefix)) {
    // Other prefixed names (MRTA-VPN, MRTA-Corp, MRTA-W11-…), but never asset tags.
    rules.push({ src: `(?<![A-Za-z0-9-])${esc(from.hostnamePrefix)}-(?!AST-\\d)(?=[A-Za-z0-9])`, flags: "i", to: (m) => keepCase(m, `${to.hostnamePrefix}-`) });
  }
  if (lower(from.adDomain) !== lower(to.adDomain)) rules.push({ src: esc(dcComponents(from.adDomain)), flags: "i", to: () => dcComponents(to.adDomain) });
  // After an @ it's a mail address, even when the old mail and AD domains are the same.
  if (lower(from.emailDomain) !== lower(to.emailDomain)) rules.push({ src: `(?<=@)${esc(from.emailDomain)}(?![A-Za-z0-9-])`, flags: "i", to: () => to.emailDomain });
  // Domains (and their subdomains: apps.corp.mrta.test), the longer one first.
  [[from.adDomain, to.adDomain], [from.emailDomain, to.emailDomain]]
    .filter(([a, b]) => lower(a) !== lower(b))
    .sort((x, y) => y[0].length - x[0].length)
    .forEach(([a, b]) => rules.push({ src: `(?<![A-Za-z0-9-])${esc(a)}(?![A-Za-z0-9-])`, flags: "i", to: () => b }));
  for (const k of ["name", "serviceDeskName", "portalName"] as const) {
    if (from[k] !== to[k]) rules.push({ src: `(?<![A-Za-z0-9])${esc(from[k])}(?![A-Za-z0-9])`, flags: "", to: () => to[k] });
  }
  if (from.shortName !== to.shortName) rules.push({ src: `(?<![A-Za-z0-9-])${esc(from.shortName)}(?![A-Za-z0-9_-])`, flags: "", to: () => to.shortName });
  if (!rules.length) return (text: string) => text;
  // Case-sensitive rules must still be case-sensitive inside the combined /i pattern.
  const combined = new RegExp(rules.map((r) => `(${r.src})`).join("|"), "gi");
  return (text: string) =>
    text.replace(combined, (m: string, ...groups: unknown[]) => {
      const i = groups.findIndex((g, n) => n < rules.length && g !== undefined);
      const rule = rules[i];
      if (!rule) return m;
      if (rule.flags === "" && !new RegExp(`^(?:${rule.src})$`).test(m)) return m;
      return rule.to(m);
    });
}

// ── plan ─────────────────────────────────────────────────────────────────────────────────

const OPEN_TICKET: Prisma.TicketWhereInput = { archived: false, status: { not: "CLOSED" } };

/** Read-only: everything the migration would change, conflicts, and what stays as it is. */
export async function planMigration(db: Db, target: OrgIdentity): Promise<MigrationPlan> {
  const from = (await readOrganization(db)) ?? DEFAULT_ORG;
  const to = identityOf({ ...target, emailDomain: target.emailDomain.trim().toLowerCase(), adDomain: target.adDomain.trim().toLowerCase(), hostnamePrefix: target.hostnamePrefix.trim().toUpperCase() });
  const changes: FieldChange[] = [];
  const conflicts: string[] = [];
  const notMigrated: string[] = [];
  const change = (model: string, id: string, field: string, a: string | null, b: string | null) => {
    if (a !== null && b !== null && a !== b) changes.push({ model, id, field, from: a, to: b });
  };

  for (const [field, problem] of Object.entries(identityProblems(to))) conflicts.push(`${field}: ${problem}`);
  const noop = IDENTITY_FIELDS.every((f) => from[f] === to[f]);

  // Computers and servers.
  const hostRenames: Record<string, string> = {};
  const devices = await db.device.findMany({ select: { id: true, hostname: true } });
  const servers = await db.networkResource.findMany({ select: { id: true, name: true, notes: true } });
  const reservations = await db.asset.findMany({ where: { reservedHostname: { not: null } }, select: { id: true, reservedHostname: true, assetTag: true } });
  const finalNames = new Map<string, string>(); // UPPER final name → what it belongs to
  const claim = (name: string, owner: string) => {
    const key = name.toUpperCase();
    const prev = finalNames.get(key);
    if (prev && prev !== owner) conflicts.push(`Name conflict: ${name} would belong to both ${prev} and ${owner}.`);
    finalNames.set(key, owner);
  };
  for (const d of devices) {
    const next = renameHost(d.hostname, from, to);
    if (next) {
      hostRenames[d.hostname.toUpperCase()] = next;
      change("Device", d.id, "hostname", d.hostname, next);
      if (next.length > MAX_HOSTNAME_LENGTH) conflicts.push(`${d.hostname} → ${next} is longer than ${MAX_HOSTNAME_LENGTH} characters.`);
    } else if (from.hostnamePrefix !== to.hostnamePrefix) notMigrated.push(`Computer ${d.hostname}: not named with the ${from.hostnamePrefix}- prefix, left as it is.`);
    claim(next ?? d.hostname, `computer ${d.hostname}`);
  }
  for (const r of servers) {
    const next = renameHost(r.name, from, to);
    if (next) {
      hostRenames[r.name.toUpperCase()] = next;
      change("NetworkResource", r.id, "name", r.name, next);
      if (next.length > MAX_HOSTNAME_LENGTH) conflicts.push(`${r.name} → ${next} is longer than ${MAX_HOSTNAME_LENGTH} characters.`);
    }
    claim(next ?? r.name, `network resource ${r.name}`);
  }
  for (const a of reservations) {
    const next = renameHost(a.reservedHostname!, from, to);
    if (next) {
      hostRenames[a.reservedHostname!.toUpperCase()] = next;
      change("Asset", a.id, "reservedHostname", a.reservedHostname, next);
    }
    // A reservation names a computer that doesn't exist yet; it must not collide with one that does.
    const final = (next ?? a.reservedHostname!).toUpperCase();
    const owner = finalNames.get(final);
    if (owner && !owner.startsWith("reservation")) conflicts.push(`Reserved name ${final} (${a.assetTag}) would collide with ${owner}.`);
  }
  const replace = identifierReplacer(from, to, hostRenames);

  // People: mail/UPN, DN.
  const employees = await db.employee.findMany({ select: { id: true, username: true, email: true, adDistinguishedName: true, officeLocation: true, deletedAt: true } });
  const emailOwners = new Map<string, string>();
  let employeeIdentities = 0;
  let emailAddresses = 0;
  let distinguishedNames = 0;
  for (const e of employees) {
    const email = renameEmail(e.email, from, to);
    const dn = e.adDistinguishedName ? renameDn(e.adDistinguishedName, from, to) : null;
    if (email && email !== e.email) emailAddresses++;
    else if (!email && from.emailDomain !== to.emailDomain) notMigrated.push(`Employee ${e.username}: e-mail ${e.email} isn't in ${from.emailDomain}, left as it is.`);
    if (dn && dn !== e.adDistinguishedName) distinguishedNames++;
    else if (e.adDistinguishedName && !dn && from.adDomain !== to.adDomain) notMigrated.push(`Employee ${e.username}: distinguished name isn't under ${dcComponents(from.adDomain)}, left as it is.`);
    change("Employee", e.id, "email", e.email, email);
    change("Employee", e.id, "adDistinguishedName", e.adDistinguishedName, dn);
    change("Employee", e.id, "officeLocation", e.officeLocation, replace(e.officeLocation));
    if ((email && email !== e.email) || (dn && dn !== e.adDistinguishedName)) employeeIdentities++;
    const finalEmail = lower(email ?? e.email);
    const prev = emailOwners.get(finalEmail);
    if (prev) conflicts.push(`E-mail conflict: ${finalEmail} would belong to both ${prev} and ${e.username}.`);
    emailOwners.set(finalEmail, e.username);
  }

  // Directory: OUs.
  const ous = await db.organizationalUnit.findMany({ select: { id: true, path: true } });
  const ouFinal = new Set<string>();
  let organizationalUnits = 0;
  for (const u of ous) {
    const next = renameOuPath(u.path, from, to);
    if (next && next !== u.path) organizationalUnits++;
    else if (!next && from.adDomain !== to.adDomain) notMigrated.push(`OU ${u.path}: not under ${from.adDomain}, left as it is.`);
    change("OrganizationalUnit", u.id, "path", u.path, next);
    const key = lower(next ?? u.path);
    if (ouFinal.has(key)) conflicts.push(`OU path conflict: ${next ?? u.path}.`);
    ouFinal.add(key);
  }

  // Current-state text: exact identifiers only.
  const text = async <T extends { id: string }>(model: string, rows: T[], fields: (keyof T & string)[]) => {
    let n = 0;
    for (const r of rows) {
      let touched = false;
      for (const f of fields) {
        const v = r[f] as unknown as string | null;
        if (typeof v !== "string") continue;
        const next = replace(v);
        if (next !== v) {
          change(model, r.id, f, v, next);
          touched = true;
        }
      }
      if (touched) n++;
    }
    return n;
  };
  const shares = await db.fileShare.findMany({ select: { id: true, server: true, uncPath: true, description: true } });
  const fileShares = await text("FileShare", shares, ["server", "uncPath", "description"]);
  // Drive letters people mapped, the policy drives cached per user, and Network Monitoring's
  // device names all carry server/computer names. (Alerts are history and stay as written.)
  const driveMaps =
    (await text("DriveMapping", await db.driveMapping.findMany({ select: { id: true, uncPath: true } }), ["uncPath"])) +
    (await text("Employee", await db.employee.findMany({ where: { gpoDrivesJson: { not: null } }, select: { id: true, gpoDrivesJson: true } }), ["gpoDrivesJson"]));
  const monitoredDevices = await text("MonitorDevice", await db.monitorDevice.findMany({ select: { id: true, name: true, site: true } }), ["name", "site"]);
  const groupDescriptions = await text("SecurityGroup", await db.securityGroup.findMany({ select: { id: true, description: true } }), ["description"]);
  const groupPolicies = await text("GroupPolicyObject", await db.groupPolicyObject.findMany({ select: { id: true, settingsJson: true } }), ["settingsJson"]);
  const certificates = await text("InfraCertificate", await db.infraCertificate.findMany({ select: { id: true, subject: true } }), ["subject"]);
  await text("NetworkResource", servers.map((s) => ({ id: s.id, notes: s.notes })), ["notes"]);
  const assetLoc = await text("Asset", await db.asset.findMany({ select: { id: true, location: true } }), ["location"]);
  const printerLoc = await text("Printer", await db.printer.findMany({ select: { id: true, location: true, sharedAs: true } }), ["location", "sharedAs"]);
  const localAccounts = await text("LocalUser", await db.localUser.findMany({ select: { id: true, fullName: true } }), ["fullName"]);
  const catalog = await text("SoftwareCatalogApp", await db.softwareCatalogApp.findMany({ select: { id: true, name: true, publisher: true, description: true } }), ["name", "publisher", "description"]);
  const installs = await text("SoftwareInstallation", await db.softwareInstallation.findMany({ select: { id: true, appName: true } }), ["appName"]);
  const entApps = await text("EnterpriseApp", await db.enterpriseApp.findMany({ select: { id: true, publisher: true } }), ["publisher"]);
  const registryValues = await text("RegistryValue", await db.registryValue.findMany({ select: { id: true, path: true, data: true } }), ["path", "data"]);
  const kbRows = await db.knowledgeArticle.findMany({ select: { id: true, articleId: true, title: true, symptoms: true, prerequisites: true, procedure: true, commands: true, expectedResults: true, alternatives: true, escalationCriteria: true } });
  const knowledgeArticles = await text("KnowledgeArticle", kbRows, ["symptoms", "prerequisites", "procedure", "commands", "expectedResults", "alternatives", "escalationCriteria"]);
  for (const a of kbRows) if (replace(a.title) !== a.title) notMigrated.push(`Knowledge article ${a.articleId} title "${a.title}" names the old organization; titles are kept (they identify the article).`);

  // Open tickets: machine metadata is current; the text the requester wrote is history.
  const open = await db.ticket.findMany({ where: OPEN_TICKET, select: { id: true, number: true, scenarioDataJson: true, shortDescription: true, description: true } });
  const openTicketMetadata = await text("Ticket", open.map((t) => ({ id: t.id, scenarioDataJson: t.scenarioDataJson })), ["scenarioDataJson"]);
  const ticketNotes: MigrationPlan["ticketNotes"] = [];
  const oldTokens: [RegExp, string, string][] = [
    // Only names that actually change (with an unchanged prefix a computer maps to itself: no note for that).
    ...Object.entries(hostRenames).filter(([a, b]) => a.toUpperCase() !== b.toUpperCase()).map(([a, b]): [RegExp, string, string] => [new RegExp(`(?<![A-Za-z0-9-])${esc(a)}(?![A-Za-z0-9-])`, "i"), a, b]),
    ...(from.emailDomain !== to.emailDomain ? [[new RegExp(`@${esc(from.emailDomain)}\\b`, "i"), `@${from.emailDomain}`, `@${to.emailDomain}`] as [RegExp, string, string]] : []),
    ...(from.adDomain !== to.adDomain ? [[new RegExp(`(?<![A-Za-z0-9.-])${esc(from.adDomain)}\\b`, "i"), from.adDomain, to.adDomain] as [RegExp, string, string]] : []),
  ];
  for (const t of open) {
    const body = `${t.shortDescription}\n${t.description}`;
    const mappings = oldTokens.filter(([re]) => re.test(body)).map(([, a, b]) => [a, b] as [string, string]);
    if (mappings.length) ticketNotes.push({ ticketId: t.id, number: t.number, mappings });
  }

  const historyKept = {
    auditEvents: await db.auditEvent.count(),
    eventLogEntries: await db.eventLogEntry.count(),
    ticketComments: await db.ticketComment.count(),
    ticketActivities: await db.ticketActivity.count(),
    signInLogs: await db.signInLog.count(),
    closedOrArchivedTickets: await db.ticket.count({ where: { NOT: OPEN_TICKET } }),
    openTicketTexts: open.length,
    assetTags: await db.asset.count(),
  };
  if (from.hostnamePrefix !== to.hostnamePrefix) notMigrated.push(`Asset tags (${historyKept.assetTags}) keep their printed values; new assets are tagged ${to.hostnamePrefix}-AST-… continuing the same number sequence.`);
  notMigrated.push("History is kept as written (audit events, event logs, ticket text and comments, sign-in logs, session summaries); those rows still point at the same people and computers by id.");

  const counts: MigrationCounts = {
    employeeIdentities,
    emailAddresses,
    userPrincipalNames: emailAddresses, // UPN = mail address in this tenant
    distinguishedNames,
    organizationalUnits,
    directoryRecords: emailAddresses + distinguishedNames + organizationalUnits,
    computerHostnames: changes.filter((c) => c.model === "Device" && c.field === "hostname").length,
    serverNames: changes.filter((c) => c.model === "NetworkResource" && c.field === "name").length,
    reservations: changes.filter((c) => c.field === "reservedHostname").length,
    deviceReferences: 0,
    fileShares,
    driveMaps,
    monitoredDevices,
    groupDescriptions,
    groupPolicies,
    certificates,
    locations: changes.filter((c) => c.field === "officeLocation").length + assetLoc + printerLoc,
    localAccounts,
    softwareRecords: catalog + installs + entApps,
    registryValues,
    knowledgeArticles,
    openTicketMetadata,
    openTicketsNoted: ticketNotes.length,
    totalFieldChanges: changes.length,
  };
  // Every place a computer is referred to by name: the device (AD computer object and Intune
  // record are the same row), reservations, shares, GPO paths, open tickets' metadata, local accounts.
  counts.deviceReferences = counts.computerHostnames + counts.serverNames + counts.reservations + fileShares + driveMaps + monitoredDevices + groupPolicies + openTicketMetadata + registryValues;

  return { from, to, noop, conflicts: [...new Set(conflicts)], notMigrated, counts, hostRenames, changes, ticketNotes, historyKept };
}

// ── apply ────────────────────────────────────────────────────────────────────────────────

/** Invariants that must be identical before and after: ids, passwords, roles, relationships. */
async function fingerprint(db: Db) {
  const h = (rows: unknown) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  return {
    operators: h(await db.operator.findMany({ orderBy: { id: "asc" }, select: { id: true, username: true, passwordHash: true, role: true, employeeId: true, staffEmployeeId: true, disabledAt: true, deletedAt: true } })),
    employees: h(await db.employee.findMany({ orderBy: { id: "asc" }, select: { id: true, username: true, employeeNumber: true, entraObjectId: true, adEnabled: true, organizationalUnitId: true, managerId: true, departmentId: true } })),
    devices: h(await db.device.findMany({ orderBy: { id: "asc" }, select: { id: true, assignedEmployeeId: true, intuneEnrolled: true, entraDeviceEnabled: true, domainJoined: true, organizationalUnitId: true } })),
    assets: h(await db.asset.findMany({ orderBy: { id: "asc" }, select: { id: true, assetTag: true, serialNumber: true, deviceId: true, assignedEmployeeId: true, status: true } })),
    memberships: h(await db.groupMembership.findMany({ orderBy: [{ employeeId: "asc" }, { groupId: "asc" }], select: { employeeId: true, groupId: true } })),
    licenses: h(await db.licenseAssignment.findMany({ orderBy: { id: "asc" }, select: { id: true, employeeId: true, licenseId: true } })),
    tickets: h(await db.ticket.findMany({ orderBy: { id: "asc" }, select: { id: true, number: true, status: true, assignedTechnicianId: true, requestingEmployeeId: true, affectedDeviceId: true, shortDescription: true, description: true, resolutionNotes: true } })),
    incidents: h(await db.majorIncident.findMany({ orderBy: { id: "asc" }, select: { id: true, status: true, rootCheck: true, rootCauseSummary: true, identifiedCause: true } })),
    workOrders: h(await db.repairWorkOrder.findMany({ orderBy: { id: "asc" } })),
    sessions: h(await db.simulationSession.findMany({ orderBy: { id: "asc" }, select: { id: true, status: true, summaryJson: true } })),
    audit: h(await db.auditEvent.findMany({ orderBy: { id: "asc" }, select: { id: true, details: true, targetId: true, relatedId: true } })),
    comments: h(await db.ticketComment.findMany({ orderBy: { id: "asc" }, select: { id: true, body: true } })),
  };
}

async function tableCounts(db: Db) {
  return {
    employees: await db.employee.count(),
    devices: await db.device.count(),
    assets: await db.asset.count(),
    tickets: await db.ticket.count(),
    operators: await db.operator.count(),
    licenseAssignments: await db.licenseAssignment.count(),
    groupMemberships: await db.groupMembership.count(),
    networkResources: await db.networkResource.count(),
    organizationalUnits: await db.organizationalUnit.count(),
    knowledgeArticles: await db.knowledgeArticle.count(),
    majorIncidents: await db.majorIncident.count(),
    workOrders: await db.repairWorkOrder.count(),
    sessions: await db.simulationSession.count(),
  };
}

export interface ApplyOptions {
  backupPath: string;
  backupSha256: string;
  ranBy: string;
  /** Test hook: throw after applying (before commit) to prove the rollback. */
  failAfterApply?: boolean;
  now?: Date;
}

export interface ApplyResult {
  plan: MigrationPlan;
  migrationId: string;
  verification: string[];
}

const UPDATE_ORDER = ["Device", "NetworkResource", "Asset", "Employee", "OrganizationalUnit", "FileShare", "SecurityGroup", "GroupPolicyObject", "InfraCertificate", "Printer", "LocalUser", "SoftwareCatalogApp", "SoftwareInstallation", "EnterpriseApp", "RegistryValue", "KnowledgeArticle", "Ticket"];

/**
 * Applies the migration in one transaction and verifies it before committing. Throws
 * MigrationError (and rolls back) on conflicts or failed verification.
 */
export async function applyMigration(db: PrismaClient, target: OrgIdentity, opts: ApplyOptions): Promise<ApplyResult> {
  const now = opts.now ?? new Date();
  return db.$transaction(
    async (tx) => {
      // Take the write lock first, so nothing else can write between planning and commit.
      const current = (await readOrganization(tx)) ?? DEFAULT_ORG;
      await tx.organizationSettings.upsert({ where: { id: ORG_ROW_ID }, update: { revision: current.revision }, create: { id: ORG_ROW_ID, ...identityOf(DEFAULT_ORG) } });

      const plan = await planMigration(tx, target);
      if (plan.noop) throw new MigrationError("Nothing to migrate: the new identity is the same as the current one.");
      if (plan.conflicts.length) throw new MigrationError(`Conflicts:\n- ${plan.conflicts.join("\n- ")}`);
      const countsBefore = await tableCounts(tx);
      const printBefore = await fingerprint(tx);
      const auditBefore = await tx.auditEvent.count();

      // Unique columns (hostname, OU path, e-mail, share names) are renamed in two steps when
      // a new value equals another row's old value; with distinct prefixes that can't happen,
      // but go through a temporary value anyway so the order never matters.
      const ordered = [...plan.changes].sort((a, b) => UPDATE_ORDER.indexOf(a.model) - UPDATE_ORDER.indexOf(b.model));
      const unique = new Set(["Device.hostname", "NetworkResource.name", "Employee.email", "OrganizationalUnit.path", "FileShare.uncPath", "SoftwareCatalogApp.name"]);
      const update = (c: FieldChange, value: string) => {
        const delegate = (tx as unknown as Record<string, { update: (a: unknown) => Promise<unknown> }>)[c.model.charAt(0).toLowerCase() + c.model.slice(1)];
        return delegate.update({ where: { id: c.id }, data: { [c.field]: value } });
      };
      for (const c of ordered) if (unique.has(`${c.model}.${c.field}`)) await update(c, `~org-migrate~${c.id}~${c.field}`);
      for (const c of ordered) await update(c, c.to);

      // Internal notes on open tickets whose original text names an old identifier.
      const noteIds = new Set<string>();
      for (const n of plan.ticketNotes) {
        const note = await tx.ticketComment.create({
          data: {
            ticketId: n.ticketId,
            authorType: "SYSTEM",
            authorName: "Organization migration",
            visibility: "INTERNAL",
            body: `The organization was renamed from ${plan.from.name} to ${plan.to.name} on ${now.toISOString().slice(0, 10)}. This ticket's original text is kept as written; current names: ${n.mappings.map(([a, b]) => `${a} is now ${b}`).join("; ")}.`,
          },
        });
        noteIds.add(note.id);
      }

      const former = [identityOf(plan.from), ...plan.from.former].filter((f, i, all) => all.findIndex((x) => IDENTITY_FIELDS.every((k) => x[k] === f[k])) === i).slice(0, 10);
      await tx.organizationSettings.update({ where: { id: ORG_ROW_ID }, data: { ...plan.to, formerJson: JSON.stringify(former), revision: plan.from.revision + 1 } });
      const migration = await tx.organizationMigration.create({
        data: { status: "APPLIED", startedAt: now, finishedAt: new Date(), fromJson: JSON.stringify(identityOf(plan.from)), toJson: JSON.stringify(plan.to), countsJson: JSON.stringify(plan.counts), backupPath: opts.backupPath, backupSha256: opts.backupSha256, ranBy: opts.ranBy },
      });
      const system = await tx.operator.findFirst({ where: { username: "system.monitor" } }) ?? (await tx.operator.findFirst({ where: { role: "ADMIN", deletedAt: null }, orderBy: { createdAt: "asc" } }));
      let auditId: string | null = null;
      if (system) {
        ({ id: auditId } = await tx.auditEvent.create({
          data: {
            actorId: system.id,
            actorName: "Organization migration",
            action: "ORG_MIGRATION",
            targetType: "Organization",
            targetId: migration.id,
            details: `${plan.from.name} (${plan.from.shortName}, ${plan.from.adDomain}, ${plan.from.hostnamePrefix}-) → ${plan.to.name} (${plan.to.shortName}, ${plan.to.adDomain}, ${plan.to.hostnamePrefix}-): ${plan.counts.totalFieldChanges} field(s) changed; backup ${opts.backupPath}; run by ${opts.ranBy}`,
          },
        }));
      }

      // ── verification (still inside the transaction) ──
      const verification: string[] = [];
      const fail = (msg: string) => {
        throw new MigrationError(`Verification failed, nothing was changed: ${msg}`);
      };
      const countsAfter = await tableCounts(tx);
      for (const [k, v] of Object.entries(countsBefore)) if (countsAfter[k as keyof typeof countsAfter] !== v) fail(`${k}: ${v} before, ${countsAfter[k as keyof typeof countsAfter]} after`);
      verification.push(`Record counts unchanged (${Object.entries(countsAfter).map(([k, v]) => `${k} ${v}`).join(", ")}).`);
      const printAfter = await fingerprint(tx);
      for (const k of Object.keys(printBefore) as (keyof typeof printBefore)[]) {
        if (k === "comments" || k === "audit") continue; // checked below: only additions
        if (printBefore[k] !== printAfter[k]) fail(`${k} changed (ids, passwords, roles and relationships must be identical)`);
      }
      verification.push("Ids, password hashes, roles, ownership, licenses, group memberships, tickets, incidents, repairs and sessions identical.");
      const auditAfter = await tx.auditEvent.count();
      if (auditAfter !== auditBefore + (system ? 1 : 0)) fail("audit history changed");
      const sha = (rows: unknown) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
      const historicalAudit = await tx.auditEvent.findMany({ where: auditId ? { id: { not: auditId } } : {}, orderBy: { id: "asc" }, select: { id: true, details: true, targetId: true, relatedId: true } });
      if (sha(historicalAudit) !== printBefore.audit) fail("historical audit events were modified");
      const historicalComments = await tx.ticketComment.findMany({ where: { id: { notIn: [...noteIds] } }, orderBy: { id: "asc" }, select: { id: true, body: true } });
      if (sha(historicalComments) !== printBefore.comments) fail("historical ticket comments were modified");
      verification.push(`Historical audit events and ticket comments untouched (one ORG_MIGRATION event and ${noteIds.size} internal note(s) added).`);
      // Structured identifiers: nothing left under the old prefix/domain except what the plan said it would leave.
      const staleHosts = (await tx.device.findMany({ select: { hostname: true } })).filter((d) => renameHost(d.hostname, plan.from, plan.to) && plan.from.hostnamePrefix !== plan.to.hostnamePrefix);
      if (staleHosts.length) fail(`computers still under the old prefix: ${staleHosts.slice(0, 5).map((d) => d.hostname).join(", ")}`);
      const staleServers = (await tx.networkResource.findMany({ select: { name: true } })).filter((r) => renameHost(r.name, plan.from, plan.to) && plan.from.hostnamePrefix !== plan.to.hostnamePrefix);
      if (staleServers.length) fail(`servers still under the old prefix: ${staleServers.map((r) => r.name).join(", ")}`);
      if (lower(plan.from.emailDomain) !== lower(plan.to.emailDomain)) {
        const stale = await tx.employee.count({ where: { email: { endsWith: `@${plan.from.emailDomain}` } } });
        if (stale) fail(`${stale} e-mail address(es) still in ${plan.from.emailDomain}`);
      }
      if (lower(plan.from.adDomain) !== lower(plan.to.adDomain)) {
        const staleOu = await tx.organizationalUnit.count({ where: { OR: [{ path: plan.from.adDomain }, { path: { startsWith: `${plan.from.adDomain}/` } }] } });
        if (staleOu) fail(`${staleOu} OU path(s) still under ${plan.from.adDomain}`);
      }
      const hostnames = (await tx.device.findMany({ select: { hostname: true } })).map((d) => d.hostname.toUpperCase());
      if (new Set(hostnames).size !== hostnames.length) fail("duplicate computer names");
      if (hostnames.some((h) => h.length > MAX_HOSTNAME_LENGTH)) fail("a computer name exceeds 15 characters");
      // Intune/AD/asset agree: every asset linked to a device still is, and the asset inventory names the same device.
      const brokenLinks = await tx.asset.count({ where: { deviceId: { not: null }, device: { is: null } } });
      if (brokenLinks) fail(`${brokenLinks} asset(s) lost their device link`);
      verification.push(`${plan.counts.computerHostnames} computer(s) and ${plan.counts.serverNames} server(s) renamed; names unique and ≤ ${MAX_HOSTNAME_LENGTH} characters; asset ↔ device links intact.`);
      const fk = await tx.$queryRawUnsafe<unknown[]>("PRAGMA foreign_key_check");
      if (fk.length) fail(`${fk.length} foreign-key violation(s)`);
      const integrity = await tx.$queryRawUnsafe<{ integrity_check: string }[]>("PRAGMA integrity_check");
      if (integrity[0]?.integrity_check !== "ok") fail(`integrity_check: ${JSON.stringify(integrity)}`);
      verification.push("Foreign keys and SQLite integrity check: ok.");
      const stored = await readOrganization(tx);
      if (!stored || IDENTITY_FIELDS.some((f) => stored[f] !== plan.to[f])) fail("organization settings not stored");
      verification.push(`Organization settings: ${stored!.name} (${stored!.shortName}), revision ${stored!.revision}.`);
      if (opts.failAfterApply) throw new MigrationError("Simulated failure after applying (test hook): rolled back.");
      return { plan, migrationId: migration.id, verification };
    },
    { timeout: 300_000, maxWait: 30_000 }
  );
}
