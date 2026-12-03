import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { getSimulationStatus } from "@/server/services/simulationService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json(await getSimulationStatus());
});
