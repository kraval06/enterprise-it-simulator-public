import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { listSpareParts, orderPart } from "@/server/services/hardwareService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ parts: await listSpareParts() });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator();
  const b = await req.json().catch(() => ({}));
  const r = await orderPart(String(b.partId ?? ""), actor);
  return NextResponse.json({ message: r.message, parts: await listSpareParts() });
});
