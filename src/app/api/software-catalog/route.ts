import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { prisma } from "@/lib/prisma";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const apps = await prisma.softwareCatalogApp.findMany({ orderBy: { name: "asc" } });
  return NextResponse.json({ apps });
});
