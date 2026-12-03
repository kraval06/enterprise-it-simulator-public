import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q")?.trim();
  const category = searchParams.get("category") ?? undefined;
  const status = searchParams.get("status") ?? undefined;

  const assets = await prisma.asset.findMany({
    where: {
      AND: [
        q
          ? {
              OR: [
                { assetTag: { contains: q } },
                { serialNumber: { contains: q } },
                { manufacturer: { contains: q } },
                { model: { contains: q } },
                { device: { hostname: { contains: q } } },
                { assignedEmployee: { displayName: { contains: q } } },
                { assignedEmployee: { username: { contains: q } } },
              ],
            }
          : {},
        category ? { category: category as never } : {},
        status ? { status: status as never } : {},
      ],
    },
    include: {
      assignedEmployee: { select: { id: true, displayName: true, department: { select: { name: true } } } },
      device: { select: { id: true, hostname: true, complianceStatus: true } },
    },
    orderBy: { assetTag: "asc" },
    take: 500,
  });

  return NextResponse.json({ assets });
});
