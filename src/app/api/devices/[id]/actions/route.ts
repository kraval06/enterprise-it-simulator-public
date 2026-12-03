import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import { simulateSyncLatency, simulatedSyncFailed } from "@/lib/simulatedLatency";
import {
  syncDevice,
  restartDevice,
  renameDevice,
  retireDevice,
  wipeDevice,
  resetDevicePasscode,
  rotateBitlockerKey,
  enableBitlocker,
  setDomainJoined,
  enrollInIntune,
  setPrimaryUser,
} from "@/server/services/deviceService";
import { setRemoteDesktopEnabled } from "@/server/services/deviceSettingsService";

const VALID_ACTIONS = [
  "sync",
  "restart",
  "rename",
  "retire",
  "wipe",
  "reset-passcode",
  "rotate-bitlocker",
  "enable-bitlocker",
  "join-domain",
  "remove-domain",
  "enable-remote-desktop",
  "enroll",
  "set-primary-user",
] as const;

export const POST = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const action = body.action as (typeof VALID_ACTIONS)[number];

  if (!VALID_ACTIONS.includes(action)) {
    return NextResponse.json({ error: `action must be one of: ${VALID_ACTIONS.join(", ")}` }, { status: 400 });
  }

  try {
    switch (action) {
      case "enroll":
        return NextResponse.json({ device: await enrollInIntune(id, actor) });
      case "set-primary-user":
        return NextResponse.json({ device: await setPrimaryUser(id, body.employeeId ?? null, actor) });
      case "sync": {
        // Simulated Intune check-in latency/failure (spec section 18) -- deliberately
        // at this API boundary, not inside syncDevice() itself; see simulatedLatency.ts.
        await simulateSyncLatency();
        if (simulatedSyncFailed()) {
          await logAudit({
            actor,
            action: "DEVICE_SYNC",
            targetType: "Device",
            targetId: id,
            details: "Device check-in failed: no response from the endpoint (simulated transient failure)",
            success: false,
          });
          return NextResponse.json(
            { error: "Device check-in failed: no response from the endpoint. It may be offline or asleep — try again." },
            { status: 502 }
          );
        }
        const { device, checks } = await syncDevice(id, actor);
        return NextResponse.json({ device, checks });
      }
      case "restart": {
        const device = await restartDevice(id, actor);
        return NextResponse.json({ device });
      }
      case "rename": {
        if (!body.hostname) return NextResponse.json({ error: "hostname is required" }, { status: 400 });
        const device = await renameDevice(id, body.hostname, actor);
        return NextResponse.json({ device });
      }
      case "retire": {
        const device = await retireDevice(id, actor);
        return NextResponse.json({ device });
      }
      case "wipe": {
        const device = await wipeDevice(id, actor);
        return NextResponse.json({ device });
      }
      case "reset-passcode": {
        const result = await resetDevicePasscode(id, actor);
        return NextResponse.json(result);
      }
      case "rotate-bitlocker": {
        const device = await rotateBitlockerKey(id, actor);
        return NextResponse.json({ device });
      }
      case "enable-bitlocker": {
        const device = await enableBitlocker(id, actor);
        return NextResponse.json({ device });
      }
      case "join-domain": {
        const device = await setDomainJoined(id, true, actor);
        return NextResponse.json({ device });
      }
      case "remove-domain": {
        const device = await setDomainJoined(id, false, actor);
        return NextResponse.json({ device });
      }
      case "enable-remote-desktop": {
        const device = await setRemoteDesktopEnabled(id, true, actor);
        return NextResponse.json({ device });
      }
    }
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Action failed" }, { status: 400 });
  }
});
