import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { linkGpoToOu, unlinkGpoFromOu } from "@/server/services/gpoService";

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json();
  if (!body.ouId) {
    return NextResponse.json({ error: "ouId is required" }, { status: 400 });
  }
  try {
    const link = await linkGpoToOu(id, body.ouId, actor);
    return NextResponse.json({ link }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to link" }, { status: 400 });
  }
});

export const DELETE = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json();
  if (!body.ouId) {
    return NextResponse.json({ error: "ouId is required" }, { status: 400 });
  }
  try {
    await unlinkGpoFromOu(id, body.ouId, actor);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to unlink" }, { status: 400 });
  }
});
