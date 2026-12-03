import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { addPortalComment } from "@/server/services/portalService";

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { operator, employee } = await requireEmployee();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  return NextResponse.json({ ticket: await addPortalComment(operator, employee, id, String(body.body ?? "")) }, { status: 201 });
});
