import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import * as m from "@/server/services/monitoringService";

export const GET = withApiErrors(async () => {
  await requireOperator();
  return NextResponse.json(await m.monitoringDashboard());
});

/**
 * Alerts (any staff): { action: "ack", alertId, note } | { action: "ticket", alertId }.
 * Configuration (administrators): discover, add-device, remove-device, add-sensor,
 * remove-sensor, pause, resume, thresholds.
 */
export const POST = withApiErrors(async (req: NextRequest) => {
  const b = await req.json().catch(() => ({}));
  const action = String(b.action ?? "");
  if (action === "ack" || action === "ticket") {
    const actor = await requireOperator();
    if (action === "ack") await m.acknowledgeAlert(String(b.alertId ?? ""), b.note ?? null, actor);
    else return NextResponse.json({ ticket: await m.ticketFromAlert(String(b.alertId ?? ""), actor) });
    return NextResponse.json({ ok: true });
  }
  const actor = await requireOperator("ADMIN");
  switch (action) {
    case "discover": {
      const added = await m.ensureMonitoring(undefined, { discoverAll: true });
      await m.pollMonitoring(new Date(), { force: true });
      return NextResponse.json({ added });
    }
    case "add-device":
      return NextResponse.json({ device: await m.addMonitoredDevice(String(b.kind ?? ""), String(b.targetId ?? ""), actor) });
    case "remove-device":
      await m.removeMonitoredDevice(String(b.deviceId ?? ""), actor);
      break;
    case "add-sensor":
      await m.addSensor(String(b.deviceId ?? ""), String(b.type ?? ""), b.target ?? null, actor);
      break;
    case "remove-sensor":
      await m.removeSensor(String(b.sensorId ?? ""), actor);
      break;
    case "pause":
    case "resume":
      await m.setPaused({ sensorId: b.sensorId, deviceId: b.deviceId }, action === "pause", b.reason ?? null, actor);
      break;
    case "thresholds": {
      const num = (v: unknown) => (v === null || v === "" || v === undefined ? null : Number(v));
      await m.setSensorThresholds(String(b.sensorId ?? ""), { warn: num(b.warn), crit: num(b.crit) }, actor);
      break;
    }
    default:
      return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
});
