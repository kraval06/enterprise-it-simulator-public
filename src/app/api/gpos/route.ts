import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createGpo } from "@/server/services/gpoService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const gpos = await prisma.groupPolicyObject.findMany({
    orderBy: { name: "asc" },
    include: { links: { include: { ou: { select: { id: true, name: true, path: true } } } } },
  });
  return NextResponse.json({ gpos });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json();
  if (!body.name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }
  let settings: Record<string, unknown> = {};
  try {
    settings = body.settings ? JSON.parse(body.settings) : {};
  } catch {
    return NextResponse.json({ error: "settings must be valid JSON" }, { status: 400 });
  }
  const gpo = await createGpo({ name: body.name, description: body.description, settings }, actor);
  return NextResponse.json({ gpo }, { status: 201 });
});
