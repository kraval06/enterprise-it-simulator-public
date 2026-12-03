import { NextResponse } from "next/server";
import { withApiErrors } from "@/lib/api";
import { requireEmployee } from "@/lib/portalAuth";
import { getOwnTicket } from "@/server/services/portalService";

export const GET = withApiErrors(async (_req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { employee } = await requireEmployee();
  const { id } = await params;
  return NextResponse.json({ ticket: await getOwnTicket(employee.id, id) });
});
