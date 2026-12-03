import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { installDriverPackage, listDriverPackages, listDrivers, rollBackDriver, updateDriver, setDriverEnabled, uninstallDevice, scanForHardwareChanges, restartPnpDevice } from "@/server/services/driverService";

export const GET = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  const driverId = req.nextUrl.searchParams.get("packagesFor");
  if (driverId) return NextResponse.json({ packages: await listDriverPackages(id, driverId) });
  return NextResponse.json({ drivers: await listDrivers(id) });
});

/** { action: "rollback" | "update" | "enable" | "disable" | "uninstall" | "scan", driverId?, removeDriver? } */
export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const b = await req.json().catch(() => ({}));
  if (b.action !== "scan" && typeof b.driverId !== "string") return NextResponse.json({ error: "driverId is required" }, { status: 400 });
  try {
    let message: string;
    switch (b.action) {
      case "rollback":
        message = await rollBackDriver(id, b.driverId, actor);
        break;
      case "update":
        message = await updateDriver(id, b.driverId, actor);
        break;
      case "enable":
      case "disable":
        message = await setDriverEnabled(id, b.driverId, b.action === "enable", actor);
        break;
      case "uninstall":
        message = await uninstallDevice(id, b.driverId, b.removeDriver === true, actor);
        break;
      case "scan":
        message = await scanForHardwareChanges(id, actor);
        break;
      case "restart-device":
        message = await restartPnpDevice(id, b.driverId, actor);
        break;
      case "install":
        message = await installDriverPackage(id, b.driverId, String(b.packageId ?? ""), actor);
        break;
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
    return NextResponse.json({ message, drivers: await listDrivers(id) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Driver action failed" }, { status: 400 });
  }
});
