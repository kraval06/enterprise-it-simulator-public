/**
 * What runs on each server and network device. Major incidents break these services, and
 * everything employees experience during an outage is derived from them (infrastructureService).
 */
import { SERVER_ROLES, perOrg, srv } from "@/lib/org";

export interface InfraServiceSeed {
  name: string;
  displayName: string;
}

/**
 * Keyed by server role for the organization's own servers ("DC01", named with the current
 * hostname prefix, see SERVER_ROLES in src/lib/org.ts) and by plain name for network gear
 * that isn't org-prefixed. Use infraServices() for the resolved names.
 */
const INFRA_SERVICES_BY_KEY: Record<string, InfraServiceSeed[]> = {
  "DC01": [{ name: "NTDS", displayName: "Active Directory Domain Services" }, { name: "Netlogon", displayName: "Netlogon" }, { name: "Kdc", displayName: "Kerberos Key Distribution Center" }],
  "DC02": [{ name: "NTDS", displayName: "Active Directory Domain Services" }, { name: "Netlogon", displayName: "Netlogon" }, { name: "Kdc", displayName: "Kerberos Key Distribution Center" }],
  "DNS01": [{ name: "DNS", displayName: "DNS Server" }],
  "DNS02": [{ name: "DNS", displayName: "DNS Server" }],
  "DHCP01": [{ name: "DHCPServer", displayName: "DHCP Server" }],
  "FS01": [{ name: "LanmanServer", displayName: "Server (SMB file sharing)" }],
  "FS02": [{ name: "LanmanServer", displayName: "Server (SMB file sharing)" }],
  PRINTSRV01: [{ name: "Spooler", displayName: "Print Spooler" }],
  "APP01": [{ name: "W3SVC", displayName: "World Wide Web Publishing (IIS)" }],
  "APP02": [{ name: "WsusService", displayName: "WSUS Update Service" }, { name: "IntuneConnector", displayName: "Intune Certificate Connector" }, { name: "MSExchangeTransport", displayName: "Exchange Hybrid Transport" }],
  "VPN-GW01": [{ name: "IKEEXT", displayName: "IKEv2 VPN Service" }],
  "HQ-FLOOR2-SW02": [{ name: "Uplink", displayName: "Uplink port Te1/0/48" }],
  "NorthYard-SW01": [{ name: "Uplink", displayName: "Uplink port Te1/0/48" }],
  "SouthDepot-SW01": [{ name: "Uplink", displayName: "Uplink port Te1/0/48" }],
  "HQ-AP-1F-01": [{ name: "Radio", displayName: "5 GHz radio" }],
  "HQ-AP-2F-01": [{ name: "Radio", displayName: "5 GHz radio" }],
  "CustomerService-AP-01": [{ name: "Radio", displayName: "5 GHz radio" }],
};

const resolve = (key: string) => ((SERVER_ROLES as readonly string[]).includes(key) ? srv(key) : key);

/** What runs on each server and device, by its current name. */
export const infraServices = perOrg((): Record<string, InfraServiceSeed[]> => Object.fromEntries(Object.entries(INFRA_SERVICES_BY_KEY).map(([k, v]) => [resolve(k), v])));

/** Certificates, by their server's current name; subjects are in the current AD domain. */
export const infraCertificates = perOrg((o): { resource: string; name: string; subject: string }[] => [
  { resource: srv("VPN-GW01", o), name: "VPN gateway", subject: `CN=vpn.${o.adDomain}` },
  { resource: srv("APP01", o), name: "Internal apps (HTTPS)", subject: `CN=apps.${o.adDomain}` },
  { resource: srv("APP02", o), name: "Exchange hybrid transport", subject: `CN=hybrid.${o.adDomain}` },
]);

export interface InfraFix {
  id: string;
  label: string;
  description: string;
}

/** Maintenance that clears what's stopping a service staying up. */
export const INFRA_FIXES: InfraFix[] = [
  { id: "clear-log-volume", label: "Archive logs and free the log volume", description: "Moves old service logs off the full volume." },
  { id: "restore-zone-file", label: "Restore the DNS zone from backup", description: "Reloads the corporate (Active Directory) DNS zone from last night's backup after a zone file error." },
  { id: "reconcile-dhcp-scope", label: "Reconcile the DHCP scope", description: "Removes stale leases and makes the scope's database consistent." },
  { id: "resync-replication", label: "Force AD replication", description: "Runs repadmin /syncall so the domain controllers agree again." },
  { id: "replace-sfp", label: "Reseat the uplink SFP (dispatches site staff)", description: "Reseats the transceiver on the uplink port." },
  { id: "rebind-https", label: "Rebind the HTTPS site to the current certificate", description: "Points the IIS binding at the certificate in the store." },
];
