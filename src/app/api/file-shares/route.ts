import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { listFileShares } from "@/server/services/fileShareService";
import { createShare } from "@/server/services/fileServerAdminService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json({ shares: await listFileShares() });
});

/** New share (administrators). */
export const POST = withApiErrors(async (req: NextRequest) => {
  const actor = await requireOperator("ADMIN");
  const b = await req.json().catch(() => ({}));
  const quota = b.quotaMB === "" || b.quotaMB == null ? null : Number(b.quotaMB);
  return NextResponse.json({ share: await createShare({ server: String(b.server ?? ""), name: String(b.name ?? ""), description: b.description, localPath: b.localPath, ownerEmployeeId: b.ownerEmployeeId || null, quotaMB: quota }, actor) });
});
