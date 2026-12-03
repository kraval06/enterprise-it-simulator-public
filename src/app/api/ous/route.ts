import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const ous = await prisma.organizationalUnit.findMany({ orderBy: { path: "asc" } });
  return NextResponse.json({ ous });
});
