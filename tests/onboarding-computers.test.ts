/**
 * Onboarding computers: Auto-Assign Laptop/Desktop, Autofill Next Available Name,
 * reservations (concurrency, cancel, failure), and the final assignment's sync across
 * asset management, AD/Intune (Device), the employee record and Remote Desktop.
 * Runs against the throwaway test database (npm test).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { PrismaClient, type Operator } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import {
  assignReservedComputer,
  autofillComputerName,
  eligibleComputers,
  hostnameProblem,
  nextComputerName,
  nextNameFrom,
  releaseReservation,
  reserveNextComputer,
  reserveSpecificComputer,
  AssignmentError,
} from "../src/server/services/computerAssignmentService";
import { onboardEmployee, onboardingOptions } from "../src/server/services/onboardingService";
import { evaluateRemoteAccess } from "../src/server/services/remoteAccessService";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;
const tokens: string[] = [];

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
});
after(async () => {
  for (const t of tokens) await releaseReservation(t, admin).catch(() => undefined);
  await prisma.$disconnect();
});

async function spare(category: "LAPTOP" | "DESKTOP", tag: string, extra: Record<string, unknown> = {}) {
  const now = new Date();
  return prisma.asset.create({
    data: { assetTag: tag, serialNumber: `SN-${tag}`, manufacturer: "Dell", model: category === "LAPTOP" ? "Latitude 7440" : "OptiPlex 7010", category, purchaseDate: now, warrantyExpiration: new Date(now.getTime() + 3 * 365 * 86_400_000), location: "Test cage", status: "IN_STORAGE", ...extra },
  });
}

test("[onboard] naming: next number comes from the shared LT/DT sequence and is unique", () => {
  const taken = ["MRTA-LT0145", "MRTA-LT0146", "MRTA-DT0147", "MRTA-FS01", "MRTA-DC01"];
  assert.equal(nextNameFrom("LAPTOP", taken), "MRTA-LT0148");
  assert.equal(nextNameFrom("DESKTOP", taken), "MRTA-DT0148");
  // A reserved name is skipped, and digits keep the database's width.
  assert.equal(nextNameFrom("LAPTOP", [...taken, "MRTA-LT0148"]), "MRTA-LT0149");
});

test("[onboard] naming against the real database: unused by any device or reservation", async () => {
  const devices = await prisma.device.findMany({ select: { hostname: true } });
  const max = Math.max(...devices.map((d) => /^MRTA-(?:LT|DT)(\d+)$/.exec(d.hostname)?.[1]).filter(Boolean).map(Number));
  const lt = await nextComputerName("LAPTOP");
  const dt = await nextComputerName("DESKTOP");
  assert.equal(lt, `MRTA-LT${String(max + 1).padStart(4, "0")}`);
  assert.equal(dt, `MRTA-DT${String(max + 1).padStart(4, "0")}`);
  assert.equal(await hostnameProblem(lt), null);
  assert.match((await hostnameProblem(devices[0].hostname))!, /already exists/);
  // Autofill without a reservation creates nothing.
  const before = await prisma.device.count();
  const r = await autofillComputerName("LAPTOP", admin, null);
  assert.equal(r.hostname, lt);
  assert.equal(await prisma.device.count(), before);
});

test("[onboard] Auto-Assign Laptop picks an eligible laptop and holds a unique name", async () => {
  const r = await reserveNextComputer("LAPTOP", admin);
  assert.ok(r);
  tokens.push(r.token);
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: r.assetId } });
  assert.equal(asset.category, "LAPTOP");
  assert.equal(asset.status, "IN_STORAGE");
  assert.equal(asset.assignedEmployeeId, null);
  assert.equal(asset.reservationToken, r.token);
  assert.equal(r.serialNumber, asset.serialNumber);
  assert.match(r.hostname, /^MRTA-LT\d{4}$/);
  // Another wizard's autofill skips the held name.
  assert.notEqual(await nextComputerName("LAPTOP"), r.hostname);
  assert.match((await hostnameProblem(r.hostname))!, /reserved by another onboarding/);
  await releaseReservation(r.token, admin);
});

test("[onboard] Auto-Assign Desktop never returns a laptop", async () => {
  const r = await reserveNextComputer("DESKTOP", admin);
  assert.ok(r, "the seed has desktops in storage");
  tokens.push(r.token);
  assert.equal((await prisma.asset.findUniqueOrThrow({ where: { id: r.assetId } })).category, "DESKTOP");
  assert.match(r.hostname, /^MRTA-DT\d{4}$/);
  await releaseReservation(r.token, admin);
});

test("[onboard] assigned, retired, poor-condition and in-repair computers are excluded; order is deterministic", async () => {
  const poor = await spare("LAPTOP", "MRTA-AST-T0001", { conditionRating: "Poor" });
  const retired = await spare("LAPTOP", "MRTA-AST-T0002", { status: "RETIRED" });
  const repair = await spare("LAPTOP", "MRTA-AST-T0003", { status: "IN_REPAIR" });
  const owner = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE" } });
  const owned = await spare("LAPTOP", "MRTA-AST-T0004", { assignedEmployeeId: owner.id });
  const excellent = await spare("LAPTOP", "MRTA-AST-T0005", { conditionRating: "Excellent" });
  const list = await eligibleComputers("LAPTOP");
  const ids = list.map((a) => a.id);
  for (const bad of [poor, retired, repair, owned]) assert.ok(!ids.includes(bad.id), `${bad.assetTag} must be excluded`);
  assert.equal(list[0].id, excellent.id, "best condition first");
  assert.deepEqual(ids, (await eligibleComputers("LAPTOP")).map((a) => a.id), "same order every time");
  await assert.rejects(reserveSpecificComputer(owned.id, admin), AssignmentError);
  await prisma.asset.updateMany({ where: { id: { in: [poor.id, retired.id, repair.id, owned.id, excellent.id] } }, data: { status: "RETIRED", assignedEmployeeId: null } });
});

test("[onboard] concurrent onboarding wizards can never hold the same computer", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => reserveNextComputer("LAPTOP", admin)));
  const got = results.filter((r): r is NonNullable<typeof r> => !!r);
  got.forEach((r) => tokens.push(r.token));
  assert.equal(new Set(got.map((r) => r.assetId)).size, got.length, "distinct computers");
  assert.equal(new Set(got.map((r) => r.hostname)).size, got.length, "distinct names");
  // Two wizards racing for one specific computer: exactly one wins.
  const target = (await eligibleComputers("DESKTOP"))[0];
  const race = await Promise.allSettled([reserveSpecificComputer(target.id, admin), reserveSpecificComputer(target.id, tech)]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of race) if (r.status === "fulfilled") tokens.push(r.value.token);
  for (const r of [...got, ...race.flatMap((x) => (x.status === "fulfilled" ? [x.value] : []))]) await releaseReservation(r.token, admin);
});

test("[onboard] more simultaneous wizards than the database has worker threads all get an answer", async () => {
  // Prisma runs SQLite transactions with BEGIN IMMEDIATE; a waiting one used to sleep on one of the
  // query engine's worker threads (one per CPU), so once as many waited as there were threads the lock
  // holder starved and they failed with "Socket timeout". Race more wizards than this machine has CPUs.
  const n = availableParallelism() * 2 + 2;
  const spares = [];
  for (let i = 0; i < n; i++) spares.push(await spare("LAPTOP", `MRTA-AST-T${String(1000 + i)}`, { conditionRating: "Excellent" }));
  const results = await Promise.allSettled(Array.from({ length: n }, () => reserveNextComputer("LAPTOP", admin)));
  const got = results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []));
  got.forEach((r) => tokens.push(r.token));
  const failures = results.flatMap((r) => (r.status === "rejected" ? [String((r.reason as Error).message)] : []));
  assert.deepEqual(failures, [], "every wizard gets an answer");
  assert.equal(got.length, n, "a computer for every wizard");
  assert.equal(new Set(got.map((r) => r.assetId)).size, n, "distinct computers");
  assert.equal(new Set(got.map((r) => r.hostname)).size, n, "distinct names");
  const audits = await prisma.auditEvent.count({ where: { action: "RESERVE_COMPUTER", targetId: { in: got.map((r) => r.assetId) } } });
  assert.equal(audits, n, "each reservation audited with it");
  await Promise.all(got.map((r) => releaseReservation(r.token, admin)));
  await prisma.asset.updateMany({ where: { id: { in: spares.map((a) => a.id) } }, data: { status: "RETIRED" } });
});

test("[onboard] cancelling releases the reservation; a technician can't release someone else's", async () => {
  const r = (await reserveNextComputer("LAPTOP", admin))!;
  tokens.push(r.token);
  assert.ok(!(await eligibleComputers("LAPTOP")).some((a) => a.id === r.assetId), "held computers aren't offered");
  await assert.rejects(releaseReservation(r.token, tech), /another technician/);
  assert.deepEqual(await releaseReservation(r.token, admin), { released: true });
  assert.ok((await eligibleComputers("LAPTOP")).some((a) => a.id === r.assetId), "available again");
  assert.equal((await prisma.asset.findUniqueOrThrow({ where: { id: r.assetId } })).reservationToken, null);
});

test("[onboard] a failed assignment changes nothing and the computer stays available after release", async () => {
  const r = (await reserveNextComputer("LAPTOP", admin))!;
  tokens.push(r.token);
  const taken = (await prisma.device.findFirstOrThrow()).hostname;
  const employee = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE" } });
  const devices = await prisma.device.count();
  await assert.rejects(assignReservedComputer({ token: r.token, employeeId: employee.id, hostname: taken, organizationalUnitId: null, enroll: true }, admin), /already exists/);
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: r.assetId } });
  assert.equal(asset.status, "IN_STORAGE");
  assert.equal(asset.assignedEmployeeId, null);
  assert.equal(await prisma.device.count(), devices);
  await releaseReservation(r.token, admin);
  assert.ok((await eligibleComputers("LAPTOP")).some((a) => a.id === r.assetId));
});

test("[onboard] completing onboarding with a desktop syncs asset, AD/Intune, the employee and Remote Desktop", async () => {
  const opts = await onboardingOptions();
  const dept = opts.departments.find((d) => d.group)!;
  const license = opts.licenses.find((l) => l.skuName === "Microsoft 365 E3")!;
  const r = (await reserveNextComputer("DESKTOP", admin))!;
  tokens.push(r.token);
  const assetsBefore = await prisma.asset.count();
  const devicesBefore = await prisma.device.count();
  const result = await onboardEmployee({ firstName: "Dana", lastName: "Okafor", jobTitle: "Planner", departmentId: dept.id, officeLocation: "MRTA Headquarters", phoneExtension: "4100", licenseId: license.id, computerAssetId: r.assetId, reservationToken: r.token, hostname: r.hostname }, admin);
  assert.ok(result.ok, JSON.stringify(result.steps));
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: r.assetId }, include: { device: true, maintenanceHistory: true } });
  assert.equal(asset.status, "IN_USE");
  assert.equal(asset.assignedEmployeeId, result.employeeId);
  assert.equal(asset.serialNumber, r.serialNumber, "serial preserved");
  assert.equal(asset.assetTag, r.assetTag, "asset tag preserved");
  assert.equal(asset.reservationToken, null, "reservation consumed");
  assert.ok(asset.maintenanceHistory.some((m) => m.eventType === "Check-out"));
  assert.equal(await prisma.asset.count(), assetsBefore, "no duplicate asset");
  assert.equal(await prisma.device.count(), devicesBefore + 1, "exactly one computer object");
  const device = asset.device!;
  assert.equal(device.hostname, r.hostname);
  assert.equal(device.deviceType, "WINDOWS_DESKTOP");
  assert.equal(device.assignedEmployeeId, result.employeeId, "Intune primary user / AD managedBy");
  assert.ok(device.domainJoined && device.intuneEnrolled && device.entraDeviceEnabled);
  assert.ok(device.organizationalUnitId, "AD computer object placed in an OU");
  assert.ok(device.ipAddress, "has a DHCP address");
  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: result.employeeId! }, include: { devices: true, assets: true } });
  assert.deepEqual(employee.devices.map((d) => d.id), [device.id]);
  assert.deepEqual(employee.assets.map((a) => a.id), [asset.id]);
  const audits = await prisma.auditEvent.findMany({ where: { action: { in: ["ASSIGN_COMPUTER", "ASSET_CHECK_OUT"] }, relatedId: result.employeeId! } });
  assert.equal(audits.length, 2);
  const access = await evaluateRemoteAccess(device.id, admin);
  assert.ok(access.ok, access.message);
});

test("[onboard] a technician's onboarding checks out the computer but leaves enrollment to an admin (existing rule)", async () => {
  const opts = await onboardingOptions();
  const r = (await reserveNextComputer("LAPTOP", tech))!;
  tokens.push(r.token);
  const result = await onboardEmployee({ firstName: "Lee", lastName: "Marsh", jobTitle: "Analyst", departmentId: opts.departments[0].id, officeLocation: "MRTA Headquarters", phoneExtension: "", licenseId: opts.licenses[0].id, computerAssetId: r.assetId, reservationToken: r.token, hostname: r.hostname }, tech);
  assert.equal(result.ok, false);
  assert.match(result.steps.at(-1)!.detail, /administrator role/);
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: r.assetId } });
  assert.equal(asset.status, "IN_USE");
  assert.equal(asset.deviceId, null);
});

test("[onboard] onboarding that stops before the computer step releases it", async () => {
  const opts = await onboardingOptions();
  const r = (await reserveNextComputer("LAPTOP", admin))!;
  tokens.push(r.token);
  // A manager id that doesn't exist makes "Create AD account" fail.
  const result = await onboardEmployee({ firstName: "Kim", lastName: "Fail", jobTitle: "Clerk", departmentId: opts.departments[0].id, managerId: "missing-manager", officeLocation: "x", phoneExtension: "", licenseId: opts.licenses[0].id, computerAssetId: r.assetId, reservationToken: r.token, hostname: r.hostname }, admin);
  assert.equal(result.ok, false);
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: r.assetId } });
  assert.equal(asset.reservationToken, null);
  assert.equal(asset.status, "IN_STORAGE");
});

test("[onboard] with nothing eligible in storage, auto-assign says so and takes nothing", async () => {
  const storage = await prisma.asset.findMany({ where: { category: "DESKTOP", status: "IN_STORAGE" }, select: { id: true } });
  await prisma.asset.updateMany({ where: { id: { in: storage.map((a) => a.id) } }, data: { status: "IN_REPAIR" } });
  try {
    const inUse = await prisma.asset.count({ where: { category: "DESKTOP", status: "IN_USE" } });
    assert.equal(await reserveNextComputer("DESKTOP", admin), null);
    assert.equal(await prisma.asset.count({ where: { category: "DESKTOP", status: "IN_USE" } }), inUse, "no owned computer taken");
  } finally {
    await prisma.asset.updateMany({ where: { id: { in: storage.map((a) => a.id) } }, data: { status: "IN_STORAGE" } });
  }
});
