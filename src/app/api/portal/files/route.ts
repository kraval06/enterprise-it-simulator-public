import { NextRequest, NextResponse } from "next/server";
import { requireEmployee } from "@/lib/portalAuth";
import { withApiErrors } from "@/lib/api";
import { browse, explorerAction, identityForEmployee, open, thisPc, type ExplorerOp } from "@/server/services/explorerService";

/** My Files: the employee's drives and shares, from their own computer. */
export const GET = withApiErrors(async (req: NextRequest) => {
  const { employee } = await requireEmployee();
  const id = await identityForEmployee(employee.id);
  const q = new URL(req.url).searchParams;
  if (q.get("file")) return NextResponse.json({ file: await open(id, q.get("file")!) });
  if (q.get("path")) return NextResponse.json({ listing: await browse(id, q.get("path")!) });
  // Employees see what Windows would show, not the technical cause.
  return NextResponse.json(await thisPc(id, { technician: false }));
});

export const POST = withApiErrors(async (req: NextRequest) => {
  const { employee, operator } = await requireEmployee();
  const body = (await req.json()) as ExplorerOp;
  if (!["create", "write", "rename", "delete", "copy", "move", "reconnect"].includes(body.op)) return NextResponse.json({ error: "Not available from the portal." }, { status: 403 });
  return NextResponse.json((await explorerAction(await identityForEmployee(employee.id), body, operator)) ?? {});
});
