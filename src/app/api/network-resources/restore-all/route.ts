import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { restoreAllNetworkResources } from "@/server/services/networkService";

/** POST: end every simulated network outage (admin only). */
export const POST = withApiErrors(async () => {
  const actor = await requireOperator("ADMIN");
  return NextResponse.json(await restoreAllNetworkResources(actor));
});
