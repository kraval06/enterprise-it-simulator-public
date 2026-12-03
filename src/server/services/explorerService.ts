import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { applyUserPolicy, drivesFor, DriveError, mapDrive, primaryDeviceFor, reconnectDrive, resolveDrivePath, unmapDrive } from "@/server/services/driveMapService";
import { copyItem, createItem, deleteItem, FsError, listFolder, readFile, renameItem, writeFile, type FsClient } from "@/server/services/fileServerService";
import type { Operator } from "@prisma/client";

/**
 * File Explorer on a simulated computer (Remote Desktop) and "My Files" in the employee
 * portal. Both act as the Windows user signed in to the computer — the device's assigned
 * employee — never as the technician's simulator login, and both go through the same file
 * server, drive and policy services as net use and the validator.
 */

export interface ExplorerIdentity {
  employeeId: string;
  userName: string;
  displayName: string;
  deviceId: string | null;
  hostname: string | null;
}

export class ExplorerError extends Error {
  constructor(
    message: string,
    public status = 400,
    public winCode: number | null = null,
    public detail: string | null = null
  ) {
    super(message);
  }
}

export async function identityForDevice(deviceId: string): Promise<ExplorerIdentity> {
  const d = await prisma.device.findUnique({ where: { id: deviceId }, include: { assignedEmployee: true } });
  if (!d) throw new ExplorerError("Computer not found.", 404);
  if (!d.assignedEmployee) throw new ExplorerError(`No one is signed in to ${d.hostname}.`, 409);
  return { employeeId: d.assignedEmployee.id, userName: d.assignedEmployee.username, displayName: d.assignedEmployee.displayName, deviceId: d.id, hostname: d.hostname };
}

export async function identityForEmployee(employeeId: string): Promise<ExplorerIdentity> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
  const d = await primaryDeviceFor(employeeId);
  return { employeeId: e.id, userName: e.username, displayName: e.displayName, deviceId: d?.id ?? null, hostname: d?.hostname ?? null };
}

const client = (id: ExplorerIdentity, actor?: Operator): FsClient => ({ employeeId: id.employeeId, userName: id.userName, deviceId: id.deviceId, actorName: actor && actor.role !== "EMPLOYEE" ? actor.displayName : undefined });

function translate(e: unknown): never {
  if (e instanceof FsError) throw new ExplorerError(e.message, e.code === "ACCESS_DENIED" ? 403 : e.code === "FILE_NOT_FOUND" || e.code === "PATH_NOT_FOUND" || e.code === "NAME_NOT_FOUND" ? 404 : 400, e.winCode, e.detail);
  if (e instanceof DriveError) throw new ExplorerError(e.message, 400, e.winCode, e.detail);
  throw e;
}

async function unc(id: ExplorerIdentity, path: string) {
  try {
    return await resolveDrivePath(id.employeeId, id.deviceId, path);
  } catch (e) {
    translate(e);
  }
}

/**
 * "This PC" and "Network": the user's drive letters (what Windows shows, plus the real cause
 * for technicians when `technician`), and the shares each file server offers. Browsing the
 * network list needs the computer to reach the server; opening a share checks access.
 */
export async function thisPc(id: ExplorerIdentity, opts: { technician: boolean }) {
  const drives = await drivesFor(id.employeeId, id.deviceId, prisma, { markDisconnected: true });
  const device = id.deviceId ? await prisma.device.findUnique({ where: { id: id.deviceId }, select: { onlineStatus: true } }) : null;
  const shares = await prisma.fileShare.findMany({ where: { enabled: true }, orderBy: [{ server: "asc" }, { name: "asc" }], select: { name: true, server: true, uncPath: true, description: true } });
  const servers = [...new Set(shares.map((s) => s.server))].map((server) => ({ server, shares: shares.filter((s) => s.server === server).map(({ name, uncPath, description }) => ({ name, uncPath, description })) }));
  return {
    computer: id.hostname,
    user: { displayName: id.displayName, username: id.userName },
    online: device ? device.onlineStatus === "ONLINE" : true,
    drives: opts.technician ? drives : drives.map((d) => ({ ...d, detail: undefined, credentialUser: undefined })),
    network: servers,
  };
}

export async function browse(id: ExplorerIdentity, path: string) {
  try {
    // Opening a disconnected drive tries to reconnect it, as Explorer does.
    const m = /^([A-Za-z]):/.exec(path);
    if (m) await reconnectDrive(id.employeeId, id.deviceId, m[1], null);
    return await listFolder(await unc(id, path), client(id));
  } catch (e) {
    translate(e);
  }
}

export async function open(id: ExplorerIdentity, path: string) {
  try {
    return await readFile(await unc(id, path), client(id));
  } catch (e) {
    translate(e);
  }
}

export type ExplorerOp =
  | { op: "create"; folder: string; name: string; isFolder: boolean; content?: string }
  | { op: "write"; path: string; content: string }
  | { op: "rename"; path: string; name: string }
  | { op: "delete"; path: string }
  | { op: "copy" | "move"; path: string; destination: string }
  | { op: "map"; letter: string; uncPath: string; persistent?: boolean; username?: string | null }
  | { op: "unmap"; letter: string }
  | { op: "reconnect"; letter: string }
  | { op: "gpupdate" };

export async function explorerAction(id: ExplorerIdentity, body: ExplorerOp, actor: Operator) {
  try {
    const c = client(id, actor);
    switch (body.op) {
      case "create":
        return { item: await createItem(await unc(id, body.folder), { name: body.name, isFolder: !!body.isFolder, content: body.content }, c) };
      case "write":
        return { item: await writeFile(await unc(id, body.path), body.content ?? "", c) };
      case "rename":
        return { item: await renameItem(await unc(id, body.path), body.name, c) };
      case "delete":
        return { deleted: await deleteItem(await unc(id, body.path), c) };
      case "copy":
      case "move":
        return { item: await copyItem(await unc(id, body.path), await unc(id, body.destination), c, { move: body.op === "move" }) };
      case "map":
        await mapDrive(id.employeeId, id.deviceId, body.letter, body.uncPath, { persistent: body.persistent ?? true, credentialUsername: body.username || null }, actor);
        return { drives: await drivesFor(id.employeeId, id.deviceId) };
      case "unmap":
        await unmapDrive(id.employeeId, body.letter, actor, prisma, id.deviceId);
        return { drives: await drivesFor(id.employeeId, id.deviceId) };
      case "reconnect": {
        const r = await reconnectDrive(id.employeeId, id.deviceId, body.letter, actor);
        if (!r.reconnected && r.error) throw new ExplorerError(r.error, 400, null, "detail" in r ? (r.detail ?? null) : null);
        return { drives: await drivesFor(id.employeeId, id.deviceId) };
      }
      case "gpupdate": {
        if (id.deviceId) {
          const d = await prisma.device.findUniqueOrThrow({ where: { id: id.deviceId } });
          if (d.onlineStatus !== "ONLINE") throw new ExplorerError("Group Policy couldn't be updated: no network connectivity to a domain controller.", 409);
        }
        const r = await applyUserPolicy(id.employeeId);
        await logAudit({ actor, action: "GPUPDATE", targetType: "Device", targetId: id.deviceId ?? id.employeeId, relatedId: id.employeeId, details: `gpupdate /force as ${id.userName}: ${r.drives.length} drive map(s)` });
        return { added: r.added, removed: r.removed, drives: await drivesFor(id.employeeId, id.deviceId) };
      }
      default:
        throw new ExplorerError("Unknown action.");
    }
  } catch (e) {
    translate(e);
  }
}
