import type { ScenarioDefinition, ScenarioGuide, ScenarioView } from "@/server/scenarios/types";
import { TOOL, fill } from "@/server/scenarios/factory";
import { headquarters, perOrg, srv } from "@/lib/org";

export type Scope = { kind: "ORG" } | { kind: "SITE"; site: string } | { kind: "DEPARTMENT"; departments: string[] } | { kind: "VPN_USERS" };

/** One thing that must be fixed: a service on a server, or a certificate. */
export type RootPart = { resource: string; service: string; blocker?: { text: string; fix: string } } | { resource: string; certificate: string };

export interface IncidentTemplate {
  id: string;
  /** Neutral title: what's being reported, not why. */
  title: string;
  /** Once identified. */
  identifiedTitle: string;
  severity: "SEV1" | "SEV2" | "SEV3";
  services: string[];
  scope: Scope;
  root: RootPart[];
  rootCause: string;
  subcategory: string;
  category: string;
  short: string[];
  voice: string[];
  /** Applied on Hard to one or two tickets so they keep a separate problem after the outage. */
  diagnosis: string[];
  fix: string[];
  powershell: string[];
  verify: string[];
  view: ScenarioView;
}

/** Built per organization identity (server names, domain and site follow the current org). */
export const incidentTemplates = perOrg((o): IncidentTemplate[] => {
  const HQ = headquarters(o);
  return [
  {
    id: "mi_dns_outage", title: "Multiple users reporting internal sites and drives not opening", identifiedTitle: "Corporate DNS outage", severity: "SEV1", services: ["DNS", "File shares", "Internal apps"], scope: { kind: "ORG" }, category: "Network", subcategory: "DNS",
    root: [{ resource: `${srv("DNS01", o)}`, service: "DNS", blocker: { text: `The zone file for ${o.adDomain} failed to load after a bad change.`, fix: "restore-zone-file" } }, { resource: `${srv("DNS02", o)}`, service: "DNS" }],
    rootCause: `The DNS Server service is down on both ${srv("DNS01", o)} and ${srv("DNS02", o)}, so internal names don't resolve anywhere.`,
    short: ["Can't get to anything internal", "Drives and intranet won't open", "\"Server not found\" on everything"], voice: ["Nothing internal is opening, and it says server not found. My coworker has the same problem.", "My drives are gone and the intranet won't load. Is something down?", "It worked an hour ago. Now none of our sites load by name."],
    diagnosis: ["Several unrelated people, same symptom, starting together: suspect shared infrastructure, not one computer.", `On any computer: nslookup ${srv("FS01", o)} times out, while ping 10.10.1.10 still answers.`, `Test-NetConnection ${srv("DNS01", o)} -Port 53 fails. Network Administration > Infrastructure shows both DNS servers Degraded, and Get-InfraEvent ${srv("DNS01", o)} has the reason.`],
    fix: [`In Network Administration > Infrastructure, open ${srv("DNS01", o)} and read its event log. If a service won't stay up, run the maintenance the log calls for (Restore the DNS zone from backup).`, `Start DNS on ${srv("DNS01", o)} and on ${srv("DNS02", o)}.`, "In Service Desk > Major Incidents, record the cause, publish updates, then resolve the incident once it's monitoring cleanly."],
    powershell: [`nslookup ${srv("FS01", o)}`, `Test-NetConnection ${srv("DNS01", o)} -Port 53`, `Get-InfraService ${srv("DNS01", o)}`, `Get-InfraEvent ${srv("DNS01", o)}`], verify: [`nslookup ${srv("FS01", o)} returns an address.`, "Related tickets resolve automatically."],
    view: { now: "internal sites and drives still say server not found", fixedLine: "Everything's opening again, including my drives.", retryAction: "tried opening the intranet", error: "Server not found", app: null },
  },
  {
    id: "mi_dhcp_outage", title: "Users reporting no network after restarting or moving desks", identifiedTitle: "DHCP service outage", severity: "SEV2", services: ["DHCP", "Network access"], scope: { kind: "ORG" }, category: "Network", subcategory: "DHCP",
    root: [{ resource: `${srv("DHCP01", o)}`, service: "DHCPServer", blocker: { text: "The DHCP scope database is inconsistent.", fix: "reconcile-dhcp-scope" } }],
    rootCause: `The DHCP Server service on ${srv("DHCP01", o)} is down, so computers whose lease expires can't get an address.`,
    short: ["Limited connectivity after restart", "No network since I moved desks"], voice: ["I restarted and now it says limited connectivity. People who haven't restarted are fine.", "I moved desks and now there's no network at all."],
    diagnosis: ["Those who restarted or moved are affected, and those who didn't are fine: that points at leases.", "ipconfig on an affected computer shows a 169.254.x.x address.", `Network Administration > Infrastructure shows ${srv("DHCP01", o)} Degraded.`],
    fix: [`Open ${srv("DHCP01", o)} in Network Administration > Infrastructure and read its events. If it won't stay up, run Reconcile the DHCP scope.`, "Start the DHCP Server service."],
    powershell: [`Get-InfraService ${srv("DHCP01", o)}`, `Get-InfraEvent ${srv("DHCP01", o)}`], verify: ["DHCP Server shows Running with no pending problem."],
    view: { now: "it still says limited connectivity", fixedLine: "I've got network again.", retryAction: "reconnected to the network", error: "Limited connectivity", app: null },
  },
  {
    id: "mi_fileserver_outage", title: "Shared drives unavailable for several departments", identifiedTitle: `File server ${srv("FS01", o)} outage`, severity: "SEV2", services: ["File shares"], scope: { kind: "ORG" }, category: "File Shares", subcategory: "File Server",
    root: [{ resource: `${srv("FS01", o)}`, service: "LanmanServer", blocker: { text: `The log volume on ${srv("FS01", o)} is full.`, fix: "clear-log-volume" } }],
    rootCause: `The Server (SMB) service on ${srv("FS01", o)} has stopped, so every shared drive it hosts is unavailable.`,
    short: ["My shared drive disconnected", "Can't open files on the S: drive", "The network path was not found"], voice: ["My shared drive's got a red X and my team can't get in either.", "It says the network path was not found."],
    diagnosis: [`Different departments, same server: \\\\${srv("FS01", o)} is what they share.`, `Names resolve (nslookup works), but Test-NetConnection ${srv("FS01", o)} -Port 445 fails.`],
    fix: [`Open ${srv("FS01", o)} in Network Administration > Infrastructure and read its events. If it won't stay up, run Archive logs and free the log volume.`, "Start the Server service."],
    powershell: [`Test-NetConnection ${srv("FS01", o)} -Port 445`, `Get-InfraService ${srv("FS01", o)}`, `Get-InfraEvent ${srv("FS01", o)}`], verify: [`Test-NetConnection ${srv("FS01", o)} -Port 445 succeeds.`],
    view: { now: "the drive still says the network path was not found", fixedLine: "The drive's back and my files open.", retryAction: "tried the drive", error: "The network path was not found.", app: "File Explorer" },
  },
  {
    id: "mi_printserver_outage", title: "Printing failing across several sites", identifiedTitle: "Print server PRINTSRV01 outage", severity: "SEV3", services: ["Printing"], scope: { kind: "ORG" }, category: "Printing", subcategory: "Print Server",
    root: [{ resource: "PRINTSRV01", service: "Spooler", blocker: { text: "A corrupt spool file crashes the service. Free the spool volume.", fix: "clear-log-volume" } }],
    rootCause: "The Print Spooler on PRINTSRV01 has stopped, so shared print queues aren't working.",
    short: ["No one here can print", "Printing fails with an error"], voice: ["No one on my floor can print.", "It says the print spooler isn't available, and it's not just me."],
    diagnosis: ["Different printers fail the same way: what do they share?", "Printers are online but Network Administration > Infrastructure shows PRINTSRV01 Degraded."],
    fix: ["Open PRINTSRV01 in Network Administration > Infrastructure and read its events. If it won't stay up, run Archive logs and free the log volume.", "Start Print Spooler on PRINTSRV01."],
    powershell: ["Get-InfraService PRINTSRV01", "Get-InfraEvent PRINTSRV01"], verify: ["Print Spooler on PRINTSRV01 shows Running."],
    view: { now: "printing still fails", fixedLine: "Printing's working again.", retryAction: "printed a test page", error: "Windows cannot connect to the printer.", app: null },
  },
  {
    id: "mi_vpn_service", title: "Remote staff can't connect to the VPN", identifiedTitle: "VPN gateway service down", severity: "SEV2", services: ["VPN"], scope: { kind: "VPN_USERS" }, category: "Network", subcategory: "VPN",
    root: [{ resource: `${srv("VPN-GW01", o)}`, service: "IKEEXT" }],
    rootCause: `The IKEv2 service on ${srv("VPN-GW01", o)} has stopped, so no remote user can connect.`,
    short: ["VPN won't connect", "VPN times out from home"], voice: ["VPN just times out. It was fine yesterday.", "My coworker can't connect either, from a different city."],
    diagnosis: ["Remote users in different places fail together: it isn't their home networks.", `Test-NetConnection ${srv("VPN-GW01", o)} -Port 500 fails.`],
    fix: [`Start the IKEv2 VPN Service on ${srv("VPN-GW01", o)} in Network Administration > Infrastructure.`],
    powershell: [`Test-NetConnection ${srv("VPN-GW01", o)} -Port 500`, `Get-InfraService ${srv("VPN-GW01", o)}`], verify: ["The service shows Running."],
    view: { now: "the VPN still times out", fixedLine: "VPN's connected again.", retryAction: "tried connecting", error: "The remote connection timed out.", app: "VPN client" },
  },
  {
    id: "mi_vpn_cert", title: "VPN refusing connections with a certificate message", identifiedTitle: "VPN gateway certificate expired", severity: "SEV2", services: ["VPN"], scope: { kind: "VPN_USERS" }, category: "Network", subcategory: "Certificates",
    root: [{ resource: `${srv("VPN-GW01", o)}`, certificate: "VPN gateway" }],
    rootCause: `The certificate on ${srv("VPN-GW01", o)} has expired.`,
    short: ["VPN says the certificate isn't valid", "VPN security warning"], voice: ["The VPN says the certificate has expired or isn't valid.", "I get a certificate error and it won't connect."],
    diagnosis: ["The message itself mentions a certificate, and the service is running.", `Network Administration > Infrastructure > ${srv("VPN-GW01", o)} > Certificates shows an expiry date in the past.`],
    fix: ["Click Renew on the VPN gateway certificate."], powershell: [`Get-InfraCertificate ${srv("VPN-GW01", o)}`], verify: ["The certificate shows a future expiry."],
    view: { now: "it still says the certificate isn't valid", fixedLine: "VPN's connected again.", retryAction: "tried connecting", error: "The certificate presented by the server has expired.", app: "VPN client" },
  },
  {
    id: "mi_app_server", title: "Revenue Reporting Portal unavailable", identifiedTitle: `Application server ${srv("APP01", o)} outage`, severity: "SEV2", services: ["Revenue Reporting Portal", "Internal apps"], scope: { kind: "DEPARTMENT", departments: ["Finance", "Operations", "Customer Service"] }, category: "Software & Licensing", subcategory: "Line of Business",
    root: [{ resource: `${srv("APP01", o)}`, service: "W3SVC", blocker: { text: "The log volume is full, and IIS can't write.", fix: "clear-log-volume" } }],
    rootCause: `IIS on ${srv("APP01", o)} has stopped, so the Revenue Reporting Portal and other internal apps return an error.`,
    short: ["Revenue portal shows an error", "The revenue portal won't load"], voice: ["The revenue portal says service unavailable.", "Our whole team can't get into the revenue portal."],
    diagnosis: ["Same app, many people. Other sites load.", `Test-NetConnection ${srv("APP01", o)} -Port 443 fails.`],
    fix: [`Open ${srv("APP01", o)} in Network Administration > Infrastructure and read its events. If it won't stay up, run Archive logs and free the log volume.`, "Start World Wide Web Publishing."],
    powershell: [`Test-NetConnection ${srv("APP01", o)} -Port 443`, `Get-InfraEvent ${srv("APP01", o)}`], verify: [`Test-NetConnection ${srv("APP01", o)} -Port 443 succeeds.`],
    view: { now: "the portal still says service unavailable", fixedLine: "The revenue portal's back.", retryAction: "reloaded the portal", error: "HTTP Error 503. The service is unavailable.", app: "Revenue Reporting Portal" },
  },
  {
    id: "mi_app_cert", title: "Internal apps showing a security warning", identifiedTitle: "Internal apps certificate expired", severity: "SEV3", services: ["Internal apps"], scope: { kind: "DEPARTMENT", departments: ["Finance", "Operations", "Customer Service"] }, category: "Software & Licensing", subcategory: "Certificates",
    root: [{ resource: `${srv("APP01", o)}`, certificate: "Internal apps (HTTPS)" }],
    rootCause: `The HTTPS certificate on ${srv("APP01", o)} has expired.`,
    short: ["\"Your connection isn't private\" on the portal", "Browser warning on the revenue portal"], voice: ["Edge says my connection isn't private on the revenue portal. Is it safe?", "The portal has a big red warning now."],
    diagnosis: ["The warning names the certificate date. Check the certificate on the server."], fix: [`In Network Administration > Infrastructure > ${srv("APP01", o)} > Certificates, click Renew.`], powershell: [`Get-InfraCertificate ${srv("APP01", o)}`], verify: ["The certificate shows a future expiry."],
    view: { now: "it still says my connection isn't private", fixedLine: "The warning's gone.", retryAction: "reloaded the page", error: "NET::ERR_CERT_DATE_INVALID", app: "Edge" },
  },
  {
    id: "mi_mail_flow", title: "Outlook not sending or receiving for many users", identifiedTitle: "Exchange hybrid transport outage", severity: "SEV1", services: ["Microsoft 365 mail", "Outlook"], scope: { kind: "ORG" }, category: "Microsoft 365", subcategory: "Outlook",
    root: [{ resource: `${srv("APP02", o)}`, service: "MSExchangeTransport", blocker: { text: "The transport queue volume is out of space.", fix: "clear-log-volume" } }],
    rootCause: `The Exchange Hybrid Transport service on ${srv("APP02", o)} has stopped, so mail between ${o.shortName} and Microsoft 365 is queuing.`,
    short: ["My emails aren't going out", "Outlook's stuck: nothing's arriving", "Mail delayed for hours"], voice: ["My emails are stuck, and my team's are too.", "Nothing's arrived since this morning. Outlook says connected."],
    diagnosis: ["Everyone's mail stops together and Outlook itself looks healthy.", `Test-NetConnection ${srv("APP02", o)} -Port 25 fails.`],
    fix: [`Open ${srv("APP02", o)} in Network Administration > Infrastructure and read its events. If it won't stay up, run Archive logs and free the log volume.`, "Start Exchange Hybrid Transport."],
    powershell: [`Test-NetConnection ${srv("APP02", o)} -Port 25`, `Get-InfraEvent ${srv("APP02", o)}`], verify: ["The service shows Running and the port test passes."],
    view: { now: "my mail still isn't going through", fixedLine: "Mail's flowing, and the stuck ones went out.", retryAction: "checked Outlook", app: "Outlook" },
  },
  {
    id: "mi_mail_cert", title: "Mail to external addresses delayed", identifiedTitle: "Exchange hybrid certificate expired", severity: "SEV2", services: ["Microsoft 365 mail"], scope: { kind: "ORG" }, category: "Microsoft 365", subcategory: "Certificates",
    root: [{ resource: `${srv("APP02", o)}`, certificate: "Exchange hybrid transport" }],
    rootCause: `The hybrid transport certificate on ${srv("APP02", o)} expired, so the secure mail connector to Microsoft 365 won't negotiate.`,
    short: ["Emails bouncing with a TLS message", "My emails come back undelivered"], voice: ["I got a bounce message that mentions TLS.", "My email to the vendor came back undelivered."],
    diagnosis: [`The service is running but the bounce mentions TLS. Check the certificates on ${srv("APP02", o)}.`], fix: [`In Network Administration > Infrastructure > ${srv("APP02", o)} > Certificates, Renew the Exchange hybrid transport certificate.`], powershell: [`Get-InfraCertificate ${srv("APP02", o)}`], verify: ["The certificate shows a future expiry."],
    view: { now: "my email's still bouncing", fixedLine: "My emails are going through now.", retryAction: "resent the email", error: "550 5.7.1 TLS negotiation failed", app: "Outlook" },
  },
  {
    id: "mi_intune_connector", title: "App deployments failing from Intune", identifiedTitle: "Intune connector down", severity: "SEV3", services: ["Intune deployments", "Company Portal"], scope: { kind: "ORG" }, category: "Device Management", subcategory: "Intune",
    root: [{ resource: `${srv("APP02", o)}`, service: "IntuneConnector" }],
    rootCause: `The Intune Certificate Connector on ${srv("APP02", o)} has stopped, so new deployments fail with 0x87D13B9F.`,
    short: ["Company Portal install fails", "App install stuck on my computer"], voice: ["I tried installing something from Company Portal, and it fails right away.", "The app the team was told to install just errors out."],
    diagnosis: ["Try deploying an app from Intune: it fails with 0x87D13B9F, naming the connector."], fix: [`Start Intune Certificate Connector on ${srv("APP02", o)} in Network Administration > Infrastructure.`], powershell: [`Get-InfraService ${srv("APP02", o)}`], verify: ["A new deployment succeeds."],
    view: { now: "Company Portal installs still fail", fixedLine: "The install worked.", retryAction: "retried the install", error: "0x87D13B9F", app: "Company Portal" },
  },
  {
    id: "mi_wsus_outage", title: "Windows Update errors across the fleet", identifiedTitle: "WSUS server outage", severity: "SEV3", services: ["Windows Update"], scope: { kind: "ORG" }, category: "Windows", subcategory: "Windows Update",
    root: [{ resource: `${srv("APP02", o)}`, service: "WsusService", blocker: { text: "The WSUS content volume is out of space.", fix: "clear-log-volume" } }],
    rootCause: `The WSUS service on ${srv("APP02", o)} has stopped, so every computer's update check fails with 0x80244022.`,
    short: ["Windows Update says it can't connect", "Update error on my computer"], voice: ["Windows Update says 0x80244022. My colleague gets the same.", "Updates won't check. It says something about the update service."],
    diagnosis: [`The same code on many computers. Check for updates on one: 0x80244022 names ${srv("APP02", o)}.`, `Test-NetConnection ${srv("APP02", o)} -Port 8530 fails.`],
    fix: [`Open ${srv("APP02", o)} in Network Administration > Infrastructure and read its events. If it won't stay up, run Archive logs and free the log volume.`, "Start WSUS Update Service."],
    powershell: [`Test-NetConnection ${srv("APP02", o)} -Port 8530`, `Get-InfraEvent ${srv("APP02", o)}`], verify: ["A check for updates works."],
    view: { now: "updates still say they can't connect", fixedLine: "Updates are working.", retryAction: "clicked check for updates", error: "0x80244022", app: "Windows Update" },
  },
  {
    id: "mi_auth_outage", title: "Widespread sign-in failures", identifiedTitle: "Domain controller authentication outage", severity: "SEV1", services: ["Sign-in", "Kerberos"], scope: { kind: "ORG" }, category: "Account Management", subcategory: "Authentication",
    root: [{ resource: `${srv("DC01", o)}`, service: "Kdc", blocker: { text: "Directory replication is out of sync.", fix: "resync-replication" } }, { resource: `${srv("DC02", o)}`, service: "Kdc" }],
    rootCause: "The Kerberos KDC service is down on both domain controllers, so nobody can authenticate to the domain.",
    short: ["Nobody can sign in", "Sign-in fails: no logon servers"], voice: ["It says no logon servers are available, and nobody around me can get in.", "My password's right, but it won't log me in. Others too."],
    diagnosis: ["Accounts aren't locked or expired, and it's everyone. Don't reset passwords.", `Test-NetConnection ${srv("DC01", o)} -Port 88 fails; so does ${srv("DC02", o)}.`],
    fix: [`Open ${srv("DC01", o)} in Network Administration > Infrastructure and read its events. If the KDC won't stay up, run Force AD replication.`, `Start Kerberos Key Distribution Center on ${srv("DC01", o)} and ${srv("DC02", o)}.`],
    powershell: [`Test-NetConnection ${srv("DC01", o)} -Port 88`, `Get-InfraService ${srv("DC01", o)}`, `Get-InfraEvent ${srv("DC01", o)}`], verify: ["Both KDCs show Running."],
    view: { now: "it still says no logon servers are available", fixedLine: "I can sign in again.", retryAction: "tried to sign in", error: "There are currently no logon servers available to service the logon request.", app: null },
  },
  {
    id: "mi_northyard_switch", title: "North Yard reporting no network", identifiedTitle: "North Yard switch uplink down", severity: "SEV2", services: ["Network access"], scope: { kind: "SITE", site: "North Yard Operations Facility" }, category: "Network", subcategory: "Switching",
    root: [{ resource: "NorthYard-SW01", service: "Uplink", blocker: { text: "The uplink transceiver is reporting errors.", fix: "replace-sfp" } }],
    rootCause: "The uplink on NorthYard-SW01 is down, cutting the site off from the rest of the network.",
    short: ["No network at North Yard", "Nothing's working at the yard"], voice: ["Nobody at the yard has network.", "All of North Yard's down: computers, phones, the lot."],
    diagnosis: ["Everyone at one site, nobody elsewhere. Remote Desktop to a yard computer fails with a network path error.", "Network Administration > Infrastructure shows NorthYard-SW01 Offline."],
    fix: ["Open NorthYard-SW01 in Network Administration > Infrastructure and read its events. If the port won't stay up, run Reseat the uplink SFP.", "Bring up the uplink port."], powershell: ["Get-InfraService NorthYard-SW01", "Get-InfraEvent NorthYard-SW01"], verify: ["NorthYard-SW01 shows Online."],
    view: { now: "there's still no network here", fixedLine: "The network's back at the yard.", retryAction: "checked the connection", app: null },
  },
  {
    id: "mi_southdepot_switch", title: "South Depot reporting no network", identifiedTitle: "South Depot switch uplink down", severity: "SEV2", services: ["Network access"], scope: { kind: "SITE", site: "South Maintenance Depot" }, category: "Network", subcategory: "Switching",
    root: [{ resource: "SouthDepot-SW01", service: "Uplink" }],
    rootCause: "The uplink on SouthDepot-SW01 is down.",
    short: ["No network at South Depot", "Depot's offline"], voice: ["Everyone at the depot has lost network.", "The depot's computers all say disconnected."],
    diagnosis: ["Everyone at one site, nobody elsewhere.", "Network Administration > Infrastructure shows SouthDepot-SW01 Offline."], fix: ["Bring up the uplink port on SouthDepot-SW01."], powershell: ["Get-InfraService SouthDepot-SW01"], verify: ["SouthDepot-SW01 shows Online."],
    view: { now: "there's still no network here", fixedLine: "The network's back at the depot.", retryAction: "checked the connection", app: null },
  },
  {
    id: "mi_hq_ap", title: "Wi-Fi dropping on the first floor at HQ", identifiedTitle: "HQ first-floor access point down", severity: "SEV3", services: ["Wi-Fi"], scope: { kind: "SITE", site: HQ }, category: "Network", subcategory: "Wireless",
    root: [{ resource: "HQ-AP-1F-01", service: "Radio" }],
    rootCause: "The 5 GHz radio on HQ-AP-1F-01 has stopped.",
    short: ["Wi-Fi's dead on the first floor", "Wi-Fi keeps dropping downstairs"], voice: ["Wi-Fi's terrible on the first floor. It's fine upstairs.", "Meeting rooms downstairs have no Wi-Fi."],
    diagnosis: ["One floor only, and wired computers are fine.", "Network Administration > Infrastructure shows HQ-AP-1F-01 Offline."], fix: ["Start the 5 GHz radio on HQ-AP-1F-01."], powershell: ["Get-InfraService HQ-AP-1F-01"], verify: ["HQ-AP-1F-01 shows Online."],
    view: { now: "Wi-Fi's still dead down here", fixedLine: "Wi-Fi's fine now.", retryAction: "reconnected to Wi-Fi", app: null },
  },
];
});

export const templateFor = (id: string) => incidentTemplates().find((t) => t.id === id);

export function incidentGuide(t: IncidentTemplate, data: Record<string, string>): ScenarioGuide {
  const f = (s: string) => fill(s, data);
  return {
    direction: `Don't fix this one computer at a time. Check Service Desk > Major Incidents (${data.incidentNumber}) and look for what affected people have in common.`,
    rootCause: t.rootCause,
    affected: [{ label: "Requester", value: `${data.name} (${data.username})` }, { label: "Major incident", value: data.incidentNumber }, ...(data.host ? [{ label: "Computer", value: data.host }] : [])],
    tool: TOOL.network,
    diagnosis: t.diagnosis.map(f),
    fix: [...t.fix.map(f), ...(data.extraFix ? [`This ticket also has its own problem on ${data.host}: ${data.extraFix}`] : [])],
    powershell: t.powershell.map(f),
    verify: t.verify.map(f),
  };
}

/** Each template is findable by its id, so hints and chat work on tickets it created. */
// The ids and categories never involve the organization; the text is read through getters so
// it always reflects the current identity.
export const INCIDENT_SCENARIOS: ScenarioDefinition[] = incidentTemplates().map((first) => ({
  id: first.id,
  get title() {
    return templateFor(first.id)!.identifiedTitle;
  },
  category: first.category,
  tier: first.severity === "SEV1" ? "ADVANCED" : "INTERMEDIATE",
  multiStep: true,
  quick: false,
  weight: 0,
  symptom: `incident_${first.subcategory}`,
  consoles: ["Service Desk", "Network Administration", "Windows PowerShell"],
  get rootCause() {
    return templateFor(first.id)!.rootCause;
  },
  get resolutionPaths() {
    return templateFor(first.id)!.fix;
  },
  guide: (data) => incidentGuide(templateFor(first.id)!, data),
  view: () => templateFor(first.id)!.view,
  // Tickets for incidents are created by the incident engine, which knows their scope.
  create: async () => null,
}));