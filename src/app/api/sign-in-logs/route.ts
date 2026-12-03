import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async (req: NextRequest) => {
  await requireOperator();
  const { searchParams } = new URL(req.url);
  const result = searchParams.get("result") ?? undefined;
  const employeeId = searchParams.get("employeeId") ?? undefined;
  const q = searchParams.get("q")?.trim();

  const logs = await prisma.signInLog.findMany({
    where: {
      AND: [
        result ? { result } : {},
        employeeId ? { employeeId } : {},
        q
          ? {
              OR: [
                { application: { contains: q } },
                { location: { contains: q } },
                { employee: { displayName: { contains: q } } },
              ],
            }
          : {},
      ],
    },
    include: { employee: { select: { id: true, displayName: true, username: true } } },
    orderBy: { timestamp: "desc" },
    take: 200,
  });

  return NextResponse.json({ logs });
});
