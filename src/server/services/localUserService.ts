import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator } from "@prisma/client";

export async function listLocalUsers(deviceId: string) {
  return prisma.localUser.findMany({ where: { deviceId }, orderBy: { username: "asc" } });
}

export async function findLocalUser(deviceId: string, username: string) {
  return prisma.localUser.findUnique({ where: { deviceId_username: { deviceId, username } } });
}

export async function setLocalUserEnabled(deviceId: string, username: string, enabled: boolean, actor: Operator) {
  const user = await findLocalUser(deviceId, username);
  if (!user) throw new Error(`Local user '${username}' not found on this device.`);
  const updated = await prisma.localUser.update({ where: { id: user.id }, data: { enabled } });
  await logAudit({
    actor,
    action: enabled ? "LOCAL_USER_ENABLE" : "LOCAL_USER_DISABLE",
    targetType: "LocalUser",
    targetId: user.id,
    details: `${username} on device ${deviceId} ${enabled ? "enabled" : "disabled"}`,
  });
  return updated;
}

export async function setLocalAdmin(deviceId: string, username: string, isLocalAdmin: boolean, actor: Operator) {
  const user = await findLocalUser(deviceId, username);
  if (!user) throw new Error(`Local user '${username}' not found on this device.`);
  const updated = await prisma.localUser.update({ where: { id: user.id }, data: { isLocalAdmin } });
  await logAudit({
    actor,
    action: isLocalAdmin ? "LOCAL_USER_ADD_ADMIN" : "LOCAL_USER_REMOVE_ADMIN",
    targetType: "LocalUser",
    targetId: user.id,
    details: `${username} on device ${deviceId} ${isLocalAdmin ? "added to" : "removed from"} Administrators`,
  });
  return updated;
}
