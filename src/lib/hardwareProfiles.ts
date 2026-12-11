/**
 * The hardware inside each computer model the organization owns. A device's Device Manager tree, its
 * components and the spare parts that fit it all come from here, so two models really do
 * differ: a Latitude 5440 and a ThinkPad T14 take different batteries, and a part is only
 * accepted if it lists the model and matches the spec.
 */
export type ComponentKind = "BATTERY" | "SSD" | "RAM" | "FAN" | "KEYBOARD" | "TOUCHPAD" | "DISPLAY" | "MONITOR" | "DOCK" | "USB_PORT" | "ETHERNET" | "WIFI" | "WEBCAM" | "AUDIO" | "CHARGER" | "PSU";

export const COMPONENT_LABEL: Record<ComponentKind, string> = {
  BATTERY: "Battery",
  SSD: "SSD",
  RAM: "Memory",
  FAN: "Cooling fan",
  KEYBOARD: "Keyboard",
  TOUCHPAD: "Touchpad",
  DISPLAY: "Internal display",
  MONITOR: "External monitor",
  DOCK: "Docking station",
  USB_PORT: "USB port",
  ETHERNET: "Ethernet adapter",
  WIFI: "Wi-Fi adapter",
  WEBCAM: "Webcam",
  AUDIO: "Audio hardware",
  CHARGER: "Charger",
  PSU: "Power supply",
};

/** Replacing these needs hands on the machine. Everything here is physical work. */
export const PHYSICAL_KINDS = Object.keys(COMPONENT_LABEL) as ComponentKind[];

/** The Device Manager category for each component, when it has one. */
export const COMPONENT_DEVICE_CLASS: Partial<Record<ComponentKind, string>> = {
  BATTERY: "Battery",
  SSD: "DiskDrive",
  KEYBOARD: "Keyboard",
  TOUCHPAD: "Mouse",
  DISPLAY: "Monitor",
  USB_PORT: "USB",
  ETHERNET: "Net",
  WIFI: "Net",
  WEBCAM: "Camera",
  AUDIO: "AudioEndpoint",
};

export interface ModelProfile {
  model: string;
  family: "LAPTOP" | "DESKTOP";
  maker: string;
  chipset: string;
  storageController: string;
  usbController: string;
  disk: string;
  ssdSpec: string;
  ramSpec: string;
  graphics: string;
  ethernet: string;
  wifi?: string;
  webcam?: string;
  audio: string;
  keyboard: string;
  touchpad?: string;
  panel?: string;
  battery?: { name: string; part: string; spec: string; designWh: number };
  fanPart: string;
  charger?: { part: string; spec: string };
  psu?: { part: string; spec: string };
  monitor?: string;
}

const LAPTOPS: ModelProfile[] = [
  { model: "EliteBook 840 G8", family: "LAPTOP", maker: "HP", chipset: "Intel(R) 500 Series Chipset", storageController: "Standard NVM Express Controller", usbController: "Intel(R) USB 3.20 eXtensible Host Controller", disk: "SAMSUNG MZVL2512HCJQ-000H1", ssdSpec: "NVMe M.2 2280", ramSpec: "DDR4 SODIMM 3200", graphics: "Intel(R) Iris(R) Xe Graphics", ethernet: "Intel(R) Ethernet Connection (13) I219-LM", wifi: "Intel(R) Wi-Fi 6E AX211 160MHz", webcam: "HP HD Camera", audio: "Realtek(R) Audio", keyboard: "HP Premium Keyboard (PS/2)", touchpad: "Synaptics SMBus TouchPad", panel: "AU Optronics 14\" FHD Panel", battery: { name: "HP BE03XL Primary Battery", part: "BAT-HP-BE03XL", spec: "53Wh 3-cell", designWh: 53 }, fanPart: "FAN-HP-840G8", charger: { part: "CHG-USBC-65W", spec: "65W USB-C" } },
  { model: "Latitude 5440", family: "LAPTOP", maker: "Dell", chipset: "Intel(R) 700 Series Chipset", storageController: "Intel(R) RST VMD Controller", usbController: "Intel(R) USB 3.20 eXtensible Host Controller", disk: "KIOXIA KXG80ZNV512G", ssdSpec: "NVMe M.2 2230", ramSpec: "DDR5 SODIMM 4800", graphics: "Intel(R) Iris(R) Xe Graphics", ethernet: "Intel(R) Ethernet Connection (16) I219-V", wifi: "Intel(R) Wi-Fi 6E AX211 160MHz", webcam: "Dell Integrated Webcam", audio: "Realtek(R) Audio", keyboard: "Dell Backlit Keyboard (PS/2)", touchpad: "Dell Touchpad (Precision)", panel: "BOE 14\" FHD Panel", battery: { name: "Dell GRT01 Primary Battery", part: "BAT-DL-GRT01", spec: "54Wh 3-cell", designWh: 54 }, fanPart: "FAN-DL-5440", charger: { part: "CHG-USBC-65W", spec: "65W USB-C" } },
  { model: "ThinkPad T14", family: "LAPTOP", maker: "Lenovo", chipset: "AMD Ryzen Chipset", storageController: "Standard NVM Express Controller", usbController: "AMD USB 3.10 eXtensible Host Controller", disk: "SK hynix BC901 512GB", ssdSpec: "NVMe M.2 2280", ramSpec: "DDR4 SODIMM 3200", graphics: "AMD Radeon(TM) Graphics", ethernet: "Realtek PCIe GbE Family Controller", wifi: "MediaTek Wi-Fi 6E MT7922", webcam: "Lenovo Integrated RGB Camera", audio: "Realtek(R) Audio", keyboard: "ThinkPad Keyboard with TrackPoint", touchpad: "ThinkPad UltraNav Pointing Device", panel: "Innolux 14\" WUXGA Panel", battery: { name: "Lenovo L18M3PD1 Primary Battery", part: "BAT-LN-L18M3PD1", spec: "50Wh 3-cell", designWh: 50 }, fanPart: "FAN-LN-T14", charger: { part: "CHG-USBC-65W", spec: "65W USB-C" } },
  { model: "ProBook 450 G9", family: "LAPTOP", maker: "HP", chipset: "Intel(R) 600 Series Chipset", storageController: "Standard NVM Express Controller", usbController: "Intel(R) USB 3.20 eXtensible Host Controller", disk: "WD PC SN740 512GB", ssdSpec: "NVMe M.2 2280", ramSpec: "DDR4 SODIMM 3200", graphics: "Intel(R) UHD Graphics", ethernet: "Realtek RTL8168 Gigabit Ethernet", wifi: "Intel(R) Wi-Fi 6 AX201 160MHz", webcam: "HP Wide Vision HD Camera", audio: "Realtek(R) Audio", keyboard: "HP Standard Keyboard (PS/2)", touchpad: "Synaptics SMBus TouchPad", panel: "LG Display 15.6\" FHD Panel", battery: { name: "HP HK04XL Primary Battery", part: "BAT-HP-HK04XL", spec: "45Wh 3-cell", designWh: 45 }, fanPart: "FAN-HP-450G9", charger: { part: "CHG-HPBARREL-45W", spec: "45W HP barrel" } },
  { model: "Latitude 7420", family: "LAPTOP", maker: "Dell", chipset: "Intel(R) 500 Series Chipset", storageController: "Intel(R) RST VMD Controller", usbController: "Intel(R) USB 3.20 eXtensible Host Controller", disk: "Micron 2450 512GB", ssdSpec: "NVMe M.2 2230", ramSpec: "LPDDR4x (soldered)", graphics: "Intel(R) Iris(R) Xe Graphics", ethernet: "Intel(R) Ethernet Connection (13) I219-LM", wifi: "Intel(R) Wi-Fi 6 AX201 160MHz", webcam: "Dell Integrated Webcam", audio: "Realtek(R) Audio", keyboard: "Dell Backlit Keyboard (PS/2)", touchpad: "Dell Touchpad (Precision)", panel: "Sharp 14\" FHD Panel", battery: { name: "Dell 1FXDH Primary Battery", part: "BAT-DL-1FXDH", spec: "63Wh 4-cell", designWh: 63 }, fanPart: "FAN-DL-7420", charger: { part: "CHG-USBC-65W", spec: "65W USB-C" } },
];

const DESKTOPS: ModelProfile[] = [
  { model: "OptiPlex 5000", family: "DESKTOP", maker: "Dell", chipset: "Intel(R) Q670 Chipset", storageController: "Intel(R) RST VMD Controller", usbController: "Intel(R) USB 3.20 eXtensible Host Controller", disk: "Samsung PM9B1 512GB", ssdSpec: "NVMe M.2 2280", ramSpec: "DDR4 DIMM 3200", graphics: "Intel(R) UHD Graphics 770", ethernet: "Intel(R) Ethernet Connection (17) I219-LM", audio: "Realtek(R) Audio", keyboard: "Dell KB216 USB Keyboard", fanPart: "FAN-DL-5000SFF", psu: { part: "PSU-DL-260W", spec: "260W SFF" }, monitor: "Dell UltraSharp U2422H" },
  { model: "Elite Mini 800 G9", family: "DESKTOP", maker: "HP", chipset: "Intel(R) Q670 Chipset", storageController: "Standard NVM Express Controller", usbController: "Intel(R) USB 3.20 eXtensible Host Controller", disk: "WD PC SN810 512GB", ssdSpec: "NVMe M.2 2280", ramSpec: "DDR5 SODIMM 4800", graphics: "Intel(R) UHD Graphics 770", ethernet: "Intel(R) Ethernet Connection (17) I219-LM", audio: "Realtek(R) Audio", keyboard: "HP 320K USB Keyboard", fanPart: "FAN-HP-800MINI", psu: { part: "PSU-HP-90W", spec: "90W external" }, monitor: "HP P24h G5" },
  { model: "ThinkCentre M70q", family: "DESKTOP", maker: "Lenovo", chipset: "Intel(R) B660 Chipset", storageController: "Standard NVM Express Controller", usbController: "Intel(R) USB 3.20 eXtensible Host Controller", disk: "SK hynix PC801 512GB", ssdSpec: "NVMe M.2 2280", ramSpec: "DDR4 SODIMM 3200", graphics: "Intel(R) UHD Graphics 730", ethernet: "Realtek PCIe GbE Family Controller", audio: "Realtek(R) Audio", keyboard: "Lenovo Calliope USB Keyboard", fanPart: "FAN-LN-M70Q", psu: { part: "PSU-LN-65W", spec: "65W external" }, monitor: "Samsung ViewFinity S6" },
];

export const MODEL_PROFILES = [...LAPTOPS, ...DESKTOPS];

/** The profile for an asset model; devices with no asset get the first of their family. */
export function profileFor(model: string | null | undefined, deviceType: string): ModelProfile {
  const exact = MODEL_PROFILES.find((p) => p.model === model);
  if (exact) return exact;
  return deviceType === "WINDOWS_DESKTOP" ? DESKTOPS[0] : LAPTOPS[0];
}

function stableHash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return Math.abs(h);
}

export interface ComponentSeed {
  kind: ComponentKind;
  name: string;
  partNumber: string;
  spec: string;
  metrics: Record<string, number | boolean | string>;
}

/** Healthy baseline readings for each component a computer of this model contains. */
export function componentsFor(profile: ModelProfile, deviceId: string, ramGB: number, storageGB: number): ComponentSeed[] {
  const h = stableHash(deviceId);
  const out: ComponentSeed[] = [
    { kind: "SSD", name: profile.disk, partNumber: `SSD-${profile.ssdSpec.replace(/\W+/g, "")}`, spec: profile.ssdSpec, metrics: { healthPercent: 92 + (h % 8), reallocatedSectors: 0, mediaErrors: 0, capacityGB: storageGB } },
    { kind: "RAM", name: `${ramGB} GB ${profile.ramSpec}`, partNumber: `RAM-${profile.ramSpec.replace(/\W+/g, "")}`, spec: profile.ramSpec, metrics: { capacityGB: ramGB, detectedGB: ramGB, memtestErrors: 0 } },
    { kind: "FAN", name: "System fan", partNumber: profile.fanPart, spec: "OEM", metrics: { rpm: 2100 + (h % 500), cpuTempC: 44 + (h % 12), gpuTempC: 42 + (h % 10), dustBuildup: false } },
    { kind: "KEYBOARD", name: profile.keyboard, partNumber: `KB-${profile.model.replace(/\W+/g, "")}`, spec: "OEM", metrics: { stuckKeys: 0, deadKeys: 0 } },
    { kind: "ETHERNET", name: profile.ethernet, partNumber: `NIC-${profile.family}`, spec: "1GbE", metrics: { linkSpeedMbps: 1000, linkErrors: 0 } },
    { kind: "AUDIO", name: profile.audio, partNumber: `AUD-${profile.model.replace(/\W+/g, "")}`, spec: "OEM", metrics: { outputDetected: true } },
    { kind: "USB_PORT", name: profile.usbController, partNumber: `USB-${profile.model.replace(/\W+/g, "")}`, spec: "OEM", metrics: { portsTotal: 4, portsWorking: 4 } },
  ];
  if (profile.family === "LAPTOP") {
    const b = profile.battery!;
    out.push(
      { kind: "BATTERY", name: b.name, partNumber: b.part, spec: b.spec, metrics: { healthPercent: 86 + (h % 14), cycleCount: 40 + (h % 260), designWh: b.designWh, fullChargeWh: Math.round(b.designWh * 0.9), charging: true } },
      { kind: "TOUCHPAD", name: profile.touchpad!, partNumber: `TP-${profile.model.replace(/\W+/g, "")}`, spec: "OEM", metrics: { responding: true } },
      { kind: "DISPLAY", name: profile.panel!, partNumber: `LCD-${profile.model.replace(/\W+/g, "")}`, spec: "OEM", metrics: { deadPixels: 0, backlightOk: true } },
      { kind: "WIFI", name: profile.wifi!, partNumber: "WLAN-M2-CNVIO", spec: "M.2 2230", metrics: { signalDbm: -48 - (h % 18), radioOk: true } },
      { kind: "WEBCAM", name: profile.webcam!, partNumber: `CAM-${profile.model.replace(/\W+/g, "")}`, spec: "OEM", metrics: { capturing: true } },
      { kind: "CHARGER", name: `${profile.charger!.spec} AC adapter`, partNumber: profile.charger!.part, spec: profile.charger!.spec, metrics: { outputWatts: parseInt(profile.charger!.spec, 10), acConnected: true } },
      { kind: "DOCK", name: "HP Thunderbolt Dock G4", partNumber: "DOCK-TB-G4", spec: "Thunderbolt 4", metrics: { connected: true, displaysDetected: 2, usbOk: true } }
    );
  } else {
    out.push(
      { kind: "PSU", name: `${profile.psu!.spec} power supply`, partNumber: profile.psu!.part, spec: profile.psu!.spec, metrics: { railVoltageOk: true, unexpectedShutdowns: 0 } },
      { kind: "MONITOR", name: profile.monitor!, partNumber: "MON-24-QHD", spec: "24\" DisplayPort", metrics: { signalDetected: true, deadPixels: 0 } }
    );
  }
  return out;
}

export interface SpareSeed {
  partNumber: string;
  description: string;
  kind: ComponentKind | "PRINTER_TONER" | "PRINTER_FUSER";
  models: string;
  spec: string;
  quantity: number;
  location: string;
  condition?: string;
  unitCost: number;
}

const WAREHOUSE = "IT Data Center Annex - Parts Cage";
const NORTH = "North Yard Operations Facility - IT Closet";

/** The organization's spare parts. Quantities are the starting stock, set once when the row is created. */
export const SPARE_PARTS: SpareSeed[] = [
  ...LAPTOPS.map((p, i): SpareSeed => ({ partNumber: p.battery!.part, description: `${p.battery!.name} (${p.model})`, kind: "BATTERY", models: p.model, spec: p.battery!.spec, quantity: i === 3 ? 0 : 4, location: WAREHOUSE, unitCost: 89 })),
  { partNumber: "SSD-NVMeM22280", description: "512 GB NVMe M.2 2280 SSD", kind: "SSD", models: "*", spec: "NVMe M.2 2280", quantity: 6, location: WAREHOUSE, unitCost: 72 },
  { partNumber: "SSD-NVMeM22230", description: "512 GB NVMe M.2 2230 SSD", kind: "SSD", models: "*", spec: "NVMe M.2 2230", quantity: 3, location: WAREHOUSE, unitCost: 95 },
  { partNumber: "RAM-DDR4SODIMM3200", description: "16 GB DDR4-3200 SODIMM", kind: "RAM", models: "*", spec: "DDR4 SODIMM 3200", quantity: 8, location: WAREHOUSE, unitCost: 38 },
  { partNumber: "RAM-DDR5SODIMM4800", description: "16 GB DDR5-4800 SODIMM", kind: "RAM", models: "*", spec: "DDR5 SODIMM 4800", quantity: 5, location: WAREHOUSE, unitCost: 52 },
  { partNumber: "RAM-DDR4DIMM3200", description: "16 GB DDR4-3200 DIMM", kind: "RAM", models: "*", spec: "DDR4 DIMM 3200", quantity: 5, location: NORTH, unitCost: 36 },
  ...MODEL_PROFILES.map((p): SpareSeed => ({ partNumber: p.fanPart, description: `Cooling fan assembly (${p.model})`, kind: "FAN", models: p.model, spec: "OEM", quantity: 2, location: WAREHOUSE, unitCost: 28 })),
  ...MODEL_PROFILES.map((p): SpareSeed => ({ partNumber: `KB-${p.model.replace(/\W+/g, "")}`, description: `Replacement keyboard (${p.model})`, kind: "KEYBOARD", models: p.model, spec: "OEM", quantity: 2, location: WAREHOUSE, unitCost: 41 })),
  ...LAPTOPS.map((p): SpareSeed => ({ partNumber: `TP-${p.model.replace(/\W+/g, "")}`, description: `Touchpad module (${p.model})`, kind: "TOUCHPAD", models: p.model, spec: "OEM", quantity: 2, location: WAREHOUSE, unitCost: 33 })),
  ...LAPTOPS.map((p): SpareSeed => ({ partNumber: `LCD-${p.model.replace(/\W+/g, "")}`, description: `Display panel (${p.model})`, kind: "DISPLAY", models: p.model, spec: "OEM", quantity: 1, location: WAREHOUSE, unitCost: 145 })),
  ...LAPTOPS.map((p): SpareSeed => ({ partNumber: `CAM-${p.model.replace(/\W+/g, "")}`, description: `Webcam module (${p.model})`, kind: "WEBCAM", models: p.model, spec: "OEM", quantity: 2, location: WAREHOUSE, unitCost: 24 })),
  ...MODEL_PROFILES.map((p): SpareSeed => ({ partNumber: `AUD-${p.model.replace(/\W+/g, "")}`, description: `Audio daughterboard (${p.model})`, kind: "AUDIO", models: p.model, spec: "OEM", quantity: 2, location: WAREHOUSE, condition: "Refurbished", unitCost: 30 })),
  ...MODEL_PROFILES.map((p): SpareSeed => ({ partNumber: `USB-${p.model.replace(/\W+/g, "")}`, description: `USB I/O board (${p.model})`, kind: "USB_PORT", models: p.model, spec: "OEM", quantity: 2, location: WAREHOUSE, condition: "Refurbished", unitCost: 35 })),
  { partNumber: "NIC-LAPTOP", description: "Ethernet I/O module (laptops)", kind: "ETHERNET", models: "*", spec: "1GbE", quantity: 3, location: WAREHOUSE, unitCost: 26 },
  { partNumber: "NIC-DESKTOP", description: "PCIe gigabit Ethernet adapter (desktops)", kind: "ETHERNET", models: "*", spec: "1GbE", quantity: 3, location: NORTH, unitCost: 22 },
  { partNumber: "WLAN-M2-CNVIO", description: "Wi-Fi 6E M.2 2230 module", kind: "WIFI", models: "*", spec: "M.2 2230", quantity: 4, location: WAREHOUSE, unitCost: 31 },
  { partNumber: "CHG-USBC-65W", description: "65 W USB-C AC adapter", kind: "CHARGER", models: "*", spec: "65W USB-C", quantity: 6, location: WAREHOUSE, unitCost: 34 },
  { partNumber: "CHG-HPBARREL-45W", description: "45 W HP barrel AC adapter", kind: "CHARGER", models: "ProBook 450 G9", spec: "45W HP barrel", quantity: 2, location: WAREHOUSE, unitCost: 29 },
  { partNumber: "DOCK-TB-G4", description: "HP Thunderbolt Dock G4", kind: "DOCK", models: "*", spec: "Thunderbolt 4", quantity: 3, location: WAREHOUSE, unitCost: 210 },
  { partNumber: "MON-24-QHD", description: "24\" QHD DisplayPort monitor", kind: "MONITOR", models: "*", spec: "24\" DisplayPort", quantity: 3, location: WAREHOUSE, unitCost: 189 },
  { partNumber: "PSU-DL-260W", description: "260 W SFF power supply (OptiPlex 5000)", kind: "PSU", models: "OptiPlex 5000", spec: "260W SFF", quantity: 2, location: WAREHOUSE, unitCost: 68 },
  { partNumber: "PSU-HP-90W", description: "90 W external power supply (Elite Mini)", kind: "PSU", models: "Elite Mini 800 G9", spec: "90W external", quantity: 2, location: WAREHOUSE, unitCost: 44 },
  { partNumber: "PSU-LN-65W", description: "65 W external power supply (ThinkCentre)", kind: "PSU", models: "ThinkCentre M70q", spec: "65W external", quantity: 2, location: NORTH, unitCost: 39 },
  { partNumber: "PRN-TONER-M507", description: "HP 89A black toner (LaserJet M507)", kind: "PRINTER_TONER", models: "HP LaserJet Enterprise M507", spec: "toner", quantity: 6, location: WAREHOUSE, unitCost: 118 },
  { partNumber: "PRN-FUSER-M507", description: "Fuser maintenance kit (LaserJet M507)", kind: "PRINTER_FUSER", models: "HP LaserJet Enterprise M507", spec: "fuser", quantity: 2, location: WAREHOUSE, unitCost: 245 },
  { partNumber: "PRN-TONER-ZD621", description: "Thermal ribbon (Zebra ZD621)", kind: "PRINTER_TONER", models: "Zebra ZD621 Label Printer", spec: "toner", quantity: 4, location: NORTH, unitCost: 22 },
  { partNumber: "PRN-FUSER-ZD621", description: "Printhead assembly (Zebra ZD621)", kind: "PRINTER_FUSER", models: "Zebra ZD621 Label Printer", spec: "fuser", quantity: 1, location: NORTH, unitCost: 160 },
];

/** Whether a part physically fits this computer's component. */
export function partFits(part: { kind: string; compatibleModels: string; spec: string }, component: { kind: string; spec: string; partNumber: string }, assetModel: string | null): { fits: boolean; reason: string | null } {
  if (part.kind !== component.kind) return { fits: false, reason: `That part is a ${part.kind.toLowerCase().replaceAll("_", " ")}, not a ${component.kind.toLowerCase().replaceAll("_", " ")}.` };
  if (part.compatibleModels !== "*" && (!assetModel || !part.compatibleModels.split(",").map((m) => m.trim()).includes(assetModel))) return { fits: false, reason: `That part doesn't fit a ${assetModel ?? "computer of this model"}: it's for ${part.compatibleModels}.` };
  if (part.spec !== component.spec) return { fits: false, reason: `Wrong specification: this computer needs ${component.spec}; that part is ${part.spec}.` };
  return { fits: true, reason: null };
}

/** The extra rows in Device Manager's tree for a model (drivers with real actions). */
export interface ProfilePnp {
  deviceClass: string;
  friendlyName: string;
  provider: string;
  manufacturer: string;
  hardwareId: string;
  instanceId: string;
  version: string;
  date: string;
}

export function pnpFor(p: ModelProfile): ProfilePnp[] {
  const tag = p.model.replace(/\W+/g, "").toUpperCase();
  const row = (deviceClass: string, friendlyName: string, provider: string, hardwareId: string, version: string, date: string, manufacturer = provider): ProfilePnp => ({ deviceClass, friendlyName, provider, manufacturer, hardwareId, instanceId: `${hardwareId}\\${tag}&0`, version, date });
  const rows = [
    row("DiskDrive", p.disk, "Microsoft", `SCSI\\DISK&VEN_NVME&PROD_${tag}`, "10.0.22621.1", "2026-01-06", p.maker),
    row("Storage", p.storageController, p.storageController.startsWith("Intel") ? "Intel Corporation" : "Microsoft", `PCI\\VEN_8086&DEV_A77F&${tag}`, "20.1.0.1012", "2026-02-11"),
    row("Keyboard", p.keyboard, "Microsoft", p.family === "LAPTOP" ? `ACPI\\VEN_${p.maker.toUpperCase().slice(0, 3)}&DEV_0301` : `HID\\VID_413C&PID_2113&${tag}`, "10.0.22621.2", "2026-01-06", p.maker),
    row("USB", p.usbController, p.usbController.startsWith("AMD") ? "Advanced Micro Devices, Inc." : "Intel Corporation", `PCI\\VEN_8086&DEV_A0ED&${tag}`, "10.0.22621.3", "2026-01-22"),
    row("HID", "USB Input Device", "Microsoft", `USB\\VID_046D&PID_C52B&${tag}`, "10.0.22621.1", "2026-01-06", "(Standard system devices)"),
    row("System", p.chipset, p.chipset.startsWith("AMD") ? "Advanced Micro Devices, Inc." : "INTEL", `PCI\\VEN_8086&DEV_7A04&${tag}`, "10.1.19.8", "2026-03-01"),
    row("System", "Trusted Platform Module 2.0", "Microsoft", `ACPI\\MSFT0101&${tag}`, "10.0.22621.1", "2026-01-06"),
    row("Monitor", p.panel ?? p.monitor ?? "Generic PnP Monitor", "Microsoft", `DISPLAY\\${tag}`, "10.0.22621.1", "2026-01-06", p.maker),
  ];
  if (p.family === "LAPTOP") {
    rows.push(
      row("Mouse", p.touchpad!, p.touchpad!.startsWith("Synaptics") ? "Synaptics" : p.maker, `ACPI\\SYNA3602&${tag}`, "19.5.35.6", "2026-02-20", p.maker),
      row("Battery", "Microsoft ACPI-Compliant Control Method Battery", "Microsoft", `ACPI\\PNP0C0A&${tag}`, "10.0.22621.1", "2026-01-06"),
      row("Battery", "Microsoft AC Adapter", "Microsoft", `ACPI\\ACPI0003&${tag}`, "10.0.22621.1", "2026-01-06")
    );
  } else {
    rows.push(row("Mouse", "HID-compliant mouse", "Microsoft", `HID\\VID_046D&PID_C077&${tag}`, "10.0.22621.1", "2026-01-06", "Logitech"));
  }
  return rows;
}

/**
 * Models with this component and a spare part that fits it. A replacement fault is only
 * repairable on these: a computer without an asset record (or of a model the catalog doesn't
 * know) has no model for a model-specific part to fit.
 */
export function repairableModels(kind: ComponentKind): string[] {
  return MODEL_PROFILES.filter((m) => {
    const component = componentsFor(m, "probe", 16, 512).find((c) => c.kind === kind);
    return !!component && SPARE_PARTS.some((p) => p.kind === kind && partFits({ kind: p.kind, compatibleModels: p.models, spec: p.spec }, component, m.model).fits);
  }).map((m) => m.model);
}

/** Models with no spare for this component, such as soldered memory: a fault there can't be repaired. */
export function modelsWithoutPart(kind: ComponentKind): string[] {
  return MODEL_PROFILES.filter((m) => {
    const component = componentsFor(m, "probe", 16, 512).find((c) => c.kind === kind);
    if (!component) return false;
    return !SPARE_PARTS.some((p) => p.kind === kind && partFits({ kind: p.kind, compatibleModels: p.models, spec: p.spec }, component, m.model).fits);
  }).map((m) => m.model);
}
