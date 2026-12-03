/**
 * The Plug and Play devices on the organization's Windows image and the driver versions that exist
 * for each. A version flagged `problemCode` is a known-bad release: whenever a device
 * runs it, Device Manager shows that code. Newer versions published through Windows
 * Update carry `wuKb` — "Update driver > Search automatically" installs them via WU.
 */
export interface DriverVersion {
  version: string;
  date: string; // ISO
  problemCode?: number;
  note?: string;
  wuKb?: string;
  /** Takes effect only after the computer restarts. */
  requiresRestart?: boolean;
}

export interface CatalogDevice {
  deviceClass: string;
  instanceId: string;
  friendlyName: string;
  provider: string;
  laptopOnly: boolean;
  /** Network adapters map onto the device's Ethernet/Wi-Fi switches. */
  adapter?: "ethernetEnabled" | "wifiEnabled";
  baseline: string;
  baselinePrevious: string | null;
  versions: DriverVersion[];
}

export const DRIVER_CATALOG: CatalogDevice[] = [
  {
    deviceClass: "Display",
    instanceId: "PCI\\VEN_8086&DEV_A7A0&SUBSYS_0B141028\\3&11583659&0&10",
    friendlyName: "Intel(R) Iris(R) Xe Graphics",
    provider: "Intel Corporation",
    laptopOnly: false,
    baseline: "31.0.101.5186",
    baselinePrevious: "31.0.101.4502",
    versions: [
      { version: "31.0.101.4502", date: "2026-03-10" },
      { version: "31.0.101.5186", date: "2026-06-02" },
      { version: "31.0.101.5333", date: "2026-08-18", problemCode: 43, note: "Known issue: external displays on USB-C docks go black and the adapter reports Code 43." },
      { version: "31.0.101.5590", date: "2026-09-22", wuKb: "DRV-31.0.101.5590", note: "Fixes the dock display issue introduced in 31.0.101.5333." },
    ],
  },
  {
    deviceClass: "Net",
    instanceId: "PCI\\VEN_8086&DEV_15FB&SUBSYS_0B141028\\3&11583659&0&FE",
    friendlyName: "Intel(R) Ethernet Connection (13) I219-LM",
    provider: "Intel",
    laptopOnly: false,
    adapter: "ethernetEnabled",
    baseline: "12.19.2.45",
    baselinePrevious: null,
    versions: [
      { version: "12.18.9.7", date: "2025-11-04" },
      { version: "12.19.2.45", date: "2026-02-14" },
      { version: "12.19.3.0", date: "2026-08-30", problemCode: 10, note: "Known issue: the adapter fails to start on some chipsets (Code 10). Roll back to 12.19.2.45." },
    ],
  },
  {
    deviceClass: "Net",
    instanceId: "PCI\\VEN_8086&DEV_51F1&SUBSYS_00948086\\3&11583659&0&A3",
    friendlyName: "Intel(R) Wi-Fi 6E AX211 160MHz",
    provider: "Intel",
    laptopOnly: true,
    adapter: "wifiEnabled",
    baseline: "23.60.0.10",
    baselinePrevious: "23.40.0.4",
    versions: [
      { version: "23.40.0.4", date: "2026-01-20" },
      { version: "23.60.0.10", date: "2026-05-28" },
      { version: "23.70.0.3", date: "2026-09-02", problemCode: 43, note: "Known issue: the Wi-Fi radio stops after resume from sleep (Code 43). Roll back to the previous driver." },
    ],
  },
  {
    deviceClass: "Camera",
    instanceId: "USB\\VID_0BDA&PID_5634&MI_00\\6&2F8C1D3A&0&0000",
    friendlyName: "Integrated Webcam",
    provider: "Realtek Semiconductor Corp.",
    laptopOnly: true,
    baseline: "10.0.22000.20338",
    baselinePrevious: null,
    versions: [{ version: "10.0.22000.20338", date: "2026-04-03" }],
  },
  {
    deviceClass: "AudioEndpoint",
    instanceId: "INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0257&SUBSYS_10280B14\\4&1D4B4C2&0&0001",
    friendlyName: "Realtek(R) Audio",
    provider: "Realtek Semiconductor Corp.",
    laptopOnly: false,
    baseline: "6.0.9549.1",
    baselinePrevious: null,
    versions: [
      { version: "6.0.9400.1", date: "2025-08-12", problemCode: 10, note: "Outdated: this release fails to start on the current Windows build (Code 10). Update the driver." },
      { version: "6.0.9549.1", date: "2026-03-30" },
      { version: "6.0.9600.1", date: "2026-07-19", requiresRestart: true, note: "Current release. Needs a restart to finish installing." },
    ],
  },
  {
    deviceClass: "Bluetooth",
    instanceId: "USB\\VID_8087&PID_0033\\5&1B8E3F2A&0&10",
    friendlyName: "Intel(R) Wireless Bluetooth(R)",
    provider: "Intel Corporation",
    laptopOnly: true,
    baseline: "23.60.0.1",
    baselinePrevious: null,
    versions: [{ version: "23.60.0.1", date: "2026-05-28" }],
  },
];

export const catalogDevice = (instanceId: string) => DRIVER_CATALOG.find((d) => d.instanceId === instanceId);

/** Device Manager categories, in the order Windows lists them. */
export const DEVICE_CATEGORIES: { deviceClass: string; label: string }[] = [
  { deviceClass: "Battery", label: "Batteries" },
  { deviceClass: "Bluetooth", label: "Bluetooth" },
  { deviceClass: "Camera", label: "Cameras" },
  { deviceClass: "DiskDrive", label: "Disk drives" },
  { deviceClass: "Display", label: "Display adapters" },
  { deviceClass: "HID", label: "Human Interface Devices" },
  { deviceClass: "Keyboard", label: "Keyboards" },
  { deviceClass: "Mouse", label: "Mice and other pointing devices" },
  { deviceClass: "Monitor", label: "Monitors" },
  { deviceClass: "Net", label: "Network adapters" },
  { deviceClass: "PrintQueue", label: "Print queues" },
  { deviceClass: "AudioEndpoint", label: "Sound, video and game controllers" },
  { deviceClass: "Storage", label: "Storage controllers" },
  { deviceClass: "System", label: "System devices" },
  { deviceClass: "USB", label: "Universal Serial Bus controllers" },
];

export interface DriverPackage {
  id: string;
  deviceName: string;
  provider: string;
  version: string;
  date: string;
  compatible: boolean;
  known: string | null;
  requiresRestart: boolean;
}

/** "Browse my computer for drivers": the driver store, including packages for other hardware of the same class. */
export function driverPackagesFor(instanceId: string, deviceClass: string): DriverPackage[] {
  return DRIVER_CATALOG.filter((d) => d.deviceClass === deviceClass).flatMap((d) =>
    d.versions.map((v) => ({
      id: `${d.instanceId}|${v.version}`,
      deviceName: d.friendlyName,
      provider: d.provider,
      version: v.version,
      date: v.date,
      compatible: d.instanceId === instanceId,
      known: v.note ?? null,
      requiresRestart: !!v.requiresRestart,
    }))
  );
}
export const catalogVersion = (instanceId: string, version: string) => catalogDevice(instanceId)?.versions.find((v) => v.version === version);

/** The newest version without a known problem, if it's newer than `current`. */
export function newerGoodVersion(instanceId: string, current: string): DriverVersion | null {
  const dev = catalogDevice(instanceId);
  if (!dev) return null;
  const good = dev.versions.filter((v) => !v.problemCode).sort((a, b) => b.date.localeCompare(a.date))[0];
  const cur = dev.versions.find((v) => v.version === current);
  return good && (!cur || good.date > cur.date) ? good : null;
}

export const PROBLEM_TEXT: Record<number, string> = {
  0: "This device is working properly.",
  10: "This device cannot start. (Code 10)",
  22: "This device is disabled. (Code 22)",
  28: "The drivers for this device are not installed. (Code 28)",
  31: "This device is not working properly because Windows cannot load the drivers required for this device. (Code 31)",
  39: "Windows cannot load the device driver for this hardware. The driver may be corrupted or missing. (Code 39)",
  43: "Windows has stopped this device because it has reported problems. (Code 43)",
};

/** The laptop's built-in card reader, which depends on the USBSTOR driver (see registry.ts). */
export const USB_STORAGE_DEVICE = {
  instanceId: "USB\\VID_0BDA&PID_0129\\20100201396000000",
  friendlyName: "USB Mass Storage Device (Realtek USB 3.0 Card Reader)",
  provider: "Microsoft",
  version: "10.0.22621.1",
};
