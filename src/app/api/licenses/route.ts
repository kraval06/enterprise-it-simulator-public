import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { listLicenses } from "@/server/services/licenseService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ licenses: await listLicenses() });
});
