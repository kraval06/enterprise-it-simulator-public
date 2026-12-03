import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { setDnsServers, setServiceStartType } from "@/server/services/deviceService";
import { setRemoteDesktopEnabled } from "@/server/services/deviceSettingsService";
import type { Device, DeviceService, Operator, Prisma } from "@prisma/client";
import { org } from "@/lib/org";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Registry Editor for a managed device. HKLM is built per device from its real state:
 * values that Windows derives from something the simulator models are *mapped* — a
 * service's `Start` is its startup type, Tcpip `NameServer` is its DNS servers — so
 * reading shows live state and writing goes through the same service functions as every
 * other console. Read-only values (computer name, OS build) explain where to change them.
 * Everything else is an image default, and only the differences are stored
 * (`RegistryValue`, with a DELETED tombstone for a removed default).
 */

export const REG_TYPES = ["REG_SZ", "REG_EXPAND_SZ", "REG_MULTI_SZ", "REG_DWORD", "REG_QWORD"] as const;
export type RegType = (typeof REG_TYPES)[number];

export const USBSTOR_PATH = "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR";
const SERVICES_PATH = "HKLM\\SYSTEM\\CurrentControlSet\\Services";
const TCPIP_PARAMS = `${SERVICES_PATH}\\Tcpip\\Parameters`;
const START_TO_TYPE: Record<number, "Automatic" | "Manual" | "Disabled"> = { 2: "Automatic", 3: "Manual", 4: "Disabled" };
const TYPE_TO_START: Record<string, number> = { Automatic: 2, Manual: 3, Disabled: 4 };

interface DefaultValue {
  name: string;
  type: RegType;
  data: string;
  /** Why the value can't be edited here, if it can't. */
  readOnly?: string;
  mapped?: { kind: "serviceStart"; service: string } | { kind: "dns" } | { kind: "rdp" };
}

export interface RegistryValueView {
  name: string;
  type: string;
  data: string;
  source: "default" | "modified" | "custom" | "live";
  readOnly: string | null;
}

/** "HKLM:\SYSTEM", "hkey_local_machine\system\", "HKLM\System" → "HKLM\SYSTEM" (casing fixed later). */
export function normalizePath(raw: string): string {
  let p = raw.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  p = p.replace(/^Registry::/i, "").replace(/^(HKEY_LOCAL_MACHINE|HKLM:?)(?=\\|$)/i, "HKLM").replace(/^(HKEY_CURRENT_USER|HKCU:?)(?=\\|$)/i, "HKCU");
  if (/^HKCU/i.test(p)) throw new Error("HKEY_CURRENT_USER belongs to the signed-in user's profile, which isn't modeled on simulated devices — only HKEY_LOCAL_MACHINE is available.");
  if (!/^HKLM(\\|$)/.test(p)) throw new Error(`"${raw}" isn't a registry path. Use HKLM\\... (or HKLM:\\... in PowerShell).`);
  return p;
}

function defaultTree(device: Device, services: DeviceService[]): Map<string, DefaultValue[]> {
  const t = new Map<string, DefaultValue[]>();
  const add = (path: string, values: DefaultValue[] = []) => t.set(path, [...(t.get(path) ?? []), ...values]);
  const build = device.osVersion >= "24H2" ? "26100" : "22631";
  add("HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", [
    { name: "ProductName", type: "REG_SZ", data: "Windows 11 Enterprise", readOnly: "Set by the Windows edition." },
    { name: "DisplayVersion", type: "REG_SZ", data: device.osVersion, readOnly: "Changes when a feature update installs (Settings > Windows Update)." },
    { name: "CurrentBuild", type: "REG_SZ", data: build, readOnly: "Changes when a feature update installs (Settings > Windows Update)." },
    { name: "RegisteredOrganization", type: "REG_SZ", data: `${org().name}` },
  ]);
  add("HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System", [
    { name: "EnableLUA", type: "REG_DWORD", data: "1" },
    { name: "ConsentPromptBehaviorAdmin", type: "REG_DWORD", data: "5" },
  ]);
  add("HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU", [{ name: "AUOptions", type: "REG_DWORD", data: "4" }]);
  add(`HKLM\\SOFTWARE\\${org().shortName}`, [{ name: "ImageVersion", type: "REG_SZ", data: `${org().hostnamePrefix}-W11-2026.09` }]);
  add("HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ComputerName", [
    { name: "ComputerName", type: "REG_SZ", data: device.hostname, readOnly: "Rename the PC in Settings > System > Rename (it also renames the AD computer object)." },
  ]);
  for (const s of services) {
    add(`${SERVICES_PATH}\\${s.serviceName}`, [
      { name: "DisplayName", type: "REG_SZ", data: s.displayName, readOnly: "Set by the service's installer." },
      { name: "Start", type: "REG_DWORD", data: String(TYPE_TO_START[s.startType] ?? 2), mapped: { kind: "serviceStart", service: s.serviceName } },
    ]);
  }
  add(USBSTOR_PATH, [
    { name: "DisplayName", type: "REG_SZ", data: "USB Mass Storage Driver", readOnly: "Set by the driver's installer." },
    { name: "Start", type: "REG_DWORD", data: "3" },
  ]);
  add(TCPIP_PARAMS, [
    { name: "Hostname", type: "REG_SZ", data: device.hostname.toLowerCase(), readOnly: "Rename the PC in Settings > System > Rename." },
    { name: "Domain", type: "REG_SZ", data: device.domainJoined ? `${org().adDomain}` : "", readOnly: "Set by joining or leaving the domain." },
    { name: "NameServer", type: "REG_SZ", data: device.dnsServers, mapped: { kind: "dns" } },
  ]);
  add("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server", [{ name: "fDenyTSConnections", type: "REG_DWORD", data: device.remoteDesktopEnabled ? "0" : "1", mapped: { kind: "rdp" } }]);
  // Every ancestor of a key is a key.
  for (const path of [...t.keys()]) {
    const parts = path.split("\\");
    for (let i = 1; i < parts.length; i++) if (!t.has(parts.slice(0, i).join("\\"))) t.set(parts.slice(0, i).join("\\"), []);
  }
  return t;
}

async function load(deviceId: string, db: Db) {
  const device = await db.device.findUniqueOrThrow({ where: { id: deviceId }, include: { services: { orderBy: { serviceName: "asc" } }, registryValues: true } });
  const tree = defaultTree(device, device.services);
  // Custom keys (and their ancestors) from stored values.
  for (const v of device.registryValues) {
    const parts = v.path.split("\\");
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("\\");
      if (![...tree.keys()].some((k) => k.toLowerCase() === p.toLowerCase())) tree.set(p, []);
    }
  }
  return { device, tree };
}

/** Canonical casing of an existing key, or null. */
function findKey(tree: Map<string, DefaultValue[]>, path: string) {
  const lower = path.toLowerCase();
  return [...tree.keys()].find((k) => k.toLowerCase() === lower) ?? null;
}

export async function readKey(deviceId: string, rawPath: string, db: Db = prisma): Promise<{ path: string; subkeys: string[]; values: RegistryValueView[] }> {
  const { device, tree } = await load(deviceId, db);
  const path = findKey(tree, normalizePath(rawPath));
  if (!path) throw new Error(`ERROR: The system was unable to find the specified registry key or value. (${normalizePath(rawPath)})`);
  const prefix = `${path.toLowerCase()}\\`;
  const subkeys = [...new Set([...tree.keys()].filter((k) => k.toLowerCase().startsWith(prefix)).map((k) => k.slice(prefix.length).split("\\")[0]))].sort((a, b) => a.localeCompare(b));
  const stored = device.registryValues.filter((v) => v.path.toLowerCase() === path.toLowerCase());
  const values: RegistryValueView[] = [];
  for (const d of tree.get(path) ?? []) {
    const o = stored.find((s) => s.name.toLowerCase() === d.name.toLowerCase());
    if (o?.type === "DELETED") continue;
    if (d.mapped || d.readOnly) values.push({ name: d.name, type: d.type, data: d.data, source: "live", readOnly: d.readOnly ?? null });
    else values.push(o ? { name: d.name, type: o.type, data: o.data, source: "modified", readOnly: null } : { name: d.name, type: d.type, data: d.data, source: "default", readOnly: null });
  }
  for (const s of stored) {
    if (s.type !== "DELETED" && !(tree.get(path) ?? []).some((d) => d.name.toLowerCase() === s.name.toLowerCase())) values.push({ name: s.name, type: s.type, data: s.data, source: "custom", readOnly: null });
  }
  return { path, subkeys, values: values.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** The effective data of one value, or null if it doesn't exist. */
export async function getRegistryValue(deviceId: string, rawPath: string, name: string, db: Db = prisma): Promise<string | null> {
  try {
    const key = await readKey(deviceId, rawPath, db);
    return key.values.find((v) => v.name.toLowerCase() === name.toLowerCase())?.data ?? null;
  } catch {
    return null;
  }
}

function validateData(type: RegType, data: string): string {
  if (type === "REG_DWORD" || type === "REG_QWORD") {
    const n = /^0x[0-9a-f]+$/i.test(data.trim()) ? parseInt(data.trim(), 16) : Number(data.trim());
    const max = type === "REG_DWORD" ? 0xffffffff : Number.MAX_SAFE_INTEGER;
    if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`"${data}" isn't a valid ${type} value (a whole number${type === "REG_DWORD" ? " from 0 to 4294967295" : ""}).`);
    return String(n);
  }
  if (data.length > 2048) throw new Error("Value data is too long (2048 characters max).");
  return data;
}

export async function setRegistryValue(deviceId: string, rawPath: string, name: string, type: string, data: string, actor: Operator) {
  if (!REG_TYPES.includes(type as RegType)) throw new Error(`Unsupported value type "${type}". Use ${REG_TYPES.join(", ")}.`);
  const regType = type as RegType;
  const valueName = name.trim();
  if (!valueName || valueName.length > 255 || valueName.includes("\\")) throw new Error("Value name must be 1–255 characters with no backslash.");
  const clean = validateData(regType, data);
  const { device, tree } = await load(deviceId, prisma);
  const normalized = normalizePath(rawPath);
  let path = findKey(tree, normalized);
  if (!path) {
    // New keys are allowed under SOFTWARE (application settings); system keys must already exist.
    if (!/^HKLM\\SOFTWARE\\/i.test(normalized)) throw new Error(`ERROR: The system was unable to find the specified registry key (${normalized}). New keys can only be created under HKLM\\SOFTWARE.`);
    path = normalized;
  }
  const def = (tree.get(path) ?? []).find((d) => d.name.toLowerCase() === valueName.toLowerCase());
  if (def?.readOnly) throw new Error(`Access is denied: ${path}\\${def.name} is managed by Windows. ${def.readOnly}`);
  if (def?.mapped) {
    if (regType !== def.type) throw new Error(`${def.name} must be ${def.type}.`);
    if (def.mapped.kind === "serviceStart") {
      const startType = START_TO_TYPE[Number(clean)];
      if (!startType) throw new Error(`Start must be 2 (Automatic), 3 (Manual) or 4 (Disabled) for ${def.mapped.service}; 0 and 1 are reserved for boot and kernel drivers.`);
      await setServiceStartType(deviceId, def.mapped.service, startType, actor);
    } else if (def.mapped.kind === "rdp") {
      if (clean !== "0" && clean !== "1") throw new Error("fDenyTSConnections must be 0 (Remote Desktop allowed) or 1 (denied).");
      await setRemoteDesktopEnabled(deviceId, clean === "0", actor);
    } else {
      const servers = clean.split(/[,\s]+/).filter(Boolean);
      if (!servers.length || servers.some((s) => !/^\d{1,3}(\.\d{1,3}){3}$/.test(s))) throw new Error(`NameServer must be one or more IPv4 addresses separated by commas or spaces.`);
      await setDnsServers(deviceId, servers.join(","), actor);
    }
  } else {
    if (def && def.type !== regType) throw new Error(`${def.name} is ${def.type}; delete it first to change its type.`);
    const storedName = def?.name ?? valueName;
    await prisma.registryValue.upsert({
      where: { deviceId_path_name: { deviceId, path, name: storedName } },
      create: { deviceId, path, name: storedName, type: regType, data: clean },
      update: { type: regType, data: clean },
    });
  }
  await logAudit({ actor, action: "REGISTRY_SET", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${path}\\${def?.name ?? valueName} = ${clean} (${regType})` });
  return readKey(deviceId, path);
}

export async function deleteRegistryValue(deviceId: string, rawPath: string, name: string, actor: Operator) {
  const { device, tree } = await load(deviceId, prisma);
  const path = findKey(tree, normalizePath(rawPath));
  if (!path) throw new Error(`ERROR: The system was unable to find the specified registry key (${normalizePath(rawPath)}).`);
  const def = (tree.get(path) ?? []).find((d) => d.name.toLowerCase() === name.toLowerCase());
  if (def?.readOnly || def?.mapped) throw new Error(`Access is denied: ${path}\\${def.name} is required by Windows and can't be deleted.${def.readOnly ? ` ${def.readOnly}` : ""}`);
  const stored = device.registryValues.find((v) => v.path.toLowerCase() === path.toLowerCase() && v.name.toLowerCase() === name.toLowerCase());
  if (def) {
    if (stored?.type === "DELETED") throw new Error(`ERROR: The value ${name} doesn't exist in ${path}.`);
    await prisma.registryValue.upsert({ where: { deviceId_path_name: { deviceId, path, name: def.name } }, create: { deviceId, path, name: def.name, type: "DELETED", data: "" }, update: { type: "DELETED", data: "" } });
  } else {
    if (!stored || stored.type === "DELETED") throw new Error(`ERROR: The value ${name} doesn't exist in ${path}.`);
    await prisma.registryValue.delete({ where: { id: stored.id } });
  }
  await logAudit({ actor, action: "REGISTRY_DELETE", targetType: "Device", targetId: deviceId, details: `${device.hostname}: deleted ${path}\\${def?.name ?? name}` });
  // A custom key exists only while it holds values; once emptied, show its parent.
  return readKey(deviceId, path).catch(() => readKey(deviceId, path.split("\\").slice(0, -1).join("\\")));
}

/** USBSTOR Start = 4 blocks USB storage (Device Manager shows the card reader with Code 39). */
export async function usbStorageBlocked(deviceId: string, db: Db = prisma) {
  const v = await getRegistryValue(deviceId, USBSTOR_PATH, "Start", db);
  return v === "4" || v === null;
}
