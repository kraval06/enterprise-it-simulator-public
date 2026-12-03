import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;

  const asset = await prisma.asset.findUnique({
    where: { id },
    include: {
      assignedEmployee: { select: { id: true, displayName: true, employeeNumber: true, department: { select: { name: true } } } },
      device: true,
      maintenanceHistory: { orderBy: { createdAt: "desc" } },
      relatedTickets: { select: { id: true, number: true, shortDescription: true, status: true } },
    },
  });

  if (!asset) {
    return NextResponse.json({ error: "Asset not found" }, { status: 404 });
  }

  return NextResponse.json({ asset });
});
