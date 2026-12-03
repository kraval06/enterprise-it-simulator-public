import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { effectiveShareAccess } from "@/server/services/fileShareService";

/** The "Effective Access" tab: what a given employee can actually do on this share. */
export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  const employeeId = new URL(req.url).searchParams.get("employeeId");
  if (!employeeId) return NextResponse.json({ error: "employeeId is required" }, { status: 400 });
  const [share, employee] = await Promise.all([
    prisma.fileShare.findUnique({ where: { id } }),
    prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true, displayName: true, username: true } }),
  ]);
  if (!share || !employee) return NextResponse.json({ error: "Share or employee not found" }, { status: 404 });
  return NextResponse.json({ share, employee, access: await effectiveShareAccess(employeeId, id) });
});
