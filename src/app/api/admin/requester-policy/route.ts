import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { getRequesterPolicy } from "@/server/services/requesterPolicy";

/** The requester rule is fixed (see requesterPolicy.ts); this only describes it. */
export const GET = withApiErrors(async () => {
  await requireOperator("ADMIN");
  return NextResponse.json(await getRequesterPolicy());
});
