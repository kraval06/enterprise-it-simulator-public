/**
 * The simulated network's physical layout: which device each resource connects through,
 * and which access switch serves each site. Names are keyed by server role (resolved with
 * the organization's current hostname prefix, see SERVER_ROLES) or by plain name for
 * network gear that isn't org-prefixed, so a renamed organization keeps the same layout.
 *
 * These are only the defaults written once by ensureTopology(); the stored
 * NetworkResource.uplinkId is the truth afterwards.
 */
import { SERVER_ROLES, srv } from "@/lib/org";

const UPLINK_BY_KEY: Record<string, string> = {
  "DR-SITE-RTR01": "HQ-EDGE-RTR01",
  "VPN-GW01": "HQ-EDGE-RTR01",
  "HQ-CORE-SW01": "HQ-EDGE-RTR01",
  "NorthYard-SW01": "HQ-EDGE-RTR01",
  "SouthDepot-SW01": "HQ-EDGE-RTR01",
  "HQ-FLOOR2-SW02": "HQ-CORE-SW01",
  "HQ-AP-1F-01": "HQ-FLOOR2-SW02",
  "HQ-AP-2F-01": "HQ-FLOOR2-SW02",
  "CustomerService-AP-01": "HQ-CORE-SW01",
  DC01: "HQ-CORE-SW01",
  DC02: "HQ-CORE-SW01",
  DNS01: "HQ-CORE-SW01",
  DNS02: "HQ-CORE-SW01",
  DHCP01: "HQ-CORE-SW01",
  FS01: "HQ-CORE-SW01",
  FS02: "HQ-CORE-SW01",
  APP01: "HQ-CORE-SW01",
  APP02: "HQ-CORE-SW01",
  PRINTSRV01: "HQ-CORE-SW01",
};

const resolve = (key: string) => ((SERVER_ROLES as readonly string[]).includes(key) ? srv(key) : key);

/** Default uplink for a resource by its current name, or null for the edge router. */
export function defaultUplinkFor(name: string): string | null {
  for (const [key, parent] of Object.entries(UPLINK_BY_KEY)) if (resolve(key) === name) return resolve(parent);
  return null;
}

/** The access switch that serves people and printers at a location. */
export function siteSwitchFor(location: string | null | undefined): string {
  const l = (location ?? "").toLowerCase();
  if (l.includes("north yard")) return "NorthYard-SW01";
  if (l.includes("south")) return "SouthDepot-SW01";
  return "HQ-FLOOR2-SW02";
}

export function siteNameFor(resourceName: string, location?: string | null): string {
  if (location) {
    const sw = siteSwitchFor(location);
    return sw === "NorthYard-SW01" ? "North Yard" : sw === "SouthDepot-SW01" ? "South Depot" : "Headquarters";
  }
  if (/^NorthYard/i.test(resourceName)) return "North Yard";
  if (/^SouthDepot/i.test(resourceName)) return "South Depot";
  if (/^DR-SITE/i.test(resourceName)) return "Disaster Recovery Site";
  return "Headquarters";
}

/** Network gear (forwards traffic for others) versus servers (host services). */
export const NETWORK_TYPES = ["ROUTER", "SWITCH", "ACCESS_POINT", "VPN_GATEWAY"];

/** Default data-volume size for a server role, in GB: [capacity, used by non-share data]. */
export function defaultVolumeFor(type: string): [number, number] | null {
  if (type === "FILE_SERVER") return [500, 180];
  if (NETWORK_TYPES.includes(type)) return null;
  return [120, 46];
}
