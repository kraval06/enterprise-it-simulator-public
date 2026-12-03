import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { cleanupVolume, serverDetail, setDnsRecord, setVolumeCapacity, startServer } from "@/server/services/fileServerAdminService";

export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ name: string }> }) => {
  await requireOperator();
  const { name } = await params;
  return NextResponse.json(await serverDetail(decodeURIComponent(name)));
});

/** { action: "capacity", capacityGB } | { action: "cleanup" } | { action: "dns", ip } | { action: "power-on" } */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ name: string }> }) => {
  const actor = await requireOperator();
  const name = decodeURIComponent((await params).name);
  const b = await req.json().catch(() => ({}));
  if (b.action === "capacity") await setVolumeCapacity(name, Number(b.capacityGB), actor);
  else if (b.action === "cleanup") await cleanupVolume(name, actor);
  else if (b.action === "dns" || b.action === "power-on") {
    const { prisma } = await import("@/lib/prisma");
    const r = await prisma.networkResource.findUnique({ where: { name } });
    if (!r) return NextResponse.json({ error: "Server not found" }, { status: 404 });
    if (b.action === "dns") await setDnsRecord(r.id, String(b.ip ?? ""), actor);
    else await startServer(r.id, actor);
  } else return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  return NextResponse.json({ ok: true });
});
