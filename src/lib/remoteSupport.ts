/** Which device types have a Windows desktop to remote into. Shared by the server check and Intune's button. */
export function remoteDesktopSupport(device: { deviceType: string; retired: boolean }): { supported: boolean; reason: string | null } {
  if (device.retired) return { supported: false, reason: "This device is retired, so it no longer accepts remote connections." };
  if (!device.deviceType.startsWith("WINDOWS_")) {
    return { supported: false, reason: `Remote Desktop needs a Windows computer. This device is a ${device.deviceType.toLowerCase()}, which has no compatible remote desktop environment.` };
  }
  return { supported: true, reason: null };
}
