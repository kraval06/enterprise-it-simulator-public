import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createGroup } from "@/server/services/groupService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const groups = await prisma.securityGroup.findMany({
    orderBy: { name: "asc" },
    include: { _count: { select: { members: true } } },
  });
  return NextResponse.json({ groups });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const body = await req.json();
  if (!body.name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }
  try {
    const group = await createGroup({ name: body.name, type: body.type === "DISTRIBUTION" ? "DISTRIBUTION" : "SECURITY", description: body.description }, actor);
    return NextResponse.json({ group }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to create group" }, { status: 400 });
  }
});
