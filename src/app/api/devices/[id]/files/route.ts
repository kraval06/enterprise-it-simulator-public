import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { thisPc, browse, explorerAction, identityForDevice, open, type ExplorerOp } from "@/server/services/explorerService";

/** File Explorer on this computer, as its signed-in user. ?path= lists a folder; ?file= opens a file. */
export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const id = await identityForDevice((await params).id);
  const q = new URL(req.url).searchParams;
  if (q.get("file")) return NextResponse.json({ file: await open(id, q.get("file")!) });
  if (q.get("path")) return NextResponse.json({ listing: await browse(id, q.get("path")!) });
  return NextResponse.json(await thisPc(id, { technician: true }));
});

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const id = await identityForDevice((await params).id);
  return NextResponse.json((await explorerAction(id, (await req.json()) as ExplorerOp, actor)) ?? {});
});
