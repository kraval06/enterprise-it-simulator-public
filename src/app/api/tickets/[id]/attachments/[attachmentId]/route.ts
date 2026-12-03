import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { deleteAttachment, getAttachment } from "@/server/services/attachmentService";

type Params = { params: Promise<{ id: string; attachmentId: string }> };

/** Always served as a download with nosniff, so an uploaded file can't run in the app's origin. */
export const GET = withApiErrors(async (_req: NextRequest, { params }: Params) => {
  await requireOperator();
  const { id, attachmentId } = await params;
  const a = await getAttachment(id, attachmentId);
  if (!a) return NextResponse.json({ error: "Attachment not found" }, { status: 404 });
  return new NextResponse(new Uint8Array(a.data), {
    headers: {
      "Content-Type": a.contentType,
      "Content-Length": String(a.sizeBytes),
      "Content-Disposition": `attachment; filename="${a.fileName.replace(/"/g, "")}"`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
});

export const DELETE = withApiErrors(async (_req: NextRequest, { params }: Params) => {
  const actor = await requireOperator();
  const { id, attachmentId } = await params;
  try {
    await deleteAttachment(id, attachmentId, actor);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Delete failed" }, { status: 404 });
  }
});
