import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { addNestedGroup, removeNestedGroup } from "@/server/services/groupService";

/** { childGroupId, action: "add" | "remove" } — nests (or un-nests) a group inside this one. */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  try {
    if (b.action === "remove") await removeNestedGroup(id, String(b.childGroupId ?? ""), actor);
    else await addNestedGroup(id, String(b.childGroupId ?? ""), actor);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
});
