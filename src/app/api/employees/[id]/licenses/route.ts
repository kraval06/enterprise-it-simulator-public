import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { assignLicense, removeLicense } from "@/server/services/licenseService";

type Ctx = { params: Promise<{ id: string }> };

async function handle(req: NextRequest, { params }: Ctx, op: typeof assignLicense) {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  if (!body.licenseId || typeof body.licenseId !== "string") return NextResponse.json({ error: "licenseId is required" }, { status: 400 });
  try {
    await op(id, body.licenseId, actor);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "License change failed" }, { status: 400 });
  }
}

export const POST = withApiErrors((req: NextRequest, ctx: Ctx) => handle(req, ctx, assignLicense));
export const DELETE = withApiErrors((req: NextRequest, ctx: Ctx) => handle(req, ctx, removeLicense));
