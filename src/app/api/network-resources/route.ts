import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const resources = await prisma.networkResource.findMany({ orderBy: [{ type: "asc" }, { name: "asc" }] });
  return NextResponse.json({ resources });
});
