import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { listEnterpriseApps } from "@/server/services/entraAccessService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ apps: await listEnterpriseApps() });
});
