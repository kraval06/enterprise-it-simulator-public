/**
 * Organization migration (npm run org:migrate / org:restore).
 *
 * Runs LAST (zzz-) against the throwaway test database: it migrates MRTA → Northstar →
 * Polaris → back to MRTA, so files sorting before it never see a renamed organization.
 * The CLI tests run the real commands as child processes against isolated copies.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient, type Operator } from "@prisma/client";
import { nodeCli, sqliteFileUrl } from "../scripts/lib/node-cli.mjs";
import { PRODUCT_NAME } from "../src/lib/product";
import { appTitle, domainProblem, emailFor, fqdn, hostnamePrefixProblem, identityProblems, org, srv, upnFor, type OrgIdentity } from "../src/lib/org";
import { ensureOrganization, identityOf, loadOrganization } from "../src/server/services/organizationService";
import { applyMigration, identifierReplacer, MigrationError, planMigration } from "../src/server/services/organizationMigrationService";
import { checkDatabaseHolders, createVerifiedBackup, listBackups, restoreBackup, sha256File, sqlitePathFromUrl, summarizeDatabase, verifyBackup } from "../src/server/services/databaseBackupService";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { createRng } from "../src/lib/rng";
import { ensureSystemOperator } from "../src/server/services/systemOperator";
import { createEmployee } from "../src/server/services/employeeService";
import { nextComputerName } from "../src/server/services/computerAssignmentService";
import { nextAssetTag } from "../src/server/services/idGenerator";
import { runCommand } from "../src/server/services/commandService";
import { readKey, setRegistryValue } from "../src/server/services/registryService";
import { verifyPassword } from "../src/lib/auth";
import { authenticatePortalLogin, createPortalAccount } from "../src/server/services/portalService";
import { evaluateRemoteAccess } from "../src/server/services/remoteAccessService";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { ensureKnowledgeBase } from "../src/server/services/knowledgeSyncService";
import { ensureReferenceData, fileServer } from "../src/server/scenarios/referenceData";
import { ensureInfrastructure, outageState } from "../src/server/services/infrastructureService";
import { infraServices } from "../src/lib/infrastructure";
import { getTicketHints } from "../src/server/services/ticketHintService";
import { INCIDENT_SCENARIOS } from "../src/server/scenarios/incidents";
import { fill } from "../src/server/scenarios/factory";

const prisma = new PrismaClient();
const ROOT = join(__dirname, "..");
const DB_PATH = sqlitePathFromUrl(process.env.DATABASE_URL!, join(ROOT, "prisma"));
const work = mkdtempSync(join(tmpdir(), "mrta-org-migration-"));
let admin: Operator;
let system: Operator;
/** Hostnames before any migration: the round trip must give exactly these back. */
let originalHostnames: string[] = [];

const NORTHSTAR: OrgIdentity = { name: "Northstar Regional Services", shortName: "Northstar", emailDomain: "northstar.example", adDomain: "corp.northstar.example", hostnamePrefix: "NST", serviceDeskName: "Northstar IT Service Desk", portalName: "Northstar IT Self-Service" };
const POLARIS: OrgIdentity = { name: "Polaris Services Agency", shortName: "Polaris", emailDomain: "polaris.example", adDomain: "ad.polaris.example", hostnamePrefix: "PLR", serviceDeskName: "Polaris Help Desk", portalName: "Polaris IT Self-Service" };
/** The suite's fixture identity: the one the simulator used before the rebrand (scripts/run-tests.mjs writes it before seeding). */
const MRTA: OrgIdentity = { name: "Metro Regional Transit Authority", shortName: "MRTA", emailDomain: "corp.mrta.test", adDomain: "corp.mrta.test", hostnamePrefix: "MRTA", serviceDeskName: "MRTA IT Service Desk", portalName: "MRTA IT Self-Service" };

/** Everything a migration must never change, keyed by id. */
async function snapshot() {
  return {
    employees: new Map((await prisma.employee.findMany({ select: { id: true, username: true, entraObjectId: true, managerId: true } })).map((e) => [e.id, e])),
    devices: new Map((await prisma.device.findMany({ select: { id: true, hostname: true, assignedEmployeeId: true, intuneEnrolled: true } })).map((d) => [d.id, d])),
    assets: new Map((await prisma.asset.findMany({ select: { id: true, assetTag: true, serialNumber: true, deviceId: true } })).map((a) => [a.id, a])),
    operators: new Map((await prisma.operator.findMany({ select: { id: true, username: true, passwordHash: true, role: true } })).map((o) => [o.id, o])),
    licenses: (await prisma.licenseAssignment.findMany({ orderBy: { id: "asc" }, select: { id: true, employeeId: true, licenseId: true } })).map((l) => `${l.id}:${l.employeeId}:${l.licenseId}`).join(","),
    groups: (await prisma.groupMembership.findMany({ orderBy: [{ employeeId: "asc" }, { groupId: "asc" }] })).map((g) => `${g.employeeId}:${g.groupId}`).join(","),
    tickets: new Map((await prisma.ticket.findMany({ select: { id: true, number: true, status: true, description: true, assignedTechnicianId: true, affectedDeviceId: true } })).map((t) => [t.id, t])),
    audit: await prisma.auditEvent.findMany({ orderBy: { id: "asc" }, select: { id: true, details: true } }),
    incidents: await prisma.majorIncident.count(),
    workOrders: await prisma.repairWorkOrder.count(),
    sessions: await prisma.simulationSession.count(),
  };
}

async function migrate(to: OrgIdentity, label: string) {
  const backup = await createVerifiedBackup(prisma, DB_PATH, join(work, "backups"), `test: before ${label}`, `before-${label}`);
  const result = await applyMigration(prisma, to, { backupPath: backup.file, backupSha256: backup.sha256, ranBy: "test" });
  await loadOrganization(prisma);
  // The staged follow-up the CLI runs (and server start runs): idempotent.
  await ensureReferenceData();
  await ensureInfrastructure();
  await ensureKnowledgeBase();
  return { backup, result };
}

/** Run an npm script as a child process with piped answers. */
function runCli(script: string, args: string[], input: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const tsx = nodeCli("tsx", [join(ROOT, "scripts", script), ...args], { root: ROOT }); // node + tsx's entry point, on every OS
    const child = spawn(tsx.command, tsx.args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.stdin.end(input);
    child.on("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

/** A standalone copy of the test database for the CLI tests. */
async function copyDb(name: string) {
  const path = join(work, `${name}.db`);
  await prisma.$executeRawUnsafe(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  return path;
}

before(async () => {
  await ensureOrganization(prisma);
  await loadOrganization(prisma);
  admin = await prisma.operator.findFirstOrThrow({ where: { username: primaryAdmin().username } });
  system = await ensureSystemOperator();
  originalHostnames = (await prisma.device.findMany({ select: { hostname: true }, orderBy: { id: "asc" } })).map((d) => d.hostname);
});

after(async () => {
  await prisma.$disconnect();
  rmSync(work, { recursive: true, force: true });
});

test("[org] defaults: the stored identity starts as MRTA and every helper builds from it", () => {
  assert.deepEqual(identityOf(org()), MRTA);
  assert.equal(appTitle(), PRODUCT_NAME, "the product name doesn't follow the organization");
  assert.equal(emailFor("jdoe"), "jdoe@corp.mrta.test");
  assert.equal(srv("FS01"), "MRTA-FS01");
  assert.equal(fqdn(srv("DNS01")), "mrta-dns01.corp.mrta.test");
  assert.equal(fill("{org:adDomain}/Finance via {srv:FS01} for {name}", { name: "Jo" }), "corp.mrta.test/Finance via MRTA-FS01 for Jo");
});

test("[org] validation: domain syntax, hostname-prefix length, names", () => {
  assert.equal(domainProblem("northstar.example"), null);
  assert.equal(domainProblem("corp.northstar.example"), null);
  assert.match(domainProblem("Northstar.example")!, /lower case/);
  assert.match(domainProblem("northstar")!, /two labels/);
  assert.match(domainProblem("north_star.example")!, /letters, digits and hyphens/);
  assert.match(domainProblem("-north.example")!, /hyphen/);
  assert.match(domainProblem("north..example")!, /Empty label/);
  assert.match(domainProblem("north.123")!, /last label/);
  assert.equal(hostnamePrefixProblem("NST"), null);
  assert.equal(hostnamePrefixProblem("NORTH"), null);
  assert.match(hostnamePrefixProblem("NORTHSTAR")!, /15-character/); // NORTHSTAR-VPN-GW01 is 18
  assert.match(hostnamePrefixProblem("nst")!, /upper-case/);
  assert.match(hostnamePrefixProblem("NS-T")!, /upper-case/);
  assert.deepEqual(identityProblems(NORTHSTAR), {});
  assert.ok(identityProblems({ ...NORTHSTAR, shortName: "North Star" }).shortName);
});

test("[org] identifier rules: exact identifiers only; asset tags and env names untouched", () => {
  const r = identifierReplacer(MRTA, NORTHSTAR, { "MRTA-FS01": "NST-FS01", "MRTA-DNS01": "NST-DNS01", "MRTA-LT0012": "NST-LT0012" });
  assert.equal(r("CN=apps.corp.mrta.test"), "CN=apps.corp.northstar.example");
  assert.equal(r("Server: mrta-dns01.corp.mrta.test"), "Server: nst-dns01.corp.northstar.example");
  assert.equal(r("\\\\MRTA-FS01\\Finance"), "\\\\NST-FS01\\Finance");
  assert.equal(r("MRTA-AST-00012 on MRTA-LT0012"), "MRTA-AST-00012 on NST-LT0012");
  assert.equal(r("jdoe@corp.mrta.test"), "jdoe@northstar.example", "after @ it's mail, even though the old domains were the same");
  assert.equal(r("DC=corp,DC=mrta,DC=test"), "DC=corp,DC=northstar,DC=example");
  assert.equal(r("Metro Regional Transit Authority (MRTA) Headquarters"), "Northstar Regional Services (Northstar) Headquarters");
  assert.equal(r("MRTA_ADMIN_PASSWORD and mrta: events"), "MRTA_ADMIN_PASSWORD and mrta: events");
  // Second hop where the new AD domain contains the old mail domain: no double replacement.
  const r2 = identifierReplacer(NORTHSTAR, { ...POLARIS, adDomain: "corp.northstar.example.polaris.example" }, {});
  assert.equal(r2("x@northstar.example"), "x@polaris.example");
});

test("[org] dry run: the CLI previews and leaves the database byte-identical", async () => {
  const copy = await copyDb("dry-run");
  const sum = sha256File(copy);
  const { code, out } = await runCli("org-migrate.ts", ["--dry-run"], "Northstar Regional Services\nNorthstar\nnorthstar.example\ncorp.northstar.example\nNST\n\n", { DATABASE_URL: sqliteFileUrl(copy), MRTA_BACKUP_DIR: join(work, "dry-backups") });
  assert.equal(code, 0, out);
  assert.match(out, /Employee identities affected \.+ \d+/);
  assert.match(out, /Computer hostnames \(AD \+ Intune\) \.+ \d+/);
  assert.match(out, /Conflicts[\s\S]*None\./);
  assert.match(out, /DRY RUN: nothing was changed/);
  assert.equal(sha256File(copy), sum, "byte-identical after the dry run");
  assert.equal(existsSync(join(work, "dry-backups")), false, "a dry run takes no backup");
  // Invalid answers are re-asked, not accepted.
  const bad = await runCli("org-migrate.ts", ["--dry-run"], "X\nX\nbad_domain.example\nx.example\nx.example\nTOOLONGPREFIX\nXX\n\n", { DATABASE_URL: sqliteFileUrl(copy) });
  assert.match(bad.out, /letters, digits and hyphens/);
  assert.match(bad.out, /15-character/);
  assert.equal(sha256File(copy), sum);
});

test("[org] conflicts are detected before anything changes", async () => {
  // A computer already named like a rename target.
  const victim = await prisma.device.findFirstOrThrow({ where: { hostname: { startsWith: "MRTA-LT" } }, orderBy: { hostname: "asc" } });
  const clash = await prisma.device.create({ data: { hostname: victim.hostname.replace(/^MRTA-/, "NST-"), deviceType: "WINDOWS_LAPTOP", operatingSystem: "Windows 11 Pro" } });
  try {
    const before = await snapshot();
    const plan = await planMigration(prisma, NORTHSTAR);
    assert.ok(plan.conflicts.some((c) => c.includes(clash.hostname)), plan.conflicts.join("\n"));
    await assert.rejects(applyMigration(prisma, NORTHSTAR, { backupPath: "-", backupSha256: "-", ranBy: "test" }), (e: unknown) => e instanceof MigrationError && /Conflicts/.test((e as Error).message));
    const after = await snapshot();
    assert.deepEqual([...after.devices.values()].map((d) => d.hostname).sort(), [...before.devices.values()].map((d) => d.hostname).sort());
    assert.deepEqual(identityOf((await loadOrganization(prisma))), MRTA);
  } finally {
    await prisma.device.delete({ where: { id: clash.id } });
  }
  const tooLong = await planMigration(prisma, { ...NORTHSTAR, hostnamePrefix: "NORTHSTAR" });
  assert.ok(tooLong.conflicts.some((c) => /hostnamePrefix|15/.test(c)));
});

test("[org] a failure during the migration rolls everything back", async () => {
  const before = await snapshot();
  const emails = (await prisma.employee.findMany({ orderBy: { id: "asc" }, select: { email: true } })).map((e) => e.email);
  await assert.rejects(applyMigration(prisma, NORTHSTAR, { backupPath: "-", backupSha256: "-", ranBy: "test", failAfterApply: true }), /rolled back/);
  assert.deepEqual((await prisma.employee.findMany({ orderBy: { id: "asc" }, select: { email: true } })).map((e) => e.email), emails);
  const after = await snapshot();
  assert.deepEqual([...after.devices.values()].map((d) => d.hostname).sort(), [...before.devices.values()].map((d) => d.hostname).sort());
  assert.equal(after.audit.length, before.audit.length, "no ORG_MIGRATION event survived");
  assert.equal(await prisma.organizationMigration.count(), 0);
  assert.equal(await prisma.ticketComment.count({ where: { authorName: "Organization migration" } }), 0);
  assert.deepEqual(identityOf((await loadOrganization(prisma))), MRTA);
});

test("[org] MRTA → Northstar: identities change, everything else is preserved, new work uses the new settings", async () => {
  // Things that must survive: a portal login, a registry override under the org's key, an open ticket naming a computer.
  const portalEmployee = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", deletedAt: null, adEnabled: true, adLockedOut: false, entraEnabled: true, portalAccount: null, staffAccount: null } });
  await createPortalAccount(portalEmployee.id, "Portal#Migrate2026", admin);
  const dnsTicket = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: ["dns_misconfigured"], rng: createRng(4242) });
  assert.ok(dnsTicket?.affectedDeviceId);
  // The computer checked below (Remote Desktop, ipconfig, nslookup, registry) must not be the one the DNS scenario just
  // broke: chosen after it, excluding it, in a fixed order. (Picked first and unordered, both landed on the same laptop
  // on a freshly seeded database, so the file only passed after other test files had changed which one the scenario took.)
  const regDevice = await prisma.device.findFirstOrThrow({ where: { hostname: { startsWith: "MRTA-LT" }, id: { not: dnsTicket.affectedDeviceId } }, orderBy: { hostname: "asc" } });
  await setRegistryValue(regDevice.id, "HKLM\\SOFTWARE\\MRTA", "ImageVersion", "REG_SZ", "MRTA-W11-2026.10", admin);
  const before = await snapshot();
  const plan = await planMigration(prisma, NORTHSTAR);
  assert.deepEqual(plan.conflicts, []);
  assert.ok(plan.counts.emailAddresses > 100 && plan.counts.computerHostnames > 100 && plan.counts.serverNames === 10);

  const { result } = await migrate(NORTHSTAR, "northstar");
  assert.ok(result.verification.length >= 5);

  // 1. Organization name and branding.
  assert.deepEqual(identityOf(org()), NORTHSTAR);
  assert.equal(appTitle(), PRODUCT_NAME);
  assert.equal((await prisma.organizationSettings.findUniqueOrThrow({ where: { id: "org" } })).revision, 1);
  // 2–4. Mail, UPN, AD; Entra identities still linked (same entraObjectId on the same row).
  const employees = await prisma.employee.findMany({ select: { id: true, username: true, email: true, adDistinguishedName: true, entraObjectId: true } });
  assert.equal(employees.length, before.employees.size);
  for (const e of employees) {
    if (e.email.endsWith("@deleted.invalid")) continue; // deleted-account tombstones keep their placeholder
    assert.ok(e.email.endsWith("@northstar.example"), e.email);
    assert.equal(e.email, upnFor(e.username));
    if (e.adDistinguishedName) assert.match(e.adDistinguishedName, /,DC=corp,DC=northstar,DC=example$/);
    assert.equal(e.entraObjectId, before.employees.get(e.id)!.entraObjectId);
  }
  assert.equal(await prisma.organizationalUnit.count({ where: { path: { startsWith: "corp.mrta.test" } } }), 0);
  assert.ok((await prisma.organizationalUnit.count({ where: { path: { startsWith: "corp.northstar.example/" } } })) > 5);
  // 5–6. Hostnames: numbering kept, unique; Intune (device row) and asset inventory still agree.
  const devices = await prisma.device.findMany({ select: { id: true, hostname: true, assignedEmployeeId: true, intuneEnrolled: true } });
  for (const d of devices) {
    const old = before.devices.get(d.id)!;
    if (old.hostname.startsWith("MRTA-")) assert.equal(d.hostname, `NST-${old.hostname.slice(5)}`);
    assert.equal(d.assignedEmployeeId, old.assignedEmployeeId);
    assert.equal(d.intuneEnrolled, old.intuneEnrolled);
  }
  assert.equal(new Set(devices.map((d) => d.hostname)).size, devices.length);
  for (const a of await prisma.asset.findMany({ select: { id: true, assetTag: true, serialNumber: true, deviceId: true } })) assert.deepEqual(a, before.assets.get(a.id), "asset tag, serial and device link unchanged");
  // 7. Remote Desktop / Connect-Computer finds the renamed computer.
  const renamed = devices.find((d) => d.id === regDevice.id)!;
  const rdp = await evaluateRemoteAccess(renamed.id, admin);
  assert.ok("allowed" in rdp || "ok" in rdp);
  const connect = await runCommand(`Connect-Computer ${renamed.hostname}`, { actor: admin, currentHostname: null });
  assert.equal(connect.currentHostname, renamed.hostname, connect.output);
  const old = await runCommand(`Connect-Computer ${before.devices.get(regDevice.id)!.hostname}`, { actor: admin, currentHostname: null });
  assert.notEqual(old.currentHostname, before.devices.get(regDevice.id)!.hostname, "the old name no longer exists");
  // Simulated PowerShell/CMD output.
  const ipconfig = await runCommand("ipconfig /all", { actor: admin, currentHostname: renamed.hostname });
  assert.match(ipconfig.output, /corp\.northstar\.example/);
  assert.doesNotMatch(ipconfig.output, /mrta/i);
  const local = await runCommand("hostname", { actor: admin, currentHostname: null });
  assert.equal(local.output.trim(), "NST-ADMIN01");
  const ns = await runCommand(`nslookup ${srv("FS01")}`, { actor: admin, currentHostname: renamed.hostname });
  assert.match(ns.output, /nst-dns01\.corp\.northstar\.example/);
  // Registry: the org's key and its override moved; RegisteredOrganization follows.
  const key = await readKey(renamed.id, "HKLM\\SOFTWARE\\Northstar");
  assert.equal(key.values.find((v) => v.name === "ImageVersion")?.data, "NST-W11-2026.10");
  const ntKey = await readKey(renamed.id, "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion");
  assert.equal(ntKey.values.find((v) => v.name === "RegisteredOrganization")?.data, NORTHSTAR.name);
  // 8–9. Sign-in: same passwords; roles kept.
  for (const o of await prisma.operator.findMany()) {
    assert.equal(o.passwordHash, before.operators.get(o.id)!.passwordHash);
    assert.equal(o.role, before.operators.get(o.id)!.role);
  }
  assert.equal((await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } })).role, "ADMIN");
  assert.ok(await verifyPassword("Tech123!", (await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } })).passwordHash));
  const portalLogin = await prisma.operator.findFirstOrThrow({ where: { employeeId: portalEmployee.id } });
  assert.deepEqual(await authenticatePortalLogin(portalLogin, "Portal#Migrate2026"), { ok: true });
  // 10. Existing tickets intact; the open one naming a computer got an internal note.
  for (const t of await prisma.ticket.findMany({ select: { id: true, number: true, status: true, description: true, assignedTechnicianId: true, affectedDeviceId: true } })) assert.deepEqual(t, before.tickets.get(t.id));
  const note = await prisma.ticketComment.findFirst({ where: { ticketId: dnsTicket!.id, authorName: "Organization migration" } });
  assert.ok(note && /MRTA-\w+ is now NST-\w+/.test(note.body) && note.visibility === "INTERNAL", note?.body);
  const hints = await getTicketHints(dnsTicket!.id);
  assert.match(JSON.stringify(hints), /NST-FS01/);
  assert.doesNotMatch(JSON.stringify(hints), /MRTA-FS01/);
  // 11. New tickets use the new identity.
  const t2 = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: ["device_offline"], rng: createRng(4243) });
  assert.ok(t2 && /NST-(LT|DT)\d+/.test(`${t2.shortDescription} ${t2.description}`), t2?.description);
  const incident = INCIDENT_SCENARIOS.find((s) => s.id === "mi_dns_outage")!;
  assert.match(incident.rootCause, /NST-DNS01/);
  // 12. New employees: mail and DN in the new domains.
  const hire = (await createEmployee({ firstName: "Mig", lastName: "Ration", jobTitle: "Analyst", officeLocation: "Northstar Headquarters", phoneExtension: "" }, admin))!;
  assert.match(hire.email, /@northstar\.example$/);
  assert.match(hire.adDistinguishedName ?? "", /DC=corp,DC=northstar,DC=example$/);
  // 13. New computers and assets: new prefix, numbering continues.
  const maxNumber = Math.max(...devices.map((d) => Number(/(?:LT|DT)(\d+)$/.exec(d.hostname)?.[1] ?? 0)));
  const nextName = await nextComputerName("LAPTOP");
  assert.match(nextName, /^NST-LT\d{4}$/);
  assert.ok(Number(nextName.slice(6)) > maxNumber);
  const tag = await nextAssetTag();
  const maxTag = Math.max(...[...before.assets.values()].map((a) => Number(/^MRTA-AST-(\d+)$/.exec(a.assetTag)?.[1] ?? 0)));
  assert.equal(tag, `NST-AST-${String(maxTag + 1).padStart(5, "0")}`);
  // 14. Licenses and groups untouched.
  const after = await snapshot();
  assert.equal(after.licenses.split(",").filter((l) => !l.includes(hire.id)).join(","), before.licenses);
  assert.equal(after.incidents, before.incidents);
  assert.equal(after.workOrders, before.workOrders);
  assert.equal(after.sessions, before.sessions);
  // 15. History intact: every earlier audit event unchanged, one ORG_MIGRATION added.
  const auditById = new Map(after.audit.map((a) => [a.id, a.details]));
  for (const a of before.audit) assert.equal(auditById.get(a.id), a.details);
  assert.ok(before.audit.some((a) => /MRTA-/.test(a.details ?? "")), "history still names the old identifiers");
  assert.equal(await prisma.auditEvent.count({ where: { action: "ORG_MIGRATION" } }), 1);
  // Infrastructure and references follow: servers, shares, GPO paths, certificates, KB, catalog.
  for (const name of Object.keys(infraServices()).filter((n) => n.startsWith("NST-"))) assert.ok(await prisma.networkResource.findUnique({ where: { name } }), `${name} exists`);
  assert.equal((await outageState()).dnsDown, false);
  assert.equal(fileServer(), "NST-FS01");
  assert.equal(await prisma.fileShare.count({ where: { uncPath: { contains: "MRTA" } } }), 0);
  assert.match((await prisma.groupPolicyObject.findFirstOrThrow({ where: { name: "Map Network Drives - Finance" } })).settingsJson, /NST-FS01/);
  assert.equal(await prisma.infraCertificate.count({ where: { subject: { contains: "mrta" } } }), 0);
  assert.equal(await prisma.knowledgeArticle.count({ where: { OR: [{ commands: { contains: "MRTA-" } }, { procedure: { contains: "MRTA-" } }, { symptoms: { contains: "MRTA-" } }] } }), 0);
  assert.ok(await prisma.softwareCatalogApp.findUnique({ where: { name: "Northstar Billing Client" } }));
  assert.equal(await prisma.softwareCatalogApp.count({ where: { name: { contains: "MRTA" } } }), 0, "ensureReferenceData didn't recreate the old app");
  assert.equal(await prisma.networkResource.count({ where: { name: { startsWith: "MRTA-" } } }), 0, "ensureInfrastructure didn't recreate old servers");
  assert.equal(await prisma.localUser.count({ where: { fullName: { contains: "MRTA" } } }), 0);
  assert.equal(await prisma.employee.count({ where: { officeLocation: { contains: "MRTA" } } }), 0);
  // The migration record names its verified backup.
  const record = await prisma.organizationMigration.findFirstOrThrow();
  assert.equal(record.status, "APPLIED");
  assert.ok(existsSync(record.backupPath));
});

test("[org] a second migration (Northstar → Polaris) works and history stays recognisable", async () => {
  const beforeHosts = new Map((await prisma.device.findMany({ select: { id: true, hostname: true } })).map((d) => [d.id, d.hostname]));
  await migrate(POLARIS, "polaris");
  assert.deepEqual(identityOf(org()), POLARIS);
  assert.deepEqual(org().former.map((f) => f.shortName), ["Northstar", "MRTA"]);
  for (const d of await prisma.device.findMany({ select: { id: true, hostname: true } })) {
    const was = beforeHosts.get(d.id)!;
    if (was.startsWith("NST-")) assert.equal(d.hostname, `PLR-${was.slice(4)}`);
  }
  assert.equal(await prisma.employee.count({ where: { NOT: [{ email: { endsWith: "@polaris.example" } }, { email: { endsWith: "@deleted.invalid" } }] } }), 0);
  assert.match(await nextComputerName("DESKTOP"), /^PLR-DT\d{4}$/);
  assert.match(await nextAssetTag(), /^PLR-AST-\d{5}$/);
  // Tags from all three identities share one sequence.
  const n = Number((await nextAssetTag()).slice(-5));
  const nst = await prisma.asset.findMany({ where: { assetTag: { startsWith: "NST-AST-" } } });
  assert.ok(nst.every((a) => Number(a.assetTag.slice(-5)) < n));
  assert.equal(await prisma.organizationMigration.count(), 2);
});

test("[org] backups: verified, refused when tampered, restorable; the restore CLI shows what it overwrites", async () => {
  const backups = listBackups(join(work, "backups"));
  assert.equal(backups.length, 2);
  const first = backups.at(-1)!; // before Northstar: MRTA
  assert.deepEqual(await verifyBackup(first), []);
  assert.equal(first.summary.organization?.shortName, "MRTA");
  // Restore onto an isolated copy (the live test DB stays open in this process).
  const target = await copyDb("restore-target");
  const restored = await restoreBackup(first, target);
  assert.equal(restored.organization?.shortName, "MRTA");
  assert.deepEqual(restored.counts, first.summary.counts);
  // A tampered backup is refused.
  const tampered = { ...first, file: join(work, "tampered.db") };
  copyFileSync(first.file, tampered.file);
  // Through Prisma rather than the sqlite3 command-line tool, which isn't installed everywhere (Windows).
  const tamper = new PrismaClient({ datasources: { db: { url: sqliteFileUrl(tampered.file) } } });
  try {
    assert.equal(await tamper.$executeRawUnsafe(`UPDATE Employee SET jobTitle = jobTitle || ' ' WHERE rowid = 1`), 1);
  } finally {
    await tamper.$disconnect();
  }
  assert.ok((await verifyBackup(tampered)).some((p) => /checksum/.test(p)));
  await assert.rejects(restoreBackup(tampered, target), /does not verify/);

  // The CLI: lists, shows both sides, needs RESTORE, takes a safety backup, verifies.
  const cliDb = await copyDb("restore-cli");
  const env = { DATABASE_URL: sqliteFileUrl(cliDb), MRTA_BACKUP_DIR: join(work, "backups") };
  const cancelled = await runCli("org-restore.ts", [], `${backups.length}\nno\n`, env);
  assert.match(cancelled.out, /What will be overwritten[\s\S]*Polaris Services Agency[\s\S]*Will be replaced by[\s\S]*Metro Regional Transit Authority/);
  assert.match(cancelled.out, /Cancelled\. Nothing was changed/);
  const done = await runCli("org-restore.ts", [], `${backups.length}\nRESTORE\n`, env);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /Restored and verified: Metro Regional Transit Authority/);
  const check = new PrismaClient({ datasources: { db: { url: sqliteFileUrl(cliDb) } } });
  try {
    assert.equal((await summarizeDatabase(check)).organization?.shortName, "MRTA");
  } finally {
    await check.$disconnect();
  }
  assert.ok(listBackups(join(work, "backups")).some((b) => /before restoring/.test(b.reason)), "a safety backup of the overwritten database was taken");
});

// This copy is Polaris (the live DB's identity), so these answers are a real change.
const NORTHSTAR_ANSWERS = "Northstar Regional Services\nNorthstar\nnorthstar.example\ncorp.northstar.example\nNST\n\nNorthstar\n";

test("[org] the CLI refuses, changing nothing, when it can't check whether the database is open (no lsof)", async (t) => {
  // Windows asks the Restart Manager through PowerShell at its system path, which PATH doesn't affect; its failure
  // cases are covered in tests/database-safety.test.ts.
  if (process.platform === "win32") return t.skip("macOS/Linux: lsof");
  const db = await copyDb("cli-no-check");
  const sum = sha256File(db);
  const env = { DATABASE_URL: sqliteFileUrl(db), MRTA_BACKUP_DIR: join(work, "no-check-backups"), PATH: mkdtempSync(join(work, "empty-path-")) };
  const refused = await runCli("org-migrate.ts", [], NORTHSTAR_ANSWERS, env);
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /Couldn't check whether another program has the database open: the lsof command isn't installed[\s\S]*Nothing was changed/);
  assert.equal(sha256File(db), sum, "byte-identical");
  assert.equal(existsSync(join(work, "no-check-backups")), false, "not even a backup was taken");
});

test("[org] the CLI refuses to apply while another process has the database open, then applies on confirmation", async () => {
  const db = await copyDb("cli-apply");
  const env = { DATABASE_URL: sqliteFileUrl(db), MRTA_BACKUP_DIR: join(work, "cli-backups") };
  const answers = NORTHSTAR_ANSWERS;
  // Another process holding the file open: a Node process (portable; was `tail -f`) that reports once it has it.
  // Detected with lsof on macOS/Linux and the Restart Manager on Windows.
  const holder = spawn(process.execPath, ["-e", "require('node:fs').openSync(process.argv[1], 'r'); console.log('open'); setInterval(() => {}, 1 << 30);", db], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.once("data", () => resolve());
      holder.once("exit", (code) => reject(new Error(`the file-holding process exited early (${code})`)));
    });
    const check = checkDatabaseHolders(db);
    assert.ok(check.ok && check.holders.some((p) => p.pid === holder.pid), JSON.stringify(check));
    const sum = sha256File(db);
    const refused = await runCli("org-migrate.ts", [], answers, env);
    assert.notEqual(refused.code, 0);
    assert.match(refused.out, /open in another process[\s\S]*Nothing was changed/);
    assert.equal(sha256File(db), sum);
  } finally {
    holder.kill();
  }
  await new Promise((r) => setTimeout(r, 300));
  const wrongConfirm = await runCli("org-migrate.ts", [], answers.replace(/Northstar\n$/, "yes\n"), env);
  assert.match(wrongConfirm.out, /Cancelled\. Nothing was changed/);
  const applied = await runCli("org-migrate.ts", [], answers, env);
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /Committed/);
  assert.match(applied.out, /integrity ok · counts match · sha256 [0-9a-f]{64}/);
  const manifest = listBackups(join(work, "cli-backups"))[0];
  assert.ok(manifest && JSON.parse(readFileSync(`${manifest.file}.json`, "utf8")).sha256 === manifest.sha256);
  const check = new PrismaClient({ datasources: { db: { url: sqliteFileUrl(db) } } });
  try {
    assert.equal((await summarizeDatabase(check)).organization?.shortName, "Northstar");
    assert.equal(await check.device.count({ where: { hostname: { startsWith: "PLR-" } } }), 0);
  } finally {
    await check.$disconnect();
  }
});

test("[org] migrating back to MRTA restores the original identifiers (round trip)", async () => {
  await migrate(MRTA, "back-to-mrta");
  assert.deepEqual(identityOf(org()), MRTA);
  const hosts = (await prisma.device.findMany({ select: { hostname: true }, orderBy: { id: "asc" } })).map((d) => d.hostname);
  assert.deepEqual(hosts.slice(0, originalHostnames.length), originalHostnames, "every original computer name is back");
  assert.equal(await prisma.employee.count({ where: { NOT: [{ email: { endsWith: "@corp.mrta.test" } }, { email: { endsWith: "@deleted.invalid" } }] } }), 0);
  assert.ok(await prisma.networkResource.findUnique({ where: { name: "MRTA-DC01" } }));
  assert.ok(await prisma.softwareCatalogApp.findUnique({ where: { name: "MRTA Billing Client" } }));
  assert.equal(await prisma.organizationMigration.count(), 3);
});
