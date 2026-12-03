import { NextRequest, NextResponse } from "next/server";
import { requireOperator } from "@/lib/auth";
import { withApiErrors } from "@/lib/api";
import { applyDeviceSetting, getDeviceSettings, type DeviceSettingsAction } from "@/server/services/deviceSettingsService";

/** Windows Settings on one computer: display, Bluetooth, peripherals, printers, storage, Remote Desktop. */
export const GET = withApiErrors(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  await requireOperator();
  const { id } = await params;
  return NextResponse.json({ settings: await getDeviceSettings(id) });
});

export const PATCH = withApiErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const actor = await requireOperator();
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as DeviceSettingsAction;
  try {
    return NextResponse.json({ settings: await applyDeviceSetting(id, body, actor) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Couldn't change that setting." }, { status: 400 });
  }
});
