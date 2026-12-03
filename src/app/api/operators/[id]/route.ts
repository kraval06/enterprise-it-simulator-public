import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { setOperatorRole, deleteOperator } from "@/server/services/operatorService";

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json();
  if (body.role !== "ADMIN" && body.role !== "TECHNICIAN") {
    return NextResponse.json({ error: "role must be ADMIN or TECHNICIAN" }, { status: 400 });
  }
  try {
    const operator = await setOperatorRole(id, body.role, actor);
    return NextResponse.json({ operator });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to update role" }, { status: 400 });
  }
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  try {
    return NextResponse.json({ ok: true, ...(await deleteOperator(id, actor)) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to delete operator" }, { status: 400 });
  }
});
