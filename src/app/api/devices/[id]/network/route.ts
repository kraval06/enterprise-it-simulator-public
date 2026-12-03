import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { setNetworkAdapter, setDnsServers, setIpConfiguration } from "@/server/services/deviceService";

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json();

  try {
    let device;
    if (body.dnsServers !== undefined) {
      device = await setDnsServers(id, body.dnsServers, actor);
    }
    if (body.ethernetEnabled !== undefined || body.wifiEnabled !== undefined) {
      device = await setNetworkAdapter(id, { ethernetEnabled: body.ethernetEnabled, wifiEnabled: body.wifiEnabled }, actor);
    }
    if (body.ipMode === "dhcp" || body.ipMode === "static") {
      device = await setIpConfiguration(id, body.ipMode === "static" ? { mode: "static", ipAddress: String(body.ipAddress ?? "") } : { mode: "dhcp" }, actor);
    }
    if (!device) {
      return NextResponse.json({ error: "No recognized network fields provided" }, { status: 400 });
    }
    return NextResponse.json({ device });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 400 });
  }
});
