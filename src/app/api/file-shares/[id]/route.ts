import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import * as fs from "@/server/services/fileServerAdminService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  return NextResponse.json(await fs.shareDetail((await params).id));
});

/**
 * Renaming, disabling and changing a share's settings is for administrators. Permission
 * changes are help desk work (any staff), and are audited like group changes.
 */
export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  const access = (v: unknown) => (v === null || v === "" || v === undefined ? null : String(v));
  switch (b.action) {
    case "rename":
      await fs.renameShare(id, String(b.name ?? ""), await requireOperator("ADMIN"));
      break;
    case "update": {
      const quota = b.quotaMB === undefined ? undefined : b.quotaMB === "" || b.quotaMB === null ? null : Number(b.quotaMB);
      await fs.updateShare(id, { description: b.description, localPath: b.localPath, ownerEmployeeId: b.ownerEmployeeId === undefined ? undefined : b.ownerEmployeeId || null, quotaMB: quota, enabled: b.enabled }, await requireOperator("ADMIN"));
      break;
    }
    case "share-permission":
      await fs.setSharePermission(id, String(b.groupId ?? ""), access(b.access), await requireOperator());
      break;
    case "ntfs-permission":
      await fs.setNtfsPermission(id, String(b.groupId ?? ""), access(b.access), b.type === "DENY" ? "DENY" : "ALLOW", await requireOperator());
      break;
    case "folder-permission":
      await fs.setFolderPermission(String(b.itemId ?? ""), String(b.groupId ?? ""), access(b.access), b.type === "DENY" ? "DENY" : "ALLOW", await requireOperator());
      break;
    case "inheritance":
      await fs.setFolderInheritance(String(b.itemId ?? ""), !!b.inherit, await requireOperator(), { copy: b.copy !== false });
      break;
    default:
      return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }
  return NextResponse.json(await fs.shareDetail(id));
});
