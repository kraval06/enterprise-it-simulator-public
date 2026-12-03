import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { gpoDriveMaps, setGpoDriveMaps, type GpoDriveItem } from "@/server/services/gpoService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  return NextResponse.json({ drives: await gpoDriveMaps((await params).id) });
});

/** Drive map preference items are help desk work (any staff); every change is audited. */
export const PUT = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const b = await req.json().catch(() => ({}));
  if (!Array.isArray(b.drives)) return NextResponse.json({ error: "drives must be a list" }, { status: 400 });
  try {
    return NextResponse.json({ drives: await setGpoDriveMaps((await params).id, b.drives as GpoDriveItem[], actor) });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
});
