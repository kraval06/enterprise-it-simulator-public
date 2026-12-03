import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { changePortalPassword } from "@/server/services/portalService";

export const POST = withApiErrors(async (req: NextRequest) => {
  const { operator, session } = await requireEmployee({ allowPendingPasswordChange: true });
  const body = await req.json().catch(() => ({}));
  await changePortalPassword(operator, String(body.currentPassword ?? ""), String(body.newPassword ?? ""), session.id);
  return NextResponse.json({ ok: true });
});
