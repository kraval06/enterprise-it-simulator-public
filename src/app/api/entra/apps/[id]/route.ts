import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { updateEnterpriseApp } from "@/server/services/entraAccessService";

/** { assignmentRequired?, requireCompliantDevice?, enabled? } (booleans). */
export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const input: { assignmentRequired?: boolean; requireCompliantDevice?: boolean; enabled?: boolean } = {};
  for (const k of ["assignmentRequired", "requireCompliantDevice", "enabled"] as const) if (typeof body[k] === "boolean") input[k] = body[k];
  if (!Object.keys(input).length) return NextResponse.json({ error: "Provide assignmentRequired, requireCompliantDevice or enabled (boolean)" }, { status: 400 });
  try {
    return NextResponse.json({ app: await updateEnterpriseApp(id, input, actor) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Request failed" }, { status: 400 });
  }
});
