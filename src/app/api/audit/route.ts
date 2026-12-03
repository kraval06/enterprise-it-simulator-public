import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async () => {
  // Visible to any authenticated operator; destructive actions remain admin-gated elsewhere.
  await requireOperator();
  const events = await prisma.auditEvent.findMany({
    orderBy: { timestamp: "desc" },
    take: 200,
  });
  return NextResponse.json({ events });
});
