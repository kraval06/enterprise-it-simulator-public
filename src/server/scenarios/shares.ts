import { scenario, type PickedSpec } from "@/server/scenarios/factory";
import { audit } from "@/server/scenarios/helpers";
import { DENY_GROUP, DEPARTMENT_DRIVES_GPO, FILE_SHARES } from "@/server/scenarios/referenceData";
import { effectiveGroupIds, effectiveShareAccess } from "@/server/services/fileShareService";
import { applyUserPolicy, drivesFor } from "@/server/services/driveMapService";
import { volumeUsage } from "@/server/services/fileServerService";
import { refreshConnectivity } from "@/server/services/connectivityService";
import { siteSwitchFor } from "@/lib/networkTopology";
import { srv } from "@/lib/org";
import type { Device, Employee, FileShare, NetworkResource, SecurityGroup } from "@prisma/client";
import type { ScenarioContext, ScenarioDefinition } from "@/server/scenarios/types";
import { validateResolution } from "@/server/services/resolutionValidator";

/**
 * Shared drive troubleshooting. Every scenario breaks the real thing the symptom comes
 * from — a group, an ACL, a share, a drive mapping, a policy item, the file server, its
 * DNS record, its volume, the user's adapter or the switch in between — and its check
 * passes only when that is repaired (or an equally legitimate fix is made). The picker
 * only chooses people whose drive works right now, from a computer that reaches the
 * server, so the injected fault is the only thing wrong.
 *
 * The twentieth case — several departments losing the same server at once — is the
 * major incident template mi_fileserver_outage, which Network Monitoring also correlates.
 */

export interface ShareTarget {
  employee: Employee;
  device: Device;
  share: FileShare;
  /** Drive letter without the colon (the check DSL uses ':' as its separator). */
  letter: string;
  gpo: string;
  modify: SecurityGroup;
  read: SecurityGroup;
  dept: SecurityGroup;
  server: NetworkResource;
}

const DEPT_SHARES = FILE_SHARES.filter((s) => s.department);

/**
 * Shared resources (a server, a share, a group, a policy) can sit under several tickets
 * over time. One is only off-limits while a ticket that involves it is still failing:
 * stacking a second fault on something already broken would make both unsolvable.
 * People and computers stay strictly one ticket at a time (ctx.busy).
 */
async function blocked(ctx: ScenarioContext, id: string, opts: { checkOnly?: boolean } = {}) {
  if (!ctx.busy.has(id)) return false;
  const where = opts.checkOnly ? { resolutionCheck: { contains: id } } : { OR: [{ resolutionCheck: { contains: id } }, { scenarioDataJson: { contains: id } }] };
  const tickets = await ctx.tx.ticket.findMany({ where: { archived: false, status: { not: "CLOSED" }, ...where }, select: { resolutionCheck: true } });
  for (const t of tickets) if (t.resolutionCheck && !(await validateResolution(t.resolutionCheck, ctx.tx)).ok) return true;
  return false;
}
const FREE_LETTERS = ["K", "M", "N", "W", "X", "Y", "Z"];

/**
 * The share's server, if it's working. Its state is checked directly below, so it's only
 * "taken" while an open ticket's check is about the server itself (offline, SMB, DNS) —
 * other users' share tickets on the same server don't block it.
 */
async function healthyServer(ctx: ScenarioContext, share: FileShare) {
  const server = await ctx.tx.networkResource.findUnique({ where: { name: share.server }, include: { services: true } });
  if (!server || (await blocked(ctx, server.id, { checkOnly: true })) || server.status !== "Online" || (server.dnsRecordIp && server.dnsRecordIp !== server.ipAddress)) return null;
  const smb = server.services.find((s) => s.name === "LanmanServer");
  if (!smb || smb.status !== "Running" || smb.blocker) return null;
  const vol = await volumeUsage(server.name, ctx.tx);
  if (vol.freeGB != null && vol.freeGB < 5) return null;
  return server;
}

type PickOpts = {
  departmentGpoOnly?: boolean;
  /** Only people who aren't (even through nesting) in the share's Read group: they'd keep a drive targeted to it. */
  notInReadGroup?: boolean;
};

/**
 * A department member with exactly Modify on their department share and a working drive
 * letter for it from Group Policy, on their own online computer.
 */
async function pickShareUser(ctx: ScenarioContext, opts: PickOpts = {}): Promise<ShareTarget | null> {
  const tx = ctx.tx;
  const exclude = (await tx.securityGroup.findMany({ where: { name: { in: ["IT-SystemAdmins", DENY_GROUP] } }, select: { id: true } })).map((g) => g.id);
  for (const def of ctx.rng.shuffle([...DEPT_SHARES])) {
    const share = await tx.fileShare.findFirst({ where: { OR: [{ key: def.name }, { name: def.name }], enabled: true } });
    if (!share || (await blocked(ctx, share.id))) continue;
    const server = await healthyServer(ctx, share);
    if (!server) continue;
    const [dept, modify, read] = await Promise.all([tx.securityGroup.findUnique({ where: { name: def.department! } }), tx.securityGroup.findUnique({ where: { name: `FS-${def.name}-Modify` } }), tx.securityGroup.findUnique({ where: { name: `FS-${def.name}-Read` } })]);
    if (!dept || !modify || !read || (await blocked(ctx, dept.id)) || (await blocked(ctx, modify.id)) || (await blocked(ctx, read.id))) continue;
    const members = await tx.employee.findMany({
      where: {
        employmentStatus: "ACTIVE",
        adEnabled: true,
        deletedAt: null,
        groupMemberships: { some: { groupId: dept.id }, none: { groupId: { in: exclude } } },
        devices: { some: { retired: false, onlineStatus: "ONLINE", deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } } },
      },
      orderBy: { id: "asc" },
    });
    const free = members.filter((m) => !ctx.busy.has(m.id));
    const eligible = opts.notInReadGroup ? (await Promise.all(free.map(async (m) => ((await effectiveGroupIds(m.id, tx)).has(read.id) ? null : m)))).filter((m) => m !== null) : free;
    for (const employee of ctx.rng.shuffle(eligible).slice(0, 6)) {
      const device = await tx.device.findFirst({ where: { assignedEmployeeId: employee.id, retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, orderBy: { hostname: "asc" } });
      if (!device || device.onlineStatus !== "ONLINE" || ctx.busy.has(device.id)) continue;
      if ((await effectiveShareAccess(employee.id, share.id, tx)).level !== "MODIFY") continue;
      await applyUserPolicy(employee.id, tx, ctx.now);
      const drive = (await drivesFor(employee.id, device.id, tx)).find((d) => d.source === "GPO" && d.shareId === share.id && d.status === "OK");
      if (!drive || (opts.departmentGpoOnly && drive.gpo !== DEPARTMENT_DRIVES_GPO)) continue;
      return { employee, device, share, letter: drive.letter.replace(":", ""), gpo: drive.gpo!, modify, read, dept, server };
    }
  }
  return null;
}

/** A share on the same server the employee has no access to and could be granted. */
async function otherShare(ctx: ScenarioContext, t: ShareTarget) {
  for (const def of ctx.rng.shuffle(FILE_SHARES.filter((d) => !d.deny && d.name !== "Public"))) {
    const s = await ctx.tx.fileShare.findFirst({ where: { OR: [{ key: def.name }, { name: def.name }], enabled: true, server: t.share.server } });
    if (!s || s.id === t.share.id || (await blocked(ctx, s.id))) continue;
    if ((await effectiveShareAccess(t.employee.id, s.id, ctx.tx)).level !== "NONE") continue;
    const [read, modify] = await Promise.all([ctx.tx.securityGroup.findUnique({ where: { name: `FS-${def.name}-Read` } }), ctx.tx.securityGroup.findUnique({ where: { name: `FS-${def.name}-Modify` } })]);
    if (!read || !modify) continue;
    return { share: s, read, modify };
  }
  return null;
}

async function freeLetter(ctx: ScenarioContext, t: ShareTarget) {
  const used = new Set((await drivesFor(t.employee.id, t.device.id, ctx.tx)).map((d) => d.letter.replace(":", "")));
  const mapped = new Set((await ctx.tx.driveMapping.findMany({ where: { employeeId: t.employee.id }, select: { letter: true } })).map((m) => m.letter.replace(":", "")));
  return FREE_LETTERS.find((l) => !used.has(l) && !mapped.has(l)) ?? null;
}

const data = (t: ShareTarget, extra: Record<string, string> = {}) => ({
  shareId: t.share.id,
  share: t.share.name,
  unc: t.share.uncPath,
  letter: t.letter,
  serverId: t.server.id,
  server: t.server.name,
  deptGroup: t.dept.name,
  modifyGroup: t.modify.name,
  readGroup: t.read.name,
  ...extra,
});

const pick = (opts: PickOpts = {}) => (ctx: ScenarioContext) => pickShareUser(ctx, opts);

type Spec = Omit<PickedSpec<ShareTarget>, "on" | "pick" | "category"> & { pickOpts?: PickOpts };
const share = (s: Spec): ScenarioDefinition => scenario({ on: "picked", category: "File Services", pick: pick(s.pickOpts), ...s });

const SET_DRIVE_GPO = (ctx: ScenarioContext) => ctx.tx.groupPolicyObject.findUnique({ where: { name: DEPARTMENT_DRIVES_GPO } });

/** Edits one drive item of the department drive-map GPO (by its path). */
async function editGpoItem(ctx: ScenarioContext, t: ShareTarget, change: (item: { letter: string; path: string; group: string | null }) => void) {
  const gpo = await SET_DRIVE_GPO(ctx);
  if (!gpo || (await blocked(ctx, gpo.id))) return null;
  const settings = JSON.parse(gpo.settingsJson || "{}") as { drives?: { letter: string; path: string; group: string | null }[] };
  const item = settings.drives?.find((d) => d.path.toLowerCase() === t.share.uncPath.toLowerCase());
  if (!item) return null;
  change(item);
  await ctx.tx.groupPolicyObject.update({ where: { id: gpo.id }, data: { settingsJson: JSON.stringify(settings) } });
  return gpo;
}

export const SHARE_SCENARIOS: ScenarioDefinition[] = [
  // 1 ── Missing group
  share({
    id: "fs_missing_group", title: "Shared drive: user dropped from the department group", subcategory: "Permissions", tier: "BASIC", symptom: "drive_missing",
    consoles: ["Active Directory Users and Computers", "File Server Manager", "Windows PowerShell"],
    rootCause: "{name} isn't in {deptGroup} any more. That group is nested in {modifyGroup}, which grants Modify on {unc} and targets the {letter}: drive.",
    paths: ["ADUC: add {name} back to {deptGroup}", "Add-ADGroupMember -Identity {deptGroup} -Members {username}", "Add {name} directly to {modifyGroup}"],
    short: "Access denied on our team drive", description: "{name} ({username}) gets \"Access is denied\" opening {unc}, and their {letter}: drive is gone after signing in. Teammates are fine.",
    voice: ["Everyone on my team can open the {share} drive except me. It says access is denied.", "My {letter}: drive disappeared and when I type the path it says I don't have permission."],
    guide: { direction: "Only this person, only their team's share. Effective access comes from groups — which one grants it, and is {first} still in the chain?", tool: "aduc", affected: [{ label: "Share", value: "{unc}" }, { label: "Granting group", value: "{modifyGroup} ← {deptGroup}" }], diagnosis: ["File Server Manager > {share} > Effective access for {username}: No access. The Modify entry belongs to {modifyGroup}.", "{modifyGroup} contains {deptGroup}; {name}'s Member Of list no longer includes {deptGroup}."], fix: ["Add {name} back to {deptGroup} in ADUC (it restores everything the department group grants)."], powershell: ["Get-ADGroupMember {deptGroup}", "Add-ADGroupMember -Identity {deptGroup} -Members {username}"], verify: ["Effective access for {username} on {share} shows Modify.", "On {host}: gpupdate /force, then {letter}: opens."], kbTitle: "Shared drive access denied: check the group chain" },
    view: { now: "the {share} drive still says access is denied", fixedLine: "I can open the {share} drive again, thanks.", retryAction: "tried opening the drive", error: "\\\\{server}\\{share} is not accessible. Access is denied.", app: "File Explorer" },
    async fault(ctx, t) {
      await ctx.tx.groupMembership.deleteMany({ where: { employeeId: t.employee.id, groupId: t.dept.id } });
      if ((await effectiveShareAccess(t.employee.id, t.share.id, ctx.tx)).level !== "NONE") return null;
      return { check: `share_access:${t.employee.id}:${t.share.id}:MODIFY`, data: data(t) };
    },
  }),

  // 2 ── NTFS permissions wrong
  share({
    id: "fs_ntfs_wrong", title: "Shared drive: NTFS permission reduced to Read", subcategory: "Permissions", tier: "INTERMEDIATE", symptom: "drive_missing",
    consoles: ["File Server Manager", "Windows PowerShell"],
    rootCause: "The NTFS entry for {modifyGroup} on {unc} was changed from Modify to Read during a permissions clean-up, so the whole department can open files but not save them.",
    paths: ["File Server Manager > {share} > NTFS permissions: set {modifyGroup} back to Modify"],
    short: "Can't save to the {share} drive — read only", description: "{name} ({username}) can open files on {letter}: ({unc}) but saving fails with \"You don't have permission to save in this location\". Others in the team say the same.",
    voice: ["I can open everything on {letter}: but I can't save anything. It says I need permission.", "Our whole team can read the {share} drive but nobody can save."],
    guide: { direction: "Read works, write doesn't, and it's the whole team. Share permissions and NTFS permissions are evaluated together — the most restrictive wins.", tool: "files", affected: [{ label: "Share", value: "{unc}" }, { label: "Group", value: "{modifyGroup}" }], diagnosis: ["Effective access for {username}: share Change, NTFS Read → Read.", "Get-Acl {unc} lists {modifyGroup} with ReadAndExecute, not Modify."], fix: ["In File Server Manager > {share} > NTFS permissions, set {modifyGroup} to Modify."], powershell: ["Get-Acl \\\\{server}\\{share}", "Get-SmbShareAccess -Name {share}"], verify: ["Effective access for {username} is Modify; saving a file on {letter}: works."], kbTitle: "Share vs NTFS permissions: the most restrictive wins" },
    view: { now: "I still can't save anything on {letter}:", fixedLine: "Saving works again, thank you!", retryAction: "tried saving the spreadsheet", error: "You need permission to perform this action.", app: "File Explorer" },
    async fault(ctx, t) {
      const ace = await ctx.tx.ntfsPermission.findUnique({ where: { shareId_groupId_type: { shareId: t.share.id, groupId: t.modify.id, type: "ALLOW" } } });
      if (!ace || ace.access !== "MODIFY") return null;
      await ctx.tx.ntfsPermission.update({ where: { id: ace.id }, data: { access: "READ" } });
      if ((await effectiveShareAccess(t.employee.id, t.share.id, ctx.tx)).level !== "READ") return null;
      await audit(ctx, "SIMULATED_FAULT", "FileShare", t.share.id, `${t.share.uncPath}: NTFS ${t.modify.name} Modify → Read`);
      return { check: `share_access:${t.employee.id}:${t.share.id}:MODIFY`, data: data(t, { modifyGroupId: t.modify.id }) };
    },
  }),

  // 3 ── Share permissions wrong
  share({
    id: "fs_share_perm_wrong", title: "Shared drive: share permission set to Read", subcategory: "Permissions", tier: "INTERMEDIATE", symptom: "drive_missing",
    consoles: ["File Server Manager", "Windows PowerShell"],
    rootCause: "The SMB share permission for {modifyGroup} on {share} was set to Read. NTFS still says Modify, but over the network the share permission caps it at Read.",
    paths: ["File Server Manager > {share} > Share permissions: set {modifyGroup} to Change"],
    short: "{letter}: drive went read-only", description: "{name} ({username}) can browse {unc} but every save or new file fails with access denied. Get-Acl on the folder looks right, which has confused the first technician.",
    voice: ["I can see all the files on {letter}: but I can't save or create anything.", "Someone checked the folder permissions and said they're fine, but I still can't save."],
    guide: { direction: "NTFS looks right and still only Read works over the network. There's a second permission layer on the share itself.", tool: "files", affected: [{ label: "Share", value: "{unc}" }], diagnosis: ["Get-SmbShareAccess -Name {share}: {modifyGroup} has Read, not Change.", "Effective access for {username}: share Read, NTFS Modify → Read."], fix: ["File Server Manager > {share} > Share permissions: set {modifyGroup} to Change."], powershell: ["Get-SmbShareAccess -Name {share}", "Get-Acl \\\\{server}\\{share}"], verify: ["Effective access for {username} is Modify."], kbTitle: "Share vs NTFS permissions: the most restrictive wins" },
    view: { now: "saving to {letter}: still fails", fixedLine: "I can save to the drive again.", retryAction: "tried saving again", error: "Access is denied.", app: "File Explorer" },
    async fault(ctx, t) {
      const p = await ctx.tx.sharePermission.findUnique({ where: { shareId_groupId: { shareId: t.share.id, groupId: t.modify.id } } });
      if (!p || p.access !== "CHANGE") return null;
      await ctx.tx.sharePermission.update({ where: { id: p.id }, data: { access: "READ" } });
      if ((await effectiveShareAccess(t.employee.id, t.share.id, ctx.tx)).level !== "READ") return null;
      await audit(ctx, "SIMULATED_FAULT", "FileShare", t.share.id, `${t.share.uncPath}: share permission ${t.modify.name} Change → Read`);
      return { check: `share_access:${t.employee.id}:${t.share.id}:MODIFY`, data: data(t, { modifyGroupId: t.modify.id }) };
    },
  }),

  // 4 ── Mapped drive missing after sign-in
  share({
    id: "fs_drive_not_persistent", title: "Mapped drive gone after restart (not persistent)", subcategory: "Mapped Drive", tier: "BASIC", symptom: "drive_missing",
    consoles: ["Remote Desktop Connection (File Explorer)", "Windows PowerShell"],
    rootCause: "{name}'s {extra}: drive to {extraUnc} was mapped by hand without \"Reconnect at sign-in\" (net use /persistent:no), so it disappeared when they restarted. Their access is fine.",
    paths: ["Remote Desktop > File Explorer > Map network drive {extra}: → {extraUnc} with Reconnect at sign-in", "In a session on {host}: net use {extra}: {extraUnc} /persistent:yes", "New-SmbMapping -LocalPath {extra}: -RemotePath {extraUnc} -Persistent $true"],
    short: "My {extra}: drive disappeared after a restart", description: "{name} ({username}) had an {extra}: drive for the {extraShare} share, set up last month after their access was approved. After restarting {host} it's gone. Typing {extraUnc} still works.",
    voice: ["My {extra}: drive is gone since I restarted. If I type the address in it still opens.", "IT set up an {extra}: drive for me last month and now it's vanished."],
    guide: { direction: "The path works, so access and the server are fine. What makes a drive letter come back after sign-in?", tool: "rdp", affected: [{ label: "Path", value: "{extraUnc}" }], diagnosis: ["net use on {host} has no {extra}: entry; Test-Path {extraUnc} is True.", "gpresult /r shows no policy maps {extra}: — it was a manual mapping."], fix: ["Map {extra}: to {extraUnc} as {username} with Reconnect at sign-in (persistent)."], powershell: ["Connect-Computer {host}", "net use", "net use {extra}: {extraUnc} /persistent:yes"], verify: ["net use lists {extra}: as OK; it is still there after a restart."], kbTitle: "Mapped drives: persistent, per-user and Group Policy" },
    view: { now: "the {extra}: drive still isn't there", fixedLine: "The {extra}: drive's back, and it stayed after I restarted.", retryAction: "looked in This PC", error: null, app: "File Explorer" },
    async fault(ctx, t) {
      const other = await otherShare(ctx, t);
      const letter = await freeLetter(ctx, t);
      if (!other || !letter) return null;
      // Their earlier, approved Read access (the precondition), and no mapping any more.
      await ctx.tx.groupMembership.create({ data: { employeeId: t.employee.id, groupId: other.read.id } });
      await ctx.tx.driveMapping.deleteMany({ where: { employeeId: t.employee.id, letter: `${letter}:` } });
      if ((await effectiveShareAccess(t.employee.id, other.share.id, ctx.tx)).level !== "READ") return null;
      return { check: `drive_mapped:${t.employee.id}:${letter}:${other.share.id}:PERSISTENT`, data: data(t, { extra: letter, extraShare: other.share.name, extraShareId: other.share.id, extraUnc: other.share.uncPath }) };
    },
  }),

  // 5 ── GPO mapping not applying
  share({
    id: "fs_gpo_targeting_wrong", title: "Drive-map GPO targeted to the wrong group", subcategory: "Group Policy", tier: "ADVANCED", symptom: "drive_missing", pickOpts: { departmentGpoOnly: true, notInReadGroup: true },
    consoles: ["Active Directory > Group Policy", "Windows PowerShell"],
    rootCause: "The {letter}: item in \"{gpo}\" was re-targeted to {readGroup} instead of {modifyGroup}. {name} is only in the Modify chain, so after their policy refreshed the drive was no longer created.",
    paths: ["Group Policy > {gpo} > Drive maps: target {letter}: to {modifyGroup}, then gpupdate /force on {host} (or sign out and in)"],
    short: "{letter}: drive missing after sign-in, access still works", description: "After signing in this morning, {name} ({username}) no longer has the {letter}: drive. Typing {unc} opens it fine. A colleague who hasn't restarted still has theirs.",
    voice: ["My {letter}: drive is gone. If I type the path it works, so it's just the drive letter.", "It's the {share} drive — it was there yesterday, after I restarted it's not."],
    guide: { direction: "Access works; the letter doesn't appear. Who creates the letter, and for whom?", tool: "aduc", affected: [{ label: "Policy", value: "{gpo}" }], diagnosis: ["gpresult /r on {host}: {gpo} applies, but no {letter}: drive map.", "In Group Policy > {gpo} > Drive maps, the {letter}: item is targeted to {readGroup}; {name} isn't in it."], fix: ["Edit the {letter}: item's targeting to {modifyGroup}.", "Run gpupdate /force on {host} (or have {first} sign out and back in)."], powershell: ["Connect-Computer {host}", "gpresult /r", "gpupdate /force"], verify: ["net use on {host} shows {letter}: OK."], kbTitle: "Mapped drives: persistent, per-user and Group Policy" },
    view: { now: "the {letter}: drive still isn't there", fixedLine: "{letter}: is back after signing in.", retryAction: "signed out and back in", error: null, app: "File Explorer" },
    async fault(ctx, t) {
      const gpo = await editGpoItem(ctx, t, (item) => (item.group = t.read.name));
      if (!gpo) return null;
      await applyUserPolicy(t.employee.id, ctx.tx, ctx.now);
      return { check: `drive_mapped:${t.employee.id}:${t.letter}:${t.share.id}`, data: data(t, { gpo: gpo.name, gpoId: gpo.id }) };
    },
  }),

  // 6 ── Server offline
  share({
    id: "fs_server_offline", title: "File server powered off", subcategory: "File Server", tier: "INTERMEDIATE", symptom: "drive_missing", priority: "P2", impact: "High", urgency: "High",
    consoles: ["Network Monitoring", "File Server Manager", "Network Administration"],
    rootCause: "{server} is powered off (a failed maintenance reboot), so every share on it is unavailable.",
    paths: ["File Server Manager > {server} > Power on (out-of-band)", "Network Administration > Infrastructure: bring {server} online"],
    short: "All my mapped drives say network path not found", description: "{name} ({username}) reports every shared drive shows a red X and \"The network path was not found\". Internet and email work.",
    voice: ["All my drives have red crosses and say the network path wasn't found. Email works fine.", "I can't open the {share} drive or the S: drive."],
    guide: { direction: "Every drive at once while the rest of the network works: look at what they all live on.", tool: "monitor", affected: [{ label: "Server", value: "{server}" }], diagnosis: ["Network Monitoring: {server} Ping is Down (request timed out).", "ping {server} times out from the admin workstation too."], fix: ["Power {server} back on from File Server Manager (out-of-band)."], powershell: ["ping {server}", "Get-SmbShare -CimSession {server}"], verify: ["Monitoring shows {server} Up; {unc} opens."], kbTitle: "File server unreachable: work out from the server" },
    view: { now: "all my drives still say the network path wasn't found", fixedLine: "All my drives are back.", retryAction: "opened the drive", error: "The network path was not found.", app: "File Explorer" },
    monitoring: "Network Monitoring: Ping on {server} is Down.",
    async fault(ctx, t) {
      await ctx.tx.networkResource.update({ where: { id: t.server.id }, data: { status: "Offline" } });
      await audit(ctx, "SIMULATED_FAULT", "NetworkResource", t.server.id, `${t.server.name} powered off`);
      return { check: `network_resource_online:${t.server.id}`, data: data(t) };
    },
  }),

  // 7 ── SMB stopped
  share({
    id: "fs_smb_stopped", title: "Server (SMB) service stopped on the file server", subcategory: "File Server", tier: "INTERMEDIATE", symptom: "drive_missing", priority: "P2", impact: "High", urgency: "High",
    consoles: ["Network Monitoring", "Network Administration > Infrastructure", "Windows PowerShell"],
    rootCause: "The Server (LanmanServer) service on {server} was stopped, so it answers ping but nothing can connect to its shares.",
    paths: ["Network Administration > Infrastructure > {server}: start Server (SMB file sharing)"],
    short: "Shared drives unavailable, but the server pings", description: "{name} ({username}) can't open {unc}: \"The network path was not found\". A colleague says the server responds to ping.",
    voice: ["My {letter}: drive won't open — network path not found.", "Someone said the server is up because it pings, but I still can't get in."],
    guide: { direction: "Ping works but the share doesn't. Ping proves the machine; what accepts SMB connections?", tool: "monitor", affected: [{ label: "Server", value: "{server}" }], diagnosis: ["Monitoring: {server} Ping Up, SMB Service Down.", "Test-NetConnection {server} -Port 445 fails; Get-InfraService {server} shows LanmanServer Stopped."], fix: ["Start the Server service on {server}."], powershell: ["Test-NetConnection {server} -Port 445", "Get-InfraService {server}"], verify: ["Test-NetConnection {server} -Port 445 succeeds; {unc} opens."], kbTitle: "File server unreachable: work out from the server" },
    view: { now: "the drive still says the network path was not found", fixedLine: "The drive opens again.", retryAction: "tried the drive", error: "The network path was not found.", app: "File Explorer" },
    async fault(ctx, t) {
      const svc = await ctx.tx.infraService.findFirst({ where: { resourceId: t.server.id, name: "LanmanServer" } });
      if (!svc) return null;
      await ctx.tx.infraService.update({ where: { id: svc.id }, data: { status: "Stopped" } });
      await ctx.tx.networkResource.update({ where: { id: t.server.id }, data: { status: "Degraded" } });
      await audit(ctx, "SIMULATED_FAULT", "NetworkResource", t.server.id, `${t.server.name}: LanmanServer stopped`);
      return { check: `infra_service_running:${t.server.id}:LanmanServer`, data: data(t) };
    },
  }),

  // 8 ── DNS failure
  share({
    id: "fs_dns_record_stale", title: "File server DNS record points to the wrong address", subcategory: "Name Resolution", tier: "ADVANCED", symptom: "drive_missing",
    consoles: ["Windows PowerShell", "File Server Manager > DNS", "Network Monitoring"],
    rootCause: "The DNS A record for {server} was changed to {badIp} (a decommissioned address), so clients resolve the name to nothing. \\\\{serverIp}\\{share} still works.",
    paths: ["Set-DnsServerResourceRecordA -Name {server} -IPv4Address {serverIp}", "File Server Manager > DNS: correct the A record for {server}"],
    short: "Drives fail with network name not found", description: "{name} ({username}) can't open {unc} — \"The network name cannot be found\". Someone in IT got in by typing the server's IP address instead.",
    voice: ["My {letter}: drive says the network name can't be found.", "It only works if I use the IP address someone gave me."],
    guide: { direction: "The IP works, the name doesn't. What turns the name into the address?", tool: "powershell", affected: [{ label: "Server", value: "{server} ({serverIp})" }], diagnosis: ["nslookup {server} returns {badIp}, not {serverIp}.", "Monitoring: DNS Record (A) on {server} is Down (stale record)."], fix: ["Correct the A record for {server} to {serverIp}."], powershell: ["nslookup {server}", "Get-DnsServerResourceRecord -Name {server}", "Set-DnsServerResourceRecordA -Name {server} -IPv4Address {serverIp}"], verify: ["nslookup {server} returns {serverIp}; {unc} opens."], kbTitle: "Name works, IP works: troubleshooting DNS for file servers" },
    view: { now: "the drive still can't find the network name", fixedLine: "It works with the normal drive again.", retryAction: "tried the drive", error: "The network name cannot be found.", app: "File Explorer" },
    async fault(ctx, t) {
      const badIp = t.server.ipAddress.replace(/\.\d+$/, ".199");
      if (badIp === t.server.ipAddress) return null;
      await ctx.tx.networkResource.update({ where: { id: t.server.id }, data: { dnsRecordIp: badIp } });
      await audit(ctx, "SIMULATED_FAULT", "NetworkResource", t.server.id, `${t.server.name} A record → ${badIp}`);
      return { check: `dns_record_correct:${t.server.id}`, data: data(t, { badIp, serverIp: t.server.ipAddress }) };
    },
  }),

  // 9 ── Adapter disconnected
  share({
    id: "fs_adapter_disconnected", title: "Drives disconnected: network adapter disabled", subcategory: "Network", tier: "BASIC", symptom: "drive_missing",
    consoles: ["Remote Desktop Connection (out-of-band)", "Windows PowerShell"],
    rootCause: "{host}'s network adapters were disabled (a VPN client clean-up script), so every mapped drive shows disconnected.",
    paths: ["Remote Desktop (out-of-band) > Network Connections: enable the adapter", "Enable-NetAdapter on {host}"],
    short: "Red X on all my drives", description: "{name} ({username}) has a red X on {letter}: and the other mapped drives on {host}. Nothing on the network opens.",
    voice: ["All my drives have a red X and nothing on the network opens.", "My computer says no internet and the drives are all disconnected."],
    guide: { direction: "Every drive and everything else on the network, but only for this computer. Start at the computer.", tool: "rdp", affected: [{ label: "Computer", value: "{host}" }], diagnosis: ["Get-NetAdapter on {host}: adapters Disabled.", "Monitoring: {host} Ping Down while {server} is Up."], fix: ["Enable the network adapter on {host}."], powershell: ["Connect-Computer {host}", "Get-NetAdapter", "Enable-NetAdapter -Name Ethernet"], verify: ["net use on {host} shows {letter}: OK."], kbTitle: "File server unreachable: work out from the server" },
    view: { now: "the drives still have red X's", fixedLine: "The drives are connected again.", retryAction: "opened This PC", error: "The network path was not found.", app: "File Explorer" },
    async fault(ctx, t) {
      await ctx.tx.device.update({ where: { id: t.device.id }, data: { ethernetEnabled: false, wifiEnabled: false } });
      await refreshConnectivity(t.device.id, ctx.tx);
      return { check: `share_reachable:${t.device.id}:${t.share.id}`, data: data(t) };
    },
  }),

  // 10 ── Share renamed
  share({
    id: "fs_share_renamed", title: "Share renamed; drive maps still use the old name", subcategory: "Mapped Drive", tier: "ADVANCED", symptom: "drive_missing", pickOpts: { departmentGpoOnly: true },
    consoles: ["File Server Manager", "Active Directory > Group Policy", "Windows PowerShell"],
    rootCause: "The {share} share on {server} was renamed to {newName} during a reorganisation. \"{gpo}\" still maps {letter}: to {unc}, which no longer exists.",
    paths: ["Group Policy > {gpo}: point {letter}: at \\\\{server}\\{newName}, then gpupdate /force on {host}", "File Server Manager: rename {newName} back to {share} (if the rename was a mistake)"],
    short: "{letter}: drive: network name cannot be found", description: "{name} ({username}) gets \"The network name cannot be found\" on {letter}:. The server is up — other drives work.",
    voice: ["My {letter}: drive says the network name cannot be found but my S: drive works.", "Only the {share} drive is broken."],
    guide: { direction: "One share fails with \"name not found\" while the server's other shares work. Is the share still called that?", tool: "files", affected: [{ label: "Old path", value: "{unc}" }, { label: "Current name", value: "{newName}" }], diagnosis: ["Get-SmbShare -CimSession {server} lists {newName}, not {share}.", "gpresult /r on {host}: {gpo} still maps {letter}: to {unc}."], fix: ["Update the {letter}: item in {gpo} to \\\\{server}\\{newName} and refresh policy — or rename the share back if the rename was unplanned."], powershell: ["Get-SmbShare -CimSession {server}", "Connect-Computer {host}", "gpupdate /force"], verify: ["net use on {host} shows {letter}: OK."], kbTitle: "Shares renamed or moved: fix the paths that point at them" },
    view: { now: "the {letter}: drive still says the network name can't be found", fixedLine: "{letter}: opens again.", retryAction: "tried the drive", error: "The network name cannot be found.", app: "File Explorer" },
    async fault(ctx, t) {
      const newName = `${t.share.name}-Dept`;
      if (await ctx.tx.fileShare.findFirst({ where: { server: t.share.server, name: newName } })) return null;
      const gpo = await SET_DRIVE_GPO(ctx);
      if (!gpo || (await blocked(ctx, gpo.id))) return null;
      await ctx.tx.fileShare.update({ where: { id: t.share.id }, data: { name: newName, uncPath: `\\\\${t.share.server}\\${newName}` } });
      await audit(ctx, "SIMULATED_FAULT", "FileShare", t.share.id, `${t.share.uncPath} renamed to ${newName}`);
      return { check: `drive_mapped:${t.employee.id}:${t.letter}:${t.share.id}`, data: data(t, { newName, gpo: t.gpo, gpoId: gpo.id }) };
    },
  }),

  // 11 ── Stale path
  share({
    id: "fs_stale_server_path", title: "Mapped drive points at the old file server", subcategory: "Mapped Drive", tier: "INTERMEDIATE", symptom: "drive_missing",
    consoles: ["Remote Desktop Connection (File Explorer)", "Windows PowerShell"],
    rootCause: "{name}'s own {extra}: mapping still points at {stale} — where {share} lived before it was migrated to {server}.",
    paths: ["On {host}: net use {extra}: /delete, then net use {extra}: {unc} /persistent:yes", "File Explorer: disconnect {extra}: and map it to {unc}"],
    short: "My {extra}: drive stopped working after the server move", description: "{name} ({username}) has an {extra}: drive for the team's archive. Since IT moved the file shares, it fails. {letter}: works.",
    voice: ["My {extra}: drive stopped working since the server change. {letter}: is fine.", "The {extra}: drive says the network name can't be found."],
    guide: { direction: "One personal drive fails, the policy drive to the same data works. Compare the two paths.", tool: "rdp", affected: [{ label: "Mapping", value: "{extra}: → {stale}" }], diagnosis: ["net use on {host}: {extra}: → {stale} (Unavailable); {letter}: → {unc} (OK).", "Get-SmbShare -CimSession {staleServer} has no {share} share."], fix: ["Delete the {extra}: mapping and map it to {unc}."], powershell: ["Connect-Computer {host}", "net use", "net use {extra}: /delete", "net use {extra}: {unc} /persistent:yes"], verify: ["net use shows {extra}: → {unc} OK."], kbTitle: "Shares renamed or moved: fix the paths that point at them" },
    view: { now: "the {extra}: drive still doesn't work", fixedLine: "{extra}: works again.", retryAction: "opened the drive", error: "The network name cannot be found.", app: "File Explorer" },
    async fault(ctx, t) {
      const letter = await freeLetter(ctx, t);
      const old = await ctx.tx.networkResource.findFirst({ where: { type: "FILE_SERVER", name: { not: t.server.name } } });
      if (!letter) return null;
      const staleServer = old?.name ?? srv("FS02");
      const stale = `\\\\${staleServer}\\${t.share.name}`;
      await ctx.tx.driveMapping.create({ data: { employeeId: t.employee.id, letter: `${letter}:`, uncPath: stale, persistent: true, disconnected: true } });
      return { check: `drive_mapped:${t.employee.id}:${letter}:${t.share.id}`, data: data(t, { extra: letter, stale, staleServer }) };
    },
  }),

  // 12 ── Storage full
  share({
    id: "fs_storage_full", title: "File server data volume full", subcategory: "File Server", tier: "INTERMEDIATE", symptom: "drive_missing", priority: "P2", impact: "High", urgency: "High",
    consoles: ["Network Monitoring", "File Server Manager"],
    rootCause: "Drive D: on {server}, which holds every share, is full (old shadow copies and logs), so no one can save anything.",
    paths: ["File Server Manager > {server} > Clean up D:", "File Server Manager > {server}: extend the D: volume"],
    short: "Can't save: there is not enough space on the disk", description: "{name} ({username}) can't save to {letter}: — \"There is not enough space on the disk.\" Their own computer has plenty of space.",
    voice: ["It says there isn't enough space on the disk but my laptop has loads.", "Nothing will save to the {share} drive."],
    guide: { direction: "\"Not enough space\" on a network drive is about the server's disk, not the PC's.", tool: "monitor", affected: [{ label: "Server", value: "{server}" }], diagnosis: ["Monitoring: Disk Free on {server} is Down (≥95% used).", "File Server Manager > {server}: D: has under 1 GB free; most of it isn't share data."], fix: ["Clean up D: on {server} (or extend the volume)."], verify: ["Monitoring shows Disk Free Up; saving to {letter}: works."], kbTitle: "Disk full on the file server" },
    view: { now: "it still says there isn't enough space", fixedLine: "Saving works again.", retryAction: "tried saving", error: "There is not enough space on the disk.", app: "File Explorer" },
    async fault(ctx, t) {
      const vol = await volumeUsage(t.server.name, ctx.tx);
      if (vol.capacityGB == null) return null;
      await ctx.tx.networkResource.update({ where: { id: t.server.id }, data: { diskSystemUsedGB: Math.max(0, vol.capacityGB - vol.sharesUsedGB - 0.0004) } });
      await audit(ctx, "SIMULATED_FAULT", "NetworkResource", t.server.id, `${t.server.name}: D: filled by shadow copies`);
      return { check: `share_writable:${t.share.id}`, data: data(t) };
    },
  }),

  // 13 ── Read-only when Modify needed
  share({
    id: "fs_read_not_modify", title: "Approved Modify access granted as Read", subcategory: "Permissions", tier: "BASIC", type: "REQ", symptom: "drive_missing",
    consoles: ["Active Directory Users and Computers", "File Server Manager"],
    rootCause: "{name}'s approved request for Modify on {extraShare} was fulfilled with {extraRead} instead of {extraModify}.",
    paths: ["Add {name} to {extraModify} (and remove {extraRead}, which is no longer needed)"],
    short: "Still can't edit files on {extraShare} after my access was approved", description: "{name} ({username})'s request for Modify access to {extraUnc} was approved by the share owner and marked done, but they can only open files, not save.",
    voice: ["My access was approved but I can only read the files on {extraShare}.", "It says I need permission when I try to save to {extraShare}."],
    guide: { direction: "Approved for Modify, works as Read. Check which group they were actually added to.", tool: "aduc", affected: [{ label: "Share", value: "{extraUnc}" }], diagnosis: ["Effective access for {username} on {extraShare}: Read, via {extraRead}."], fix: ["Add {name} to {extraModify}; remove {extraRead}."], powershell: ["Add-ADGroupMember -Identity {extraModify} -Members {username}", "Remove-ADGroupMember -Identity {extraRead} -Members {username}"], verify: ["Effective access is Modify."], kbTitle: "Shared drive access requests: approval and fulfilment" },
    view: { now: "I still can only read the files", fixedLine: "I can edit the files now, thanks.", retryAction: "tried saving", error: "You need permission to perform this action.", app: "File Explorer" },
    async fault(ctx, t) {
      const o = await otherShare(ctx, t);
      if (!o) return null;
      await ctx.tx.groupMembership.create({ data: { employeeId: t.employee.id, groupId: o.read.id } });
      if ((await effectiveShareAccess(t.employee.id, o.share.id, ctx.tx)).level !== "READ") return null;
      return { check: `share_access:${t.employee.id}:${o.share.id}:MODIFY`, data: data(t, { extraShare: o.share.name, extraShareId: o.share.id, extraUnc: o.share.uncPath, extraRead: o.read.name, extraModify: o.modify.name }) };
    },
  }),

  // 14 ── Subfolder denied
  share({
    id: "fs_subfolder_denied", title: "Subfolder blocks access (inheritance disabled)", subcategory: "Permissions", tier: "INTERMEDIATE", symptom: "drive_missing",
    consoles: ["File Server Manager", "Windows PowerShell"],
    rootCause: "Inheritance was turned off on {unc}\\{folder} and only IT-SystemAdmins was kept, so the team can open the share but not that folder.",
    paths: ["File Server Manager > {share} > {folder}: re-enable inheritance", "File Server Manager > {share} > {folder}: add {modifyGroup} with Modify"],
    short: "Access denied on one folder of our drive", description: "{name} ({username}) can open {letter}: but {letter}:\\{folder} says access is denied. It worked last week.",
    voice: ["I can get into the drive but the {folder} folder says access denied.", "Only {folder} is blocked, the rest of {letter}: is fine."],
    guide: { direction: "The share works; one folder doesn't. Folders can stop inheriting their parent's permissions.", tool: "files", affected: [{ label: "Folder", value: "{unc}\\{folder}" }], diagnosis: ["Get-Acl {unc}\\{folder}: inheritance Disabled; only IT-SystemAdmins listed."], fix: ["Re-enable inheritance on {folder} (or add {modifyGroup} with Modify)."], powershell: ["Get-Acl \\\\{server}\\{share}\\{folder}"], verify: ["{username} has Modify on {folder}."], kbTitle: "Subfolder access denied: inheritance and explicit entries" },
    view: { now: "{folder} still says access denied", fixedLine: "I can open {folder} again.", retryAction: "opened the folder", error: "Access is denied.", app: "File Explorer" },
    async fault(ctx, t) {
      const folder = await ctx.tx.shareItem.findFirst({ where: { shareId: t.share.id, parentId: null, isFolder: true, name: "Reports", inheritPermissions: true } });
      const admins = await ctx.tx.securityGroup.findUnique({ where: { name: "IT-SystemAdmins" } });
      if (!folder || !admins) return null;
      await ctx.tx.folderPermission.deleteMany({ where: { itemId: folder.id } });
      await ctx.tx.folderPermission.create({ data: { itemId: folder.id, groupId: admins.id, access: "FULL_CONTROL", type: "ALLOW" } });
      await ctx.tx.shareItem.update({ where: { id: folder.id }, data: { inheritPermissions: false } });
      await audit(ctx, "SIMULATED_FAULT", "FileShare", t.share.id, `${t.share.uncPath}\\${folder.name}: inheritance disabled`);
      return { check: `folder_access:${t.employee.id}:${folder.id}:MODIFY`, data: data(t, { folder: folder.name, folderId: folder.id }) };
    },
  }),

  // 15 ── Nested group wrong
  share({
    id: "fs_nested_group_wrong", title: "Department group nested in the Read group instead of Modify", subcategory: "Permissions", tier: "ADVANCED", symptom: "drive_missing",
    consoles: ["Active Directory Users and Computers", "File Server Manager", "Windows PowerShell"],
    rootCause: "During a group clean-up {deptGroup} was removed from {modifyGroup} and added to {readGroup}, so the whole department dropped to Read.",
    paths: ["ADUC: add {deptGroup} to {modifyGroup} (Members > Add group)", "Add-ADGroupMember -Identity {modifyGroup} -Members {deptGroup}"],
    short: "Whole team lost edit rights on {share}", description: "{name} ({username}) and their team can open {unc} but can't save. Individual memberships haven't changed.",
    voice: ["None of us can save to the {share} drive.", "We can see the files but not edit them, the whole team."],
    guide: { direction: "Everyone in the department, nobody's own groups changed. Look one level up: which groups contain the department group?", tool: "aduc", affected: [{ label: "Department group", value: "{deptGroup}" }], diagnosis: ["Effective access for {username}: Read via {readGroup}.", "{modifyGroup} no longer lists {deptGroup} as a member; {readGroup} does."], fix: ["Add {deptGroup} back into {modifyGroup}."], powershell: ["Get-ADGroupMember {modifyGroup}", "Add-ADGroupMember -Identity {modifyGroup} -Members {deptGroup}"], verify: ["Effective access for {username} is Modify."], kbTitle: "Shared drive access denied: check the group chain" },
    view: { now: "we still can't save", fixedLine: "We can all save again.", retryAction: "tried saving", error: "Access is denied.", app: "File Explorer" },
    async fault(ctx, t) {
      const link = await ctx.tx.nestedGroupMembership.findUnique({ where: { parentGroupId_childGroupId: { parentGroupId: t.modify.id, childGroupId: t.dept.id } } });
      if (!link) return null;
      await ctx.tx.nestedGroupMembership.delete({ where: { id: link.id } });
      await ctx.tx.nestedGroupMembership.upsert({ where: { parentGroupId_childGroupId: { parentGroupId: t.read.id, childGroupId: t.dept.id } }, update: {}, create: { parentGroupId: t.read.id, childGroupId: t.dept.id } });
      if ((await effectiveShareAccess(t.employee.id, t.share.id, ctx.tx)).level !== "READ") return null;
      await audit(ctx, "SIMULATED_FAULT", "SecurityGroup", t.modify.id, `${t.dept.name} moved from ${t.modify.name} to ${t.read.name}`);
      return { check: `share_access:${t.employee.id}:${t.share.id}:MODIFY`, data: data(t, { deptGroupId: t.dept.id, modifyGroupId: t.modify.id, readGroupId: t.read.id }) };
    },
  }),

  // 16 ── Expired temporary access
  share({
    id: "fs_temp_access_expired", title: "Temporary share access expired; extension approved", subcategory: "Permissions", tier: "BASIC", type: "REQ", symptom: "drive_missing",
    consoles: ["Active Directory Users and Computers", "Audit Log"],
    rootCause: "{name}'s 14-day Modify access to {extraShare} ended on schedule (removed from {extraModify}). The share owner approved a 30-day extension.",
    paths: ["Add {name} to {extraModify} (the approved group)"],
    short: "Lost access to {extraShare} — extension approved", description: "{name} ({username}) had temporary Modify access to {extraUnc} for a project. It expired yesterday; the share owner approved an extension (see the attached approval). Grant it again.",
    voice: ["My access to {extraShare} stopped working. My manager approved the extension.", "It worked until yesterday and now it's access denied."],
    guide: { direction: "It worked, then stopped on a date. Check the audit log for what removed it, then re-grant only what's approved.", tool: "aduc", affected: [{ label: "Share", value: "{extraUnc}" }], diagnosis: ["Audit Log: temporary access to {extraShare} expired; {username} removed from {extraModify}."], fix: ["Add {name} to {extraModify}."], powershell: ["Add-ADGroupMember -Identity {extraModify} -Members {username}"], verify: ["Effective access is Modify."], kbTitle: "Shared drive access requests: approval and fulfilment" },
    view: { now: "it still says access denied", fixedLine: "It works again, thanks.", retryAction: "opened the share", error: "Access is denied.", app: "File Explorer" },
    async fault(ctx, t) {
      const o = await otherShare(ctx, t);
      if (!o) return null;
      await ctx.tx.auditEvent.create({ data: { actorId: ctx.actor.id, actorName: "System", action: "ACCESS_REQUEST_EXPIRED", targetType: "SecurityGroup", targetId: o.modify.id, relatedId: t.employee.id, details: `Temporary MODIFY access to ${o.share.uncPath} for ${t.employee.username} expired; removed from ${o.modify.name}`, timestamp: new Date(ctx.now.getTime() - 20 * 3600_000) } });
      return { check: `share_access:${t.employee.id}:${o.share.id}:MODIFY`, data: data(t, { extraShare: o.share.name, extraShareId: o.share.id, extraUnc: o.share.uncPath, extraModify: o.modify.name }) };
    },
  }),

  // 17 ── Share inaccessible after an outage
  share({
    id: "fs_switch_after_outage", title: "Shares unreachable after a power outage (switch uplink down)", subcategory: "Network", tier: "ADVANCED", symptom: "drive_missing", priority: "P2", impact: "High", urgency: "High", multiStep: true,
    consoles: ["Network Monitoring (topology)", "Network Administration > Infrastructure"],
    rootCause: "After last night's power outage the uplink on {switch} came back with transceiver errors, so every computer behind {switch} lost the data center — the file server itself is fine.",
    paths: ["Network Administration > Infrastructure > {switch}: Reseat the uplink SFP, then start the Uplink port"],
    short: "Drives gone since the power cut", description: "{name} ({username}) and colleagues on the same floor can't open any shared drive since the power cut. Other sites are working.",
    voice: ["Since the power cut nothing on the network works on our floor.", "The drives all say network path not found, my neighbours too."],
    guide: { direction: "A group of people in one place, the server fine for others. Follow the path from their computers to the server in the topology map.", tool: "monitor", affected: [{ label: "Switch", value: "{switch}" }], diagnosis: ["Network Monitoring topology: {switch} and everything below it is red; {server} is green.", "Get-InfraEvent {switch}: uplink transceiver errors."], fix: ["Reseat the uplink SFP on {switch}.", "Start the uplink port."], powershell: ["Get-InfraService {switch}", "Get-InfraEvent {switch}"], verify: ["{switch} is Up in monitoring; {unc} opens from {host}."], kbTitle: "File server unreachable: work out from the server" },
    view: { now: "the drives still say the network path wasn't found", fixedLine: "Everything's working again on our floor.", retryAction: "tried the drive", error: "The network path was not found.", app: "File Explorer" },
    async fault(ctx, t) {
      const sw = await ctx.tx.networkResource.findUnique({ where: { name: siteSwitchFor(t.employee.officeLocation) }, include: { services: true } });
      const uplink = sw?.services.find((s) => s.name === "Uplink");
      if (!sw || !uplink || (await blocked(ctx, sw.id)) || uplink.status !== "Running" || uplink.blocker) return null;
      await ctx.tx.infraService.update({ where: { id: uplink.id }, data: { status: "Stopped", blocker: "The uplink transceiver is reporting errors since the power outage.", blockerFix: "replace-sfp" } });
      await ctx.tx.networkResource.update({ where: { id: sw.id }, data: { status: "Degraded" } });
      await ctx.tx.infraEvent.create({ data: { resourceId: sw.id, timestamp: new Date(ctx.now.getTime() - 3600_000), level: "Error", source: "Uplink", eventId: 4010, message: "Te1/0/48: transceiver errors after power restoration; link down." } });
      await audit(ctx, "SIMULATED_FAULT", "NetworkResource", sw.id, `${sw.name}: uplink down after power outage`);
      return { check: `infra_service_running:${sw.id}:Uplink&&share_reachable:${t.device.id}:${t.share.id}`, data: data(t, { switch: sw.name, switchId: sw.id }) };
    },
  }),

  // 18 ── UNC works but the mapped drive doesn't
  share({
    id: "fs_saved_credentials", title: "Mapped drive uses a disabled account's saved credentials", subcategory: "Mapped Drive", tier: "INTERMEDIATE", symptom: "drive_missing",
    consoles: ["Remote Desktop Connection (File Explorer)", "Windows PowerShell"],
    rootCause: "{name}'s {extra}: drive was mapped with \"connect using different credentials\" as {credUser}, whose account is now disabled. Typing {unc} works because that uses {name}'s own sign-in.",
    paths: ["On {host}: net use {extra}: /delete, then net use {extra}: {unc} (no /user)"],
    short: "{extra}: drive fails but the path works", description: "{name} ({username})'s {extra}: drive, set up by a former team lead, now errors. Typing {unc} in File Explorer opens fine.",
    voice: ["The {extra}: drive gives an error about an account, but if I type the address it opens.", "My old team lead set up {extra}: for me and now it doesn't work."],
    guide: { direction: "Same share, two results: by path it works, by drive letter it doesn't. What's different about how the drive connects?", tool: "rdp", affected: [{ label: "Drive", value: "{extra}: → {unc}" }], diagnosis: ["net use {extra}: on {host} shows the error \"The referenced account is currently disabled\".", "Get-SmbMapping / File Explorer: the mapping uses saved credentials for {credUser}."], fix: ["Delete {extra}: and map it again as {username}."], powershell: ["Connect-Computer {host}", "net use {extra}:", "net use {extra}: /delete", "net use {extra}: {unc} /persistent:yes"], verify: ["net use shows {extra}: OK."], kbTitle: "Mapped drives: persistent, per-user and Group Policy" },
    view: { now: "{extra}: still shows the account error", fixedLine: "{extra}: works now.", retryAction: "opened {extra}:", error: "The referenced account is currently disabled and may not be logged on to.", app: "File Explorer" },
    async fault(ctx, t) {
      const letter = await freeLetter(ctx, t);
      const cred = await ctx.tx.employee.findFirst({ where: { adEnabled: false, deletedAt: null, id: { not: t.employee.id } }, orderBy: { username: "asc" } });
      if (!letter) return null;
      // A disabled colleague's account if there is one; otherwise one removed from AD since.
      const credId = cred?.id ?? `removed-${t.employee.id}`;
      const credUser = cred?.username ?? "a former team lead's account (since removed from AD)";
      await ctx.tx.driveMapping.create({ data: { employeeId: t.employee.id, letter: `${letter}:`, uncPath: t.share.uncPath, persistent: true, credentialEmployeeId: credId } });
      return { check: `drive_mapped:${t.employee.id}:${letter}:${t.share.id}`, data: data(t, { extra: letter, credUser }) };
    },
  }),

  // 19 ── Wrong drive letter
  share({
    id: "fs_wrong_drive_letter", title: "Drive mapped to the wrong letter by policy", subcategory: "Group Policy", tier: "INTERMEDIATE", symptom: "drive_missing", pickOpts: { departmentGpoOnly: true },
    consoles: ["Active Directory > Group Policy", "Windows PowerShell"],
    rootCause: "The {share} item in \"{gpo}\" was edited to map {wrongLetter}: instead of {letter}:, breaking every shortcut and spreadsheet link that uses {letter}:\\.",
    paths: ["Group Policy > {gpo}: set the {share} item back to {letter}:, then gpupdate /force on {host}", "Map {letter}: to {unc} for {name} on {host} (a per-user workaround)"],
    short: "Our links to {letter}:\\ are broken — the drive is {wrongLetter}: now", description: "{name} ({username})'s spreadsheets link to {letter}:\\Reports, but the {share} drive now appears as {wrongLetter}:.",
    voice: ["My {share} drive turned into {wrongLetter}: and all my links are broken.", "The drive's there, but with the wrong letter."],
    guide: { direction: "The data is fine; the letter changed. Where does the letter come from?", tool: "aduc", affected: [{ label: "Policy", value: "{gpo}" }], diagnosis: ["gpresult /r on {host}: {gpo} maps {wrongLetter}: → {unc}.", "Group Policy > {gpo} > Drive maps: the {share} item uses {wrongLetter}:."], fix: ["Set the {share} item's letter back to {letter}: and refresh policy on {host}."], powershell: ["Connect-Computer {host}", "gpresult /r", "gpupdate /force"], verify: ["net use on {host} shows {letter}: → {unc}."], kbTitle: "Mapped drives: persistent, per-user and Group Policy" },
    view: { now: "the drive's still on {wrongLetter}:", fixedLine: "It's back on {letter}: and my links work.", retryAction: "opened a linked spreadsheet", error: null, app: "File Explorer" },
    async fault(ctx, t) {
      const wrong = (await freeLetter(ctx, t)) ?? null;
      if (!wrong) return null;
      const gpo = await editGpoItem(ctx, t, (item) => (item.letter = `${wrong}:`));
      if (!gpo) return null;
      await applyUserPolicy(t.employee.id, ctx.tx, ctx.now);
      return { check: `drive_mapped:${t.employee.id}:${t.letter}:${t.share.id}`, data: data(t, { wrongLetter: wrong, gpo: gpo.name, gpoId: gpo.id }) };
    },
  }),
];
