import { NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { dnsRecords, fileServers, securityGroupsForPicker } from "@/server/services/fileServerAdminService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ servers: await fileServers(), groups: await securityGroupsForPicker(), dns: await dnsRecords() });
});
