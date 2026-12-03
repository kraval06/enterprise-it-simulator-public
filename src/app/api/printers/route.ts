import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const printers = await prisma.printer.findMany({ orderBy: { name: "asc" } });
  return NextResponse.json({ printers });
});
