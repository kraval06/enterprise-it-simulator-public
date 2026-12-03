import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { deleteGroup } from "@/server/services/groupService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;

  const group = await prisma.securityGroup.findUnique({
    where: { id },
    include: {
      members: {
        include: { employee: { select: { id: true, displayName: true, jobTitle: true, department: { select: { name: true } } } } },
      },
      parentOfNested: { include: { childGroup: { select: { id: true, name: true } } } },
      childOfNested: { include: { parentGroup: { select: { id: true, name: true } } } },
    },
  });

  if (!group) {
    return NextResponse.json({ error: "Group not found" }, { status: 404 });
  }

  return NextResponse.json({ group });
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  await deleteGroup(id, actor);
  return NextResponse.json({ ok: true });
});
