import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { setNetworkResourceStatus } from "@/server/services/networkService";

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator("ADMIN");
  const { id } = await params;
  const body = await req.json();
  if (!["Online", "Offline", "Degraded"].includes(body.status)) {
    return NextResponse.json({ error: "status must be Online, Offline, or Degraded" }, { status: 400 });
  }
  const resource = await setNetworkResourceStatus(id, body.status, actor);
  return NextResponse.json({ resource });
});
