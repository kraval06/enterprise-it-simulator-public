/**
 * The file server as real infrastructure: SMB/NTFS commands, mapped drives (persistent,
 * per-user, Group Policy), File Explorer as the signed-in user, share vs NTFS permissions,
 * capacity, and dependencies (SMB service, DNS record). Runs against the throwaway test
 * database (npm test).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Device, type Employee, type Operator } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { runCommand } from "../src/server/services/commandService";
import { ensureReferenceData } from "../src/server/scenarios/referenceData";
import { ensureInfrastructure, resetInfrastructure, setInfraServiceRunning } from "../src/server/services/infrastructureService";
import { explorerAction, identityForDevice, thisPc, browse } from "../src/server/services/explorerService";
import { drivesFor, signInUser } from "../src/server/services/driveMapService";
import { effectiveShareAccess } from "../src/server/services/fileShareService";
import { volumeUsage } from "../src/server/services/fileServerService";
import { busyResourceIds } from "../src/server/scenarios/engine";

const prisma = new PrismaClient();
let admin: Operator;
let user: Employee;
let pc: Device;
let server: string;
const sh = (cmd: string) => runCommand(cmd, { actor: admin, currentHostname: pc.hostname }).then((r) => r.output);

before(async () => {
  await ensureReferenceData();
  await ensureInfrastructure();
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  const dept = await prisma.securityGroup.findUniqueOrThrow({ where: { name: "Dept-Transportation" } });
  const busy = await busyResourceIds();
  const staff = (await prisma.operator.findMany({ where: { staffEmployeeId: { not: null } }, select: { staffEmployeeId: true } })).map((o) => o.staffEmployeeId!);
  const candidates = await prisma.employee.findMany({
    where: { adEnabled: true, deletedAt: null, employmentStatus: "ACTIVE", id: { notIn: staff }, groupMemberships: { some: { groupId: dept.id } }, devices: { some: { retired: false, onlineStatus: "ONLINE", deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } } } },
    include: { devices: { where: { retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, orderBy: { hostname: "asc" } } },
    orderBy: { username: "asc" },
  });
  const pick = candidates.find((c) => !busy.has(c.id) && c.devices[0]?.onlineStatus === "ONLINE" && !busy.has(c.devices[0].id));
  assert.ok(pick, "a Transportation employee with an online computer");
  user = pick!;
  pc = pick!.devices[0];
  server = (await prisma.fileShare.findFirstOrThrow({ where: { name: "Transportation" } })).server;
  await signInUser(user.id);
});
after(async () => {
  await resetInfrastructure(prisma).catch(() => undefined);
  await prisma.$disconnect();
});

test("[shares] Get-SmbShare / Get-SmbShareAccess / Get-Acl show the real share and NTFS entries", async () => {
  const shares = await sh("Get-SmbShare");
  for (const s of await prisma.fileShare.findMany({ where: { server } })) assert.match(shares, new RegExp(`^${s.name}\\s`, "m"));
  const access = await sh("Get-SmbShareAccess -Name Transportation");
  assert.match(access, /FS-Transportation-Modify\s+Allow\s+Change/);
  assert.match(access, /FS-Transportation-Read\s+Allow\s+Read/);
  const acl = await sh(`Get-Acl \\\\${server}\\Transportation`);
  assert.match(acl, /FS-Transportation-Modify Allow\s+Modify/);
  // Change the NTFS entry and the command reflects it.
  const share = await prisma.fileShare.findFirstOrThrow({ where: { name: "Transportation" } });
  const modify = await prisma.securityGroup.findUniqueOrThrow({ where: { name: "FS-Transportation-Modify" } });
  const ace = await prisma.ntfsPermission.findFirstOrThrow({ where: { shareId: share.id, groupId: modify.id } });
  await prisma.ntfsPermission.update({ where: { id: ace.id }, data: { access: "READ" } });
  try {
    assert.match(await sh(`Get-Acl \\\\${server}\\Transportation`), /FS-Transportation-Modify Allow\s+ReadAndExecute/);
    assert.equal((await effectiveShareAccess(user.id, share.id)).level, "READ", "share Change + NTFS Read → Read (most restrictive)");
  } finally {
    await prisma.ntfsPermission.update({ where: { id: ace.id }, data: { access: "MODIFY" } });
  }
  assert.equal((await effectiveShareAccess(user.id, share.id)).level, "MODIFY");
});

test("[shares] net use / Test-Path / dir run as the signed-in user: own share opens, a restricted share is denied", async () => {
  const netUse = await sh("net use");
  assert.match(netUse, /OK\s+T:\s+\\\\[^\s]+\\Transportation/);
  assert.equal((await sh(`Test-Path \\\\${server}\\Transportation`)).trim(), "True");
  assert.equal((await sh(`Test-Path \\\\${server}\\HumanResources`)).trim(), "False");
  assert.match(await sh(`net use \\\\${server}\\HumanResources`), /System error 5[\s\S]*Access is denied/);
  assert.match(await sh(`dir \\\\${server}\\Transportation`), /README\.txt/);
  assert.match(await sh("dir T:\\"), /README\.txt/, "the drive letter resolves through the user's mapping");
});

test("[shares] mapped drives: persistent vs not, per-user, survive or vanish at sign-in, and gpupdate reapplies policy", async () => {
  assert.match(await sh(`net use Z: \\\\${server}\\Public /persistent:yes`), /completed successfully/);
  assert.match(await sh(`New-SmbMapping -LocalPath Y: -RemotePath \\\\${server}\\Public -Persistent $false`), /Y:/);
  let drives = await drivesFor(user.id, pc.id);
  assert.ok(drives.some((d) => d.letter === "Z:" && d.source === "USER"));
  assert.ok(drives.some((d) => d.letter === "Y:"));
  // Another user doesn't see them.
  const other = await prisma.driveMapping.count({ where: { letter: { in: ["Z:", "Y:"] }, employeeId: { not: user.id }, uncPath: { contains: "Public" } } });
  assert.equal(other, 0);
  // Sign out and back in: only the persistent one is restored.
  await signInUser(user.id);
  drives = await drivesFor(user.id, pc.id);
  assert.ok(drives.some((d) => d.letter === "Z:"), "persistent drive restored");
  assert.ok(!drives.some((d) => d.letter === "Y:"), "non-persistent drive gone");
  assert.match(await sh("net use Z: /delete"), /deleted successfully/);
  assert.ok(!(await drivesFor(user.id, pc.id)).some((d) => d.letter === "Z:"));

  // Group Policy: the department drive comes from the GPO, and gpresult says so.
  assert.match(await sh("gpresult /r"), /T:\s+\\\\[^\s]+\\Transportation\s+\(Map Network Drives - Department Shares\)/);
  const gpo = await prisma.groupPolicyObject.findFirstOrThrow({ where: { name: "Map Network Drives - Department Shares" } });
  await prisma.employee.update({ where: { id: user.id }, data: { gpoDrivesJson: "[]" } });
  assert.ok(!(await drivesFor(user.id, pc.id)).some((d) => d.letter === "T:"), "without applied policy the drive is missing");
  assert.match(await sh("gpupdate /force"), /User Policy update has completed successfully/);
  assert.ok((await drivesFor(user.id, pc.id)).some((d) => d.letter === "T:" && d.source === "GPO" && d.gpo === gpo.name));
});

test("[shares] File Explorer acts as the signed-in user: create, edit, rename, copy, delete — and read-only shares refuse writes", async () => {
  const id = await identityForDevice(pc.id);
  assert.equal(id.employeeId, user.id);
  const view = await thisPc(id, { technician: true });
  assert.ok(view.drives.some((d) => d.letter === "T:"));
  const base = `\\\\${server}\\Transportation`;
  const name = `test-${Date.now()}.txt`;
  await explorerAction(id, { op: "create", folder: base, name, isFolder: false, content: "hello" }, admin);
  await explorerAction(id, { op: "write", path: `${base}\\${name}`, content: "hello again" }, admin);
  assert.match(await sh(`type ${base}\\${name}`), /hello again/);
  await explorerAction(id, { op: "copy", path: `${base}\\${name}`, destination: `${base}\\Reports` }, admin);
  await explorerAction(id, { op: "rename", path: `${base}\\${name}`, name: `renamed-${name}` }, admin);
  const listing = await browse(id, base);
  assert.ok(JSON.stringify(listing).includes(`renamed-${name}`));
  await explorerAction(id, { op: "delete", path: `${base}\\renamed-${name}` }, admin);
  await explorerAction(id, { op: "delete", path: `${base}\\Reports\\${name}` }, admin);
  assert.ok(!JSON.stringify(await browse(id, base)).includes(name));
  // Every change is audited under the person it ran as.
  assert.ok(await prisma.shareAccessLog.findFirst({ where: { employeeId: user.id } }));

  // Read-only: put the user in the Read group only for another share.
  const proc = await prisma.fileShare.findFirstOrThrow({ where: { name: "Procurement" } });
  const readGroup = await prisma.securityGroup.findUniqueOrThrow({ where: { name: "FS-Procurement-Read" } });
  const before = (await effectiveShareAccess(user.id, proc.id)).level;
  if (before === "NONE") await prisma.groupMembership.create({ data: { employeeId: user.id, groupId: readGroup.id } });
  try {
    assert.equal((await effectiveShareAccess(user.id, proc.id)).level, "READ");
    assert.ok(JSON.stringify(await browse(id, proc.uncPath)).length > 2, "reading works");
    await assert.rejects(explorerAction(id, { op: "create", folder: proc.uncPath, name: "nope.txt", isFolder: false, content: "x" }, admin), /denied|permission/i);
  } finally {
    if (before === "NONE") await prisma.groupMembership.deleteMany({ where: { employeeId: user.id, groupId: readGroup.id } });
  }
});

test("[shares] dependencies: SMB stopped, stale DNS record and a full volume each break access in their own way", async () => {
  const fs = await prisma.networkResource.findUniqueOrThrow({ where: { name: server }, include: { services: true } });
  const id = await identityForDevice(pc.id);
  const base = `\\\\${server}\\Transportation`;

  const smb = fs.services.find((s) => s.name === "LanmanServer")!;
  await setInfraServiceRunning(smb.id, false, admin);
  assert.equal((await sh(`Test-Path ${base}`)).trim(), "False");
  assert.match(await sh("net use"), /Unavailable\s+T:/);
  await setInfraServiceRunning(smb.id, true, admin);
  assert.equal((await sh(`Test-Path ${base}`)).trim(), "True");

  await prisma.networkResource.update({ where: { id: fs.id }, data: { dnsRecordIp: "10.10.99.99" } });
  assert.equal((await sh(`Test-Path ${base}`)).trim(), "False", "the name resolves to the wrong address");
  assert.equal((await sh(`Test-Path \\\\${fs.ipAddress}\\Transportation`)).trim(), "True", "by IP it still works");
  await prisma.networkResource.update({ where: { id: fs.id }, data: { dnsRecordIp: null } });

  const vol = await volumeUsage(server);
  assert.ok(vol.capacityGB);
  const original = fs.diskSystemUsedGB;
  await prisma.networkResource.update({ where: { id: fs.id }, data: { diskSystemUsedGB: vol.capacityGB! - vol.sharesUsedGB - 0.0000001 } });
  try {
    await assert.rejects(explorerAction(id, { op: "create", folder: base, name: "big.txt", isFolder: false, content: "x".repeat(2048) }, admin), /space|full/i);
    assert.equal((await sh(`Test-Path ${base}`)).trim(), "True", "reading still works on a full disk");
  } finally {
    await prisma.networkResource.update({ where: { id: fs.id }, data: { diskSystemUsedGB: original } });
  }
});
