import { NextRequest, NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { markNotificationRead, notificationsFor } from "@/server/services/majorIncidentService";

export const GET = withApiErrors(async () => {
  const { employee } = await requireEmployee();
  return NextResponse.json({ notifications: await notificationsFor(employee.id) });
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const { employee } = await requireEmployee();
  const b = await req.json().catch(() => ({}));
  await markNotificationRead(String(b.id ?? ""), employee.id);
  return NextResponse.json({ notifications: await notificationsFor(employee.id) });
});
