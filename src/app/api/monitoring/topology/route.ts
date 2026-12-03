import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { topologyView } from "@/server/services/monitoringService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json(await topologyView());
});
