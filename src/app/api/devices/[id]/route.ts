import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { deleteDevice } from "@/server/services/deviceService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;

  const device = await prisma.device.findUnique({
    where: { id },
    include: {
      assignedEmployee: { select: { id: true, displayName: true, employeeNumber: true, username: true, jobTitle: true, adEnabled: true, adLockedOut: true, entraMfaRegistered: true } },
      organizationalUnit: { select: { id: true, name: true, path: true } },
      asset: true,
      services: { orderBy: { serviceName: "asc" } },
      eventLogs: { orderBy: { timestamp: "desc" }, take: 50 },
      installedApps: true,
      firewallRules: { orderBy: { name: "asc" } },
      localUsers: { orderBy: { username: "asc" } },
      affectedTickets: { select: { id: true, number: true, shortDescription: true, status: true } },
    },
  });

  if (!device) {
    return NextResponse.json({ error: "Device not found" }, { status: 404 });
  }

  return NextResponse.json({ device });
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  try {
    await deleteDevice(id, actor);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Delete failed" }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
});
