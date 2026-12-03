import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createDevice } from "@/server/services/deviceService";

export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q")?.trim();
  const organizationalUnitId = searchParams.get("organizationalUnitId") ?? undefined;
  const complianceStatus = searchParams.get("complianceStatus") ?? undefined;
  const includeRetired = searchParams.get("includeRetired") === "true";

  const devices = await prisma.device.findMany({
    where: {
      AND: [
        q ? { OR: [{ hostname: { contains: q } }, { ipAddress: { contains: q } }, { assignedEmployee: { displayName: { contains: q } } }, { assignedEmployee: { username: { contains: q } } }] } : {},
        organizationalUnitId ? { organizationalUnitId } : {},
        complianceStatus ? { complianceStatus: complianceStatus as never } : {},
        includeRetired ? {} : { retired: false },
      ],
    },
    include: {
      assignedEmployee: { select: { id: true, displayName: true } },
      organizationalUnit: { select: { id: true, name: true, path: true } },
      asset: { select: { id: true, assetTag: true, manufacturer: true, model: true } },
    },
    orderBy: { hostname: "asc" },
    take: 500,
  });

  return NextResponse.json({ devices });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json();
  if (!body.hostname || !body.deviceType) {
    return NextResponse.json({ error: "hostname and deviceType are required" }, { status: 400 });
  }
  try {
    const device = await createDevice(body, actor);
    return NextResponse.json({ device }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to create device" }, { status: 400 });
  }
});
