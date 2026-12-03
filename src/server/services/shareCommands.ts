import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { org } from "@/lib/org";
import { applyUserPolicy, drivesFor, DriveError, mapDrive, normalizeLetter, policyDriveMapsFor, reconnectDrive, resolveDrivePath, unmapDrive } from "@/server/services/driveMapService";
import { aclFor, FsError, listFolder, parseUnc, testPath, type FsClient } from "@/server/services/fileServerService";
import { dnsRecords, setDnsRecord, FileServerAdminError } from "@/server/services/fileServerAdminService";
import { employeeIdForOperator } from "@/server/services/requesterPolicy";
import { loadTopology } from "@/server/services/networkTopologyService";
import type { Device, Operator } from "@prisma/client";

/**
 * Shared drive commands for the terminal: net use, the SMB cmdlets, Test-Path, Get-Acl,
 * Get-ChildItem on network paths, gpupdate/gpresult (user drive maps) and DNS records.
 *
 * Connected to a computer (Connect-Computer / -ComputerName), everything runs as the user
 * signed in there — the computer's assigned employee — from that computer, exactly like
 * opening a prompt in their session. Without a computer, it runs as the technician's own
 * account from the admin workstation in the data center. Output comes from the same
 * services Explorer and the validator use.
 */

export interface ShareCommandContext {
  actor: Operator;
  device: Device | null;
  deviceError: string | null;
}

interface Identity {
  employeeId: string | null;
  userName: string;
  deviceId: string | null;
  where: string;
}

const out = (output: string) => ({ output });

async function identity(ctx: ShareCommandContext): Promise<Identity | string> {
  if (ctx.device) {
    if (!ctx.device.assignedEmployeeId) return `No one is signed in to ${ctx.device.hostname} (it has no assigned user).`;
    const e = await prisma.employee.findUnique({ where: { id: ctx.device.assignedEmployeeId }, select: { id: true, username: true } });
    if (!e) return `${ctx.device.hostname}'s user no longer exists.`;
    return { employeeId: e.id, userName: e.username, deviceId: ctx.device.id, where: ctx.device.hostname };
  }
  const me = await employeeIdForOperator(ctx.actor);
  const e = me ? await prisma.employee.findUnique({ where: { id: me }, select: { id: true, username: true } }) : null;
  return { employeeId: e?.id ?? null, userName: e?.username ?? ctx.actor.username, deviceId: null, where: "the admin workstation" };
}

const fsClient = (id: Identity): FsClient => ({ employeeId: id.employeeId, userName: id.userName, deviceId: id.deviceId });

function winError(e: unknown) {
  if (e instanceof DriveError) return `System error ${e.winCode} has occurred.\n\n${e.message}${e.detail ? `\n\n(${e.detail})` : ""}`;
  if (e instanceof FsError) return `${e.message}${e.detail ? `\n(${e.detail})` : ""}`;
  if (e instanceof FileServerAdminError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

/** Drive-letter paths become UNC paths through the user's drives. */
async function toUnc(path: string, id: Identity) {
  if (/^[A-Za-z]:/.test(path)) {
    if (!id.employeeId) throw new DriveError(`${path.slice(0, 2)}\\ is not accessible.`, 15);
    if (/^[Cc]:/.test(path)) throw new FsError("BAD_PATH", "Local drives aren't modelled here; use a network path or a mapped drive.");
    return resolveDrivePath(id.employeeId, id.deviceId, path);
  }
  return path;
}

const pad = (s: string, n: number) => (s.length >= n ? `${s} ` : s.padEnd(n));

async function netUse(tokens: string[], ctx: ShareCommandContext, id: Identity) {
  if (!id.employeeId) return out("net use needs a signed-in user. Connect to the user's computer first: Connect-Computer <hostname>");
  const args = tokens.slice(2);
  const opts = args.filter((a) => a.startsWith("/"));
  const pos = args.filter((a) => !a.startsWith("/"));
  const del = opts.some((o) => /^\/d(elete)?$/i.test(o));
  const persistentOpt = opts.find((o) => /^\/persistent:/i.test(o));
  const userOpt = opts.find((o) => /^\/user:/i.test(o));
  try {
    if (!pos.length && !del) {
      const drives = await drivesFor(id.employeeId, id.deviceId, prisma, { markDisconnected: true });
      return out(
        [
          "New connections will be remembered.",
          "",
          "Status       Local     Remote                    Network",
          "-------------------------------------------------------------------------------",
          ...(drives.length ? drives.map((d) => `${pad(d.status === "OK" ? "OK" : d.status === "DISCONNECTED" ? "Disconnected" : "Unavailable", 13)}${pad(d.letter, 10)}${pad(d.uncPath, 26)}Microsoft Windows Network`) : ["There are no entries in the list."]),
          ...(drives.length ? ["The command completed successfully."] : []),
        ].join("\n")
      );
    }
    if (del) {
      const target = pos[0];
      if (!target) return out("The syntax of this command is:\n\nNET USE [devicename | *] [\\\\computername\\sharename] [/DELETE] [/PERSISTENT:{YES | NO}] [/USER:username]");
      if (target === "*") {
        const drives = await drivesFor(id.employeeId, id.deviceId);
        for (const d of drives) await unmapDrive(id.employeeId, d.letter, ctx.actor, prisma, id.deviceId);
        return out(drives.length ? `You have these remote connections:\n\n${drives.map((d) => `    ${d.letter}  ${d.uncPath}`).join("\n")}\n\nThe connections were deleted.\nThe command completed successfully.` : "There are no entries in the list.");
      }
      const letter = normalizeLetter(target);
      if (!letter) return out("The network connection could not be found.");
      await unmapDrive(id.employeeId, letter, ctx.actor, prisma, id.deviceId);
      return out(`${letter} was deleted successfully.`);
    }
    const [a, b] = pos;
    const letter = normalizeLetter(a);
    if (letter && !b) {
      // "net use S:" — reconnect if the user's own mapping is disconnected, else show it.
      const r = await reconnectDrive(id.employeeId, id.deviceId, letter, ctx.actor);
      if (r.reconnected) return out("The command completed successfully.");
      const d = (await drivesFor(id.employeeId, id.deviceId)).find((x) => x.letter === letter);
      if (!d) return out("System error 2250 has occurred.\n\nThe network connection could not be found.");
      return out(`Local name        ${d.letter}\nRemote name       ${d.uncPath}\nResource type     Disk\nStatus            ${d.status === "OK" ? "OK" : d.status === "DISCONNECTED" ? "Disconnected" : "Unavailable"}${d.error ? `\nError             ${d.error}` : ""}\nSource            ${d.source === "GPO" ? `Group Policy (${d.gpo})` : "User"}`);
    }
    const unc = letter ? b : a;
    if (!unc || !parseUnc(unc)) return out("System error 67 has occurred.\n\nThe network name cannot be found.");
    const persistent = persistentOpt ? /:y(es)?$/i.test(persistentOpt) : true;
    const credentialUsername = userOpt ? userOpt.slice(6) : null;
    if (!letter) {
      // Connecting without a letter only authenticates; it changes nothing that persists.
      const { probePath } = await import("@/server/services/driveMapService");
      const p = await probePath(unc, id.employeeId, id.deviceId);
      return out(p.ok ? "The command completed successfully." : `System error ${p.error === "Access is denied." ? 5 : 53} has occurred.\n\n${p.error}`);
    }
    await mapDrive(id.employeeId, id.deviceId, letter, unc, { persistent, credentialUsername }, ctx.actor);
    return out("The command completed successfully.");
  } catch (e) {
    return out(winError(e));
  }
}

async function smbMapping(cmd: string, flags: Map<string, string>, tokens: string[], ctx: ShareCommandContext, id: Identity) {
  if (!id.employeeId) return out(`${cmd} : needs a signed-in user. Connect to the user's computer first.`);
  try {
    if (cmd === "get-smbmapping") {
      const drives = await drivesFor(id.employeeId, id.deviceId, prisma, { markDisconnected: true });
      if (!drives.length) return out("");
      return out(["Status       Local Path Remote Path", "------       ---------- -----------", ...drives.map((d) => `${pad(d.status === "OK" ? "OK" : d.status === "DISCONNECTED" ? "Disconnected" : "Unavailable", 13)}${pad(d.letter, 11)}${d.uncPath}`)].join("\n"));
    }
    if (cmd === "new-smbmapping") {
      const local = flags.get("localpath") ?? tokens[1];
      const remote = flags.get("remotepath") ?? tokens[2];
      if (!local || !remote) return out("New-SmbMapping : Usage: New-SmbMapping -LocalPath S: -RemotePath \\\\server\\share [-Persistent $true] [-UserName user]");
      const persistent = (flags.get("persistent") ?? "$true").toLowerCase() !== "$false";
      await mapDrive(id.employeeId, id.deviceId, local, remote, { persistent, credentialUsername: flags.get("username") ?? null }, ctx.actor);
      const d = (await drivesFor(id.employeeId, id.deviceId)).find((x) => x.letter === normalizeLetter(local));
      return out(`Status Local Path Remote Path\n------ ---------- -----------\n${d?.status === "OK" ? "OK    " : "Unavailable"} ${normalizeLetter(local)}         ${remote}`);
    }
    // Remove-SmbMapping
    const local = flags.get("localpath") ?? tokens[1];
    if (!local) return out("Remove-SmbMapping : Usage: Remove-SmbMapping -LocalPath S: [-Force]");
    await unmapDrive(id.employeeId, local, ctx.actor, prisma, id.deviceId);
    return out("");
  } catch (e) {
    return out(`${cmd} : ${winError(e)}`);
  }
}

async function smbServerCheck(serverName: string) {
  const r = await prisma.networkResource.findFirst({ where: { name: { equals: serverName } }, include: { services: true } });
  if (!r) return { error: `The WinRM client cannot process the request: cannot find the computer ${serverName}.`, resource: null };
  const topo = await loadTopology();
  if (r.status === "Offline" || !topo.fromProbe(r.name).ok) return { error: `WinRM cannot complete the operation. Verify that ${r.name} is on and reachable on the network.`, resource: r };
  return { error: null, resource: r };
}

async function getSmbShare(cmd: string, flags: Map<string, string>, tokens: string[]) {
  const name = flags.get("name") ?? (tokens[1] && !tokens[1].startsWith("-") ? tokens[1] : undefined);
  const serverName = flags.get("cimsession") ?? flags.get("computername") ?? null;
  // Without -CimSession: the file servers that host shares (one listing, not one per server).
  const hosting = [...new Set((await prisma.fileShare.findMany({ where: name ? { name } : {}, select: { server: true } })).map((s) => s.server))];
  const servers = serverName ? [serverName] : hosting.length ? hosting : (await prisma.networkResource.findMany({ where: { type: "FILE_SERVER" }, select: { name: true }, take: 1 })).map((s) => s.name);
  const lines: string[] = [];
  for (const sv of servers) {
    const c = await smbServerCheck(sv);
    if (c.error) {
      lines.push(`${cmd} : ${c.error}`);
      continue;
    }
    const smb = c.resource!.services.find((s) => s.name === "LanmanServer");
    if (!smb || smb.status !== "Running" || smb.blocker) {
      lines.push(`${cmd} : The service has not been started. (Server service / LanmanServer on ${sv} is ${smb?.status === "Running" ? "failing" : "stopped"})`);
      continue;
    }
    const shares = await prisma.fileShare.findMany({ where: { server: c.resource!.name, ...(name ? { name } : {}) }, orderBy: { name: "asc" }, include: { sharePermissions: { include: { group: true } } } });
    if (name && !shares.length) {
      lines.push(`${cmd} : No MSFT_SMBShare objects found with property 'Name' equal to '${name}'.`);
      continue;
    }
    if (cmd === "get-smbshare") {
      if (!lines.length) lines.push("Name             ScopeName Path                      Description", "----             --------- ----                      -----------");
      for (const s of shares) lines.push(`${pad(s.name + (s.enabled ? "" : " (offline)"), 17)}*         ${pad(s.localPath, 26)}${s.description}`);
      if (!name && sv === servers.at(-1)) lines.push("ADMIN$           *         C:\\Windows                Remote Admin", "C$               *         C:\\                       Default share", "IPC$             *                                   Remote IPC");
    } else {
      if (!lines.length) lines.push("Name             ScopeName AccountName                         AccessControlType AccessRight", "----             --------- -----------                         ----------------- -----------");
      for (const s of shares) for (const p of s.sharePermissions) lines.push(`${pad(s.name, 17)}*         ${pad(`${org().shortName.toUpperCase()}\\${p.group.name}`, 36)}Allow             ${p.access === "CHANGE" ? "Change" : p.access === "FULL" ? "Full" : "Read"}`);
    }
  }
  return out(lines.join("\n"));
}

async function getChildItem(path: string, id: Identity) {
  const unc = await toUnc(path, id);
  const l = await listFolder(unc, fsClient(id));
  return [
    "",
    `    Directory: ${path}`,
    "",
    "Mode                 LastWriteTime         Length Name",
    "----                 -------------         ------ ----",
    ...l.entries.map((e) => `${e.isFolder ? "d-----" : "-a----"}        ${new Date(e.modifiedAt).toLocaleString("en-US", { hour12: false }).padEnd(22)}${(e.isFolder ? "" : String(Math.round(e.sizeBytes))).padStart(14)} ${e.name}`),
    "",
  ].join("\n");
}

async function gpupdate(ctx: ShareCommandContext, id: Identity) {
  const lines = ["Updating policy...", "", "Computer Policy update has completed successfully."];
  if (ctx.device?.organizationalUnitId) {
    const { simulateGpUpdate } = await import("@/server/services/gpoService");
    const r = await simulateGpUpdate(ctx.device.organizationalUnitId);
    lines.push(r.appliedGpos.length ? `Applied computer GPOs for ${r.ouPath}: ${r.appliedGpos.map((g) => g.name).join(", ")}` : `No Group Policy Objects are linked to ${r.ouPath}.`);
  }
  if (id.employeeId && ctx.device) {
    if (ctx.device.onlineStatus !== "ONLINE") return out("Updating policy...\n\nUser Policy could not be updated successfully. The following errors were encountered:\n\nThe processing of Group Policy failed because of lack of network connectivity to a domain controller.");
    const r = await applyUserPolicy(id.employeeId);
    await logAudit({ actor: ctx.actor, action: "GPUPDATE", targetType: "Device", targetId: ctx.device.id, relatedId: id.employeeId, details: `gpupdate /force as ${id.userName}: ${r.drives.length} drive map(s)${r.added.length ? `; added ${r.added.map((d) => d.letter).join(", ")}` : ""}${r.removed.length ? `; removed ${r.removed.map((d) => d.letter).join(", ")}` : ""}` });
    lines.push("User Policy update has completed successfully.");
    if (r.added.length || r.removed.length) lines.push("", ...r.added.map((d) => `  Drive Maps: ${d.letter} → ${d.path} (${d.gpo})`), ...r.removed.map((d) => `  Drive Maps: removed ${d.letter} (${d.path})`));
  }
  return out(lines.join("\n"));
}

async function gpresult(ctx: ShareCommandContext, id: Identity) {
  const lines = ["Microsoft (R) Windows (R) Operating System Group Policy Result tool v2.0", ""];
  if (ctx.device) {
    lines.push("COMPUTER SETTINGS", "-----------------", `    ${ctx.device.hostname}`);
    if (ctx.device.organizationalUnitId) {
      const { simulateGpUpdate } = await import("@/server/services/gpoService");
      const r = await simulateGpUpdate(ctx.device.organizationalUnitId);
      lines.push(`    OU: ${r.ouPath}`, "", "    Applied Group Policy Objects", "    -----------------------------", ...(r.appliedGpos.length ? r.appliedGpos.map((g) => `        ${g.name}`) : ["        N/A"]));
    } else lines.push("    No organizational unit assigned to this computer.");
    lines.push("");
  }
  if (id.employeeId) {
    const e = await prisma.employee.findUniqueOrThrow({ where: { id: id.employeeId }, include: { organizationalUnit: true } });
    const snap = e.gpoDrivesJson ? (JSON.parse(e.gpoDrivesJson) as { letter: string; path: string; gpo: string }[]) : null;
    const gpos = [...new Set((await policyDriveMapsFor(e.id)).map((d) => d.gpo))];
    lines.push(
      "USER SETTINGS",
      "-------------",
      `    ${org().shortName.toUpperCase()}\\${e.username}`,
      `    OU: ${e.organizationalUnit?.path ?? "(none)"}`,
      `    Last time Group Policy was applied: ${e.gpoAppliedAt ? e.gpoAppliedAt.toLocaleString() : "never"}`,
      "",
      "    Applied Group Policy Objects (drive maps)",
      "    -----------------------------",
      ...(gpos.length ? gpos.map((g) => `        ${g}`) : ["        N/A"]),
      "",
      "    Drive Maps (as last applied)",
      "    ----------",
      ...(snap?.length ? snap.map((d) => `        ${d.letter}  ${d.path}  (${d.gpo})`) : ["        N/A"]),
      "",
      "    The user is a part of the following security groups",
      "    ---------------------------------------------------",
      ...(await prisma.groupMembership.findMany({ where: { employeeId: e.id }, include: { group: true } })).map((m) => `        ${m.group.name}`)
    );
  }
  return out(lines.join("\n"));
}

/** Returns null when the command isn't a shared-drive command. */
export async function runShareCommand(first: string, tokens: string[], flags: Map<string, string>, ctx: ShareCommandContext): Promise<{ output: string } | null> {
  const sub = (tokens[1] ?? "").toLowerCase();
  const isNetUse = first === "net" && sub === "use";
  const known = ["get-smbmapping", "new-smbmapping", "remove-smbmapping", "get-smbshare", "get-smbshareaccess", "test-path", "get-acl", "get-childitem", "dir", "ls", "gci", "gpupdate", "gpresult", "get-dnsserverresourcerecord", "set-dnsserverresourcerecorda", "add-dnsserverresourcerecorda", "type", "get-content", "cat"];
  if (!isNetUse && !known.includes(first)) return null;
  // Get-ChildItem / type on local or registry paths fall through to the existing handlers.
  const pathArg = flags.get("path") ?? flags.get("literalpath") ?? tokens.slice(1).find((t) => !t.startsWith("-") && !t.startsWith("|"));
  if (["get-childitem", "dir", "ls", "gci", "type", "get-content", "cat"].includes(first) && !(pathArg && (pathArg.startsWith("\\\\") || /^[D-Zd-z]:/.test(pathArg)))) return null;
  if (["get-dnsserverresourcerecord", "set-dnsserverresourcerecorda", "add-dnsserverresourcerecorda", "get-smbshare", "get-smbshareaccess"].includes(first)) {
    if (first === "get-smbshare" || first === "get-smbshareaccess") return getSmbShare(first, flags, tokens);
    if (first === "get-dnsserverresourcerecord") {
      const name = flags.get("name");
      const recs = (await dnsRecords()).filter((r) => !name || r.name.toLowerCase() === name.toLowerCase());
      if (name && !recs.length) return out(`Get-DnsServerResourceRecord : Failed to get ${name} record in ${org().adDomain} zone.`);
      return out(["HostName                  RecordType Type       Timestamp            TimeToLive      RecordData", "--------                  ---------- ----       ---------            ----------      ----------", ...recs.map((r) => `${pad(r.name, 26)}A          1          0                    01:00:00        ${r.data}`)].join("\n"));
    }
    const name = flags.get("name");
    const ip = flags.get("ipv4address");
    if (!name || !ip) return out(`${first} : Usage: ${first === "add-dnsserverresourcerecorda" ? "Add" : "Set"}-DnsServerResourceRecordA -Name <host> -ZoneName ${org().adDomain} -IPv4Address <ip>`);
    const r = await prisma.networkResource.findFirst({ where: { name } });
    if (!r) return out(`${first} : ${name} isn't a server this simulator manages DNS for.`);
    try {
      await setDnsRecord(r.id, ip, ctx.actor);
      return out("");
    } catch (e) {
      return out(`${first} : ${winError(e)}`);
    }
  }
  if (ctx.deviceError && (first === "gpupdate" || first === "gpresult")) return out(ctx.deviceError);
  const id = await identity(ctx);
  if (typeof id === "string") return out(id);
  if (isNetUse) return netUse(tokens, ctx, id);
  if (first.endsWith("smbmapping")) return smbMapping(first, flags, tokens, ctx, id);
  if (first === "gpupdate") return gpupdate(ctx, id);
  if (first === "gpresult") return gpresult(ctx, id);
  if (!pathArg) return out(`${first} : Supply a path, e.g. ${first} \\\\server\\share or S:\\`);
  try {
    if (first === "test-path") {
      const unc = await toUnc(pathArg, id).catch(() => null);
      if (!unc) return out("False");
      return out((await testPath(unc, fsClient(id))).exists ? "True" : "False");
    }
    if (first === "get-acl") {
      const acl = await aclFor(await toUnc(pathArg, id), fsClient(id));
      const dom = org().shortName.toUpperCase();
      return out([`Path   : ${pathArg}`, `Owner  : ${acl.owner}`, `Access : ${acl.aces.map((a, i) => `${i ? "         " : ""}${dom}\\${a.identity} ${a.type === "DENY" ? "Deny" : "Allow"}  ${a.access === "FULL_CONTROL" ? "FullControl" : a.access === "MODIFY" ? "Modify, Synchronize" : "ReadAndExecute, Synchronize"}${a.inherited ? "" : " (explicit)"}`).join("\n") || "(none)"}`, `Inheritance : ${acl.inheritanceEnabled ? "Enabled" : "Disabled"}`].join("\n"));
    }
    if (first === "type" || first === "get-content" || first === "cat") {
      const { readFile } = await import("@/server/services/fileServerService");
      const f = await readFile(await toUnc(pathArg, id), fsClient(id));
      return out(f.binary ? `(${f.name} is a binary file, ${Math.round(f.sizeBytes / 1024)} KB)` : (f.content ?? ""));
    }
    return out(await getChildItem(pathArg, id));
  } catch (e) {
    const msg = winError(e);
    return out(`${first === "dir" ? "" : `${first} : `}${msg}`);
  }
}
