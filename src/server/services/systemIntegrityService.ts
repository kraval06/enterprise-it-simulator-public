import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator } from "@prisma/client";

/**
 * `sfc` and `DISM` against a device's modeled integrity state. As on real Windows, SFC
 * repairs protected system files from the component store (WinSxS), so it can only fix
 * them once the store is healthy; `DISM /RestoreHealth` repairs the store using Windows
 * Update as its source, so it needs the device online.
 */

async function event(deviceId: string, source: string, level: string, eventId: number, message: string) {
  await prisma.eventLogEntry.create({ data: { deviceId, level, source, eventId, message } });
}

export async function runSfc(deviceId: string, mode: "scannow" | "verifyonly", actor: Operator): Promise<string> {
  const d = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const head = "Beginning system scan.  This process will take some time.\n\nBeginning verification phase of system scan.\nVerification 100% complete.\n";
  let result: string;
  if (!d.systemFilesCorrupt) {
    result = "Windows Resource Protection did not find any integrity violations.";
  } else if (mode === "verifyonly") {
    result = "Windows Resource Protection found integrity violations. Details are included in the CBS.Log windir\\Logs\\CBS\\CBS.log.";
  } else if (d.componentStoreCorrupt) {
    result = "Windows Resource Protection found corrupt files but was unable to fix some of them.\nFor online repairs, details are included in the CBS log file located at windir\\Logs\\CBS\\CBS.log.\n(The component store the repairs come from is itself corrupt — repair it with DISM /Online /Cleanup-Image /RestoreHealth, then run sfc /scannow again.)";
    await event(deviceId, "Wininit", "Error", 1001, "Windows Resource Protection found corrupt files but was unable to fix some of them.");
  } else {
    await prisma.device.update({ where: { id: deviceId }, data: { systemFilesCorrupt: false } });
    result = "Windows Resource Protection found corrupt files and successfully repaired them.\nFor online repairs, details are included in the CBS log file located at windir\\Logs\\CBS\\CBS.log.";
    await event(deviceId, "Wininit", "Information", 1001, "Windows Resource Protection found corrupt files and successfully repaired them.");
  }
  await logAudit({ actor, action: "DEVICE_SFC", targetType: "Device", targetId: deviceId, details: `${d.hostname}: sfc /${mode} — ${result.split("\n")[0]}` });
  return head + "\n" + result;
}

export async function runDism(deviceId: string, op: "checkhealth" | "scanhealth" | "restorehealth", actor: Operator): Promise<string> {
  const d = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const head = "Deployment Image Servicing and Management tool\nVersion: 10.0.22621.2792\n\nImage Version: 10.0.22631.4317\n\n[==========================100.0%==========================]\n";
  let result: string;
  if (op === "checkhealth" || op === "scanhealth") {
    result = d.componentStoreCorrupt ? "The component store is repairable.\nThe operation completed successfully." : "No component store corruption detected.\nThe operation completed successfully.";
  } else if (!d.componentStoreCorrupt) {
    result = "The restore operation completed successfully.\nThe operation completed successfully.";
  } else if (d.onlineStatus !== "ONLINE") {
    result = "Error: 0x800f081f\n\nThe source files could not be found.\nUse the \"Source\" option to specify the location of the files that are required to restore the feature. (DISM downloads repair files from Windows Update; the device has no network connection.)";
    await logAudit({ actor, action: "DEVICE_DISM", targetType: "Device", targetId: deviceId, details: `${d.hostname}: RestoreHealth failed — offline (0x800f081f)`, success: false });
    return head + "\n" + result;
  } else {
    await prisma.device.update({ where: { id: deviceId }, data: { componentStoreCorrupt: false } });
    await event(deviceId, "Servicing", "Information", 4, "Component store corruption was repaired.");
    result = "The restore operation completed successfully.\nThe component store corruption was repaired.\nThe operation completed successfully.";
  }
  await logAudit({ actor, action: "DEVICE_DISM", targetType: "Device", targetId: deviceId, details: `${d.hostname}: DISM /${op} — ${result.split("\n")[0]}` });
  return head + "\n" + result;
}
