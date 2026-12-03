import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { sensorDetail } from "@/server/services/monitoringService";

export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  const hours = Number(new URL(req.url).searchParams.get("hours") ?? 6);
  return NextResponse.json(await sensorDetail(id, Math.min(6, Math.max(0.25, Number.isFinite(hours) ? hours : 6)) * 3600_000));
});
