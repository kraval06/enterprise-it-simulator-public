import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createPolicy } from "@/server/services/policyService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  const policies = await prisma.configurationPolicy.findMany({ orderBy: { name: "asc" } });
  return NextResponse.json({ policies });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json();
  if (!body.name || !body.type) {
    return NextResponse.json({ error: "name and type are required" }, { status: 400 });
  }
  let settings: Record<string, unknown> = {};
  try {
    settings = body.settings ? JSON.parse(body.settings) : {};
  } catch {
    return NextResponse.json({ error: "settings must be valid JSON" }, { status: 400 });
  }
  const policy = await createPolicy({ name: body.name, type: body.type, description: body.description, settings, assignedGroup: body.assignedGroup }, actor);
  return NextResponse.json({ policy }, { status: 201 });
});
