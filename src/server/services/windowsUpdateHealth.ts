import { prisma } from "@/lib/prisma";
import { outageState } from "@/server/services/infrastructureService";
import type { Prisma } from "@prisma/client";
import { srv } from "@/lib/org";

type Db = Prisma.TransactionClient | typeof prisma;

/** Why Windows Update can't work on this computer right now, beyond its own service: the update server, or a damaged local store. */
export async function active(deviceId: string, db: Db = prisma): Promise<string | null> {
  if ((await outageState(db)).wsusDown) return `We couldn't connect to the update service (0x80244022): the WSUS server ${srv("APP02")} isn't responding.`;
  if (await db.deviceIssue.findFirst({ where: { deviceId, kind: "WU_CACHE", clearedAt: null }, select: { id: true } })) return "There were problems installing updates (0x80248007): the update data store on this computer is damaged.";
  return null;
}
