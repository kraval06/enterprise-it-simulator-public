import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { createPortalAccount, listPortalAccounts } from "@/server/services/portalService";

export const GET = withApiErrors(async () => {
  await requireOperator("ADMIN");
  return NextResponse.json({ accounts: await listPortalAccounts() });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const body = await req.json().catch(() => ({}));
  const account = await createPortalAccount(String(body.employeeId ?? ""), String(body.password ?? ""), actor);
  return NextResponse.json({ account }, { status: 201 });
});
