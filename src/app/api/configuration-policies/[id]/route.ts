import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { updatePolicySettings, deletePolicy } from "@/server/services/policyService";

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json();
  let settings: Record<string, unknown>;
  try {
    settings = typeof body.settings === "string" ? JSON.parse(body.settings) : body.settings;
  } catch {
    return NextResponse.json({ error: "settings must be valid JSON" }, { status: 400 });
  }
  const policy = await updatePolicySettings(id, settings, actor);
  return NextResponse.json({ policy });
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  await deletePolicy(id, actor);
  return NextResponse.json({ ok: true });
});
