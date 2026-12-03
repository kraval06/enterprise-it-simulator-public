/**
 * The Knowledge Base's maintained content. Two sources, both kept in step with the code:
 *
 * 1. One article per ticket scenario, generated from the scenario's own diagnosis, fix
 *    and verification steps (the same text the hints use), so the KB can't drift from
 *    what the resolution validator actually checks.
 * 2. Hand-written articles for the older scenarios (whose hints are built per check),
 *    for procedures that span many tickets (major incidents, hardware repair, Device
 *    Manager codes), and for how the simulator itself works.
 *
 * `knowledgeSyncService.ensureKnowledgeBase()` applies this at startup. It never touches
 * an article someone edited in the Knowledge Base app.
 */
import { SCENARIOS } from "@/server/scenarios/definitions";
import type { ScenarioDefinition, ScenarioGuide } from "@/server/scenarios/types";
import { ISSUE_KINDS, opFor } from "@/lib/deviceIssues";
import { INFRA_FIXES } from "@/lib/infrastructure";
import { PASSWORD_POLICY_SUMMARY, PASSWORD_MIN_LENGTH } from "@/lib/passwordPolicy";

/** "at least 8 characters, with an uppercase letter, ..." for use mid-sentence. */
const POLICY = PASSWORD_POLICY_SUMMARY.replace(/\.$/, "").replace(/^A/, "a");
import { fill } from "@/server/scenarios/factory";
import { org, perOrg, srv } from "@/lib/org";

export interface KbArticleSpec {
  title: string;
  category: string;
  symptoms: string;
  prerequisites?: string;
  procedure: string;
  commands?: string;
  expectedResults?: string;
  alternatives?: string;
  escalationCriteria?: string;
  /** An existing article (by its current title) this one rewrites in place, keeping its KB number. */
  revises?: string;
}

/** Scenario categories → the Knowledge Base's categories. */
const CATEGORY: Record<string, string> = {
  Windows: "Windows 11",
  Network: "Networking",
  Printing: "Printers",
  Identity: "Entra ID",
  "Software & Licensing": "Software",
  "Device Management": "Intune",
  "Group Policy": "Active Directory",
  "Remote Access": "Remote Support",
  Drivers: "Drivers and Device Manager",
};
export const kbCategory = (scenarioCategory: string) => CATEGORY[scenarioCategory] ?? scenarioCategory;

/** Neutral wording for the values a real ticket fills in. */
const GENERIC: Record<string, string> = {
  host: "the computer",
  name: "the employee",
  first: "the employee",
  username: "<username>",
  driver: "the affected device",
  // Specific values read best as the placeholder the technician fills in.
  wrongOu: "<wrong OU>",
  rightOu: "<department OU>",
  group: "<group>",
  sku: "<license>",
  app: "<application>",
  forward: "<external address>",
  delegate: "<delegate>",
  bad: "<current value>",
  wrong: "<other user>",
  badIp: "<static IP>",
  printer: "<printer>",
  wrongPrinter: "<other printer>",
  exception: "<exception>",
  rogue: "<unapproved account>",
};
const generic = new Proxy({} as Record<string, string>, { get: (_t, k) => GENERIC[String(k)] ?? `<${String(k)}>` });
/** Commands take placeholders the technician types over: Connect-Computer <hostname>. */
const COMMAND_ARGS: Record<string, string> = { host: "<hostname>", name: "<display name>", first: "<display name>", forward: "<address>" };
const commandArgs = new Proxy({} as Record<string, string>, { get: (_t, k) => COMMAND_ARGS[String(k)] ?? `<${String(k)}>` });
/** Capitalises a sentence that now starts with a generic "the employee" / "the computer". */
const tidy = (text: string) => text.replace(/(^|[.!?:]\s+)the\b/g, (_m, p: string) => `${p}The`);
const g = (text: string) => tidy(fill(text, generic));

const steps = (items: string[]) => items.map((s, i) => `${i + 1}. ${s}`).join("\n");

const RESOLVES =
  "The ticket's resolution check reads the real state, so the ticket resolves on its own once the fix is in place. If it doesn't, the fix didn't take: re-read the diagnosis.";

const ESCALATION: Record<string, string> = {
  Hardware: "Escalate to Desktop Support (on-site) when the part is out of stock and the user can't work, or when diagnostics fail again after the repair.",
  "Drivers and Device Manager": "Escalate to IT-Helpdesk-L2 if neither a rollback nor an update clears the problem code, or the device fails on several computers of the same model.",
  Security: "Escalate to Security Operations straight away if there's any sign of active compromise (unknown sign-ins, forwarding, malware that returns after a scan).",
  "Microsoft 365": "Escalate to the Messaging team if the fault affects many users at once (check Service Desk > Major Incidents first) or returns after the fix.",
  Networking: "If several users at one site or on one service are affected, stop and check Service Desk > Major Incidents: it's shared infrastructure, not one computer.",
  Printers: "Escalate to the print vendor for hardware faults that need a technician (fuser, rollers) when no spare is held on site.",
};
const escalationFor = (category: string) =>
  ESCALATION[category] ?? "Escalate to IT-Helpdesk-L2 if the documented fix doesn't clear the problem, or the same fault affects several users at once.";

/** The article a scenario's tickets link to. */
export function scenarioArticleTitle(s: Pick<ScenarioDefinition, "title">) {
  return s.title;
}

function fromScenario(s: ScenarioDefinition): KbArticleSpec | null {
  if (!s.guide) return null;
  const raw = s.guide(generic) as ScenarioGuide | Promise<ScenarioGuide>;
  if (raw instanceof Promise) return null;
  const guide = { ...raw, direction: tidy(raw.direction), diagnosis: raw.diagnosis.map(tidy), fix: raw.fix.map(tidy), verify: raw.verify.map(tidy), note: raw.note ? tidy(raw.note) : undefined };
  const commands = (s.guide(commandArgs) as ScenarioGuide).powershell;
  const category = kbCategory(s.category);
  const reported = s.summary ? `Reported as: "${g(s.summary.short)}".\n\n${g(s.summary.description)}` : g(guide.direction);
  return {
    title: scenarioArticleTitle(s),
    category,
    symptoms: `${reported}\n\nWhere to look: ${guide.direction}`,
    prerequisites: `Tools: ${s.consoles.join(", ")}. Difficulty: ${s.tier.toLowerCase()}${s.multiStep ? " (more than one step)" : ""}.`,
    procedure: [`Cause: ${g(s.rootCause)}`, "", "Diagnose:", steps(guide.diagnosis), "", "Fix:", steps(guide.fix), ...(guide.note ? ["", `Note: ${guide.note}`] : [])].join("\n"),
    commands: commands.length ? commands.join("\n") : undefined,
    expectedResults: [...guide.verify, RESOLVES].join("\n"),
    alternatives: s.resolutionPaths.length > 1 ? `Any of these is accepted:\n${s.resolutionPaths.map((p) => `- ${g(p)}`).join("\n")}` : s.resolutionPaths.length ? `Accepted fix: ${g(s.resolutionPaths[0])}` : undefined,
    escalationCriteria: escalationFor(category),
  };
}

/** One article per scenario that has its own guide (most of them). */
export function scenarioArticles(): KbArticleSpec[] {
  return SCENARIOS.map(fromScenario).filter((a): a is KbArticleSpec => !!a);
}

/** Older scenarios build hints per check: their tickets link to these hand-written articles. */
export const LEGACY_SCENARIO_ARTICLES: Record<string, string> = {
  account_lockout: "Unlocking an Active Directory account locked out due to failed logons",
  lockout_and_password_reset: "Unlocking an Active Directory account locked out due to failed logons",
  account_expired: "Extending an expired Active Directory account (contract end date)",
  system_file_corruption: "Running SFC and DISM to repair Windows system files",
  display_driver_regression: "Updating a graphics driver safely",
  webcam_code10: "Troubleshooting a webcam that isn't detected in Teams",
  usb_storage_blocked: "USB storage blocked by the USBSTOR registry setting (Code 39)",
  spooler_disabled: "Starting a Windows service whose startup type is Disabled (error 1058)",
  new_hire_onboarding: "Provisioning accounts and hardware for a new employee (onboarding)",
  compromised_account: "Containing a compromised account (phished password)",
  entra_device_disabled: "Re-enabling a disabled device object in Entra ID",
  password_reset: "Resetting an AD password and communicating it securely",
  account_disabled_return: "Re-enabling a disabled Active Directory account",
  entra_signin_blocked: "Unblocking an Entra ID sign-in blocked by Conditional Access",
  print_spooler_stopped: "Restarting the Print Spooler service to clear a stuck print queue",
  printer_offline: "Bringing an offline network printer back online",
  software_install: "Deploying software to a computer with Intune",
  software_failed_deployment: "Deploying software to a computer with Intune",
  software_license_required: "Deploying software to a computer with Intune",
  software_approval_group: "Deploying software to a computer with Intune",
  share_access_read: "Restoring access to a shared network drive",
  share_access_modify: "Restoring access to a shared network drive",
  share_access_denied: "Restoring access to a shared network drive",
  device_offline: 'Resolving "Network cable unplugged" when the cable is connected',
  dns_misconfigured: "Correcting incorrect DNS server settings on a workstation",
  network_multi_fault: "Working a ticket with more than one fault",
  device_noncompliant: "Investigating and remediating a noncompliant Intune device",
  compliance_multi_fault: "Investigating and remediating a noncompliant Intune device",
  hardware_replacement: "Replacing a failed laptop and transferring the employee's assignment",
  domain_trust_failure: "Fixing a broken domain trust relationship on a workstation",
  local_admin_disabled: "Checking and resetting a local user account with net user / Get-LocalUser",
  bitlocker_recovery_rotation: "Rotating a device's BitLocker recovery key after a support incident",
  firewall_block_rule: "Configuring Windows Firewall rules for a line-of-business app",
  windows_update_stalled: "Troubleshooting Windows Update error 0x80070422",
};

/** The KB article for a scenario's tickets, by title. */
export function articleTitleForScenario(scenarioId: string | null | undefined): string | undefined {
  if (!scenarioId) return undefined;
  if (LEGACY_SCENARIO_ARTICLES[scenarioId]) return LEGACY_SCENARIO_ARTICLES[scenarioId];
  const s = SCENARIOS.find((x) => x.id === scenarioId);
  return s && fromScenario(s) ? scenarioArticleTitle(s) : undefined;
}

const RDP_CONNECT = "Open Remote Desktop Connection, type the computer name, and connect (or open the device in Intune and click Remote Desktop). The remote computer's tools are on its desktop and in its Start menu.";

/** Rewrites of seeded articles whose steps no longer matched the simulator, and new articles. */
/** Built per organization identity: server names and the domain follow the current org. */
export const handwrittenArticles = perOrg((): KbArticleSpec[] => [
  // ── Rewritten seed articles ──────────────────────────────────────────────────────────
  {
    revises: "Unlocking an Active Directory account locked out due to failed logons",
    title: "Unlocking an Active Directory account locked out due to failed logons",
    category: "Account Management",
    symptoms: 'The user can\'t sign in anywhere and sees "The referenced account is currently locked out". Their PC is fine; the same happens on any computer.',
    prerequisites: "Tools: Active Directory Users and Computers (or Employee Directory), Windows PowerShell.",
    procedure: steps([
      'Open Active Directory Users and Computers and search for the username or display name on the Organizational Units tab.',
      'Open the user and the "Active Directory" tab. "Lockout status" shows Locked out; note "Bad password count". "Account status" is still Enabled (if it says Disabled, see "Re-enabling a disabled Active Directory account").',
      'Click "Unlock Account" at the top of the page (it only appears while the account is locked).',
      'If the user has also forgotten their password, click "Reset Password" too, or they will lock themselves out again. See "Resetting an AD password and communicating it securely".',
      "Ask whether they changed their password recently on another device: a phone or mapped drive still using the old password is the usual cause of repeat lockouts.",
    ]),
    commands: "Get-ADUser -Identity <username> -Properties LockedOut\nUnlock-ADAccount -Identity <username>\nnet user <username>",
    expectedResults: `Get-ADUser shows LockedOut : False and the "Unlock Account" button is gone. net user <username> shows "Account locked  No".\n${RESOLVES}`,
    alternatives: "Unlock-ADAccount in PowerShell does the same as the button.",
    escalationCriteria: "If the account locks again within minutes of unlocking with no user activity, escalate to Security: something is trying passwords against it.",
  },
  {
    revises: "Resetting an AD password and communicating it securely",
    title: "Resetting an AD password and communicating it securely",
    category: "Account Management",
    symptoms: "The user has forgotten their password, or a password must be replaced (for example after a phishing report). The account itself is enabled and not locked.",
    prerequisites: `Tools: Active Directory Users and Computers, Microsoft Entra Admin Center or Employee Directory. Verify the caller's identity first. Password policy: ${POLICY}.`,
    procedure: steps([
      "Verify the caller's identity under the identity-verification policy before changing anything.",
      'Open the user in Active Directory Users and Computers (or Employee Directory) and click "Reset Password" at the top of their page.',
      `Type a temporary password twice. The checklist under the field shows each rule; it must have at least ${PASSWORD_MIN_LENGTH} characters with an uppercase letter, a lowercase letter, a number and a special character (for example Test123!). "Reset password" stays disabled until it does.`,
      'Confirm the high-risk prompt. "Password last set" changes to now and the user must change the password at next sign-in. If they have a Workplace portal login, it takes the same temporary password.',
      "Give the temporary password through an approved channel only (phone call to the verified user, or their manager in person). Never by email or chat.",
      "If the account was also locked, unlock it as well.",
    ]),
    commands: "Get-ADUser -Identity <username>\nnet user <username>",
    expectedResults: `"Password last set" shows today. The user signs in with the temporary password and is made to choose a new one.\n${RESOLVES}`,
    alternatives: "Users who know their current password can change it themselves in the Workplace portal. The simulator has no Set-ADAccountPassword cmdlet; resets are done from the account page.",
    escalationCriteria: "Escalate to Security if the reset follows a suspected compromise: also revoke sessions (see \"Containing a compromised account (phished password)\").",
  },
  {
    revises: 'Resolving "Network cable unplugged" when the cable is connected',
    title: 'Resolving "Network cable unplugged" when the cable is connected',
    category: "Networking",
    symptoms: "One computer has no network at all (not even the internet) and a restart didn't help. Remote Desktop refuses to connect because the computer is offline. Other people nearby are fine.",
    prerequisites: "Tools: Remote Desktop Connection (out-of-band console), Device Manager on the computer.",
    procedure: steps([
      RDP_CONNECT,
      'Remote Desktop refuses the connection: the computer is offline. Choose "Open out-of-band console" on the failure message; it reaches the machine below Windows.',
      'In the console, open Network Connections: "Overall status" shows OFFLINE.',
      "Open Device Manager: under Network adapters, check whether Ethernet and Wi-Fi are disabled (Code 22), missing a driver (Code 28) or stopped with a problem (Code 43). See \"Device Manager problem codes and what fixes each\".",
      "Enable the disabled adapter (Network Connections or Device Manager), or fix its driver. If the cable really is out, the ticket says so in Network Connections (\"Network cable unplugged\").",
    ]),
    commands: "Connect-Computer <hostname>\nGet-NetAdapter\nEnable-NetAdapter -Name Ethernet\nEnable-NetAdapter -Name \"Wi-Fi\"\nTest-NetConnection <hostname>",
    expectedResults: `"Overall status" in Network Connections reads ONLINE and ping <hostname> answers.\n${RESOLVES}`,
    alternatives: "Several computers offline at once is a different problem: check Service Desk > Major Incidents and Network Administration for a switch or Wi-Fi outage.",
    escalationCriteria: "Escalate for an on-site visit when the adapter hardware itself fails diagnostics (Hardware Diagnostics on the out-of-band console).",
  },
  {
    revises: "Correcting incorrect DNS server settings on a workstation",
    title: "Correcting incorrect DNS server settings on a workstation",
    category: "Networking",
    symptoms: `The internet works but internal names don't: mapped drives, the intranet and \\\\${srv("FS01")} fail with "server not found". Only this computer is affected.`,
    prerequisites: "Tools: Remote Desktop Connection (Network Connections on the computer), Windows PowerShell. Corporate DNS servers: 10.10.1.10, 10.10.1.11.",
    procedure: steps([
      RDP_CONNECT,
      `Open Network Connections and compare "DNS servers" with the corporate standard shown below the field (10.10.1.10, 10.10.1.11). Public resolvers such as 8.8.8.8 can't resolve ${org().adDomain}.`,
      'Replace the DNS servers value with 10.10.1.10, 10.10.1.11 and click Apply.',
    ]),
    commands: `Connect-Computer <hostname>\nGet-NetIPConfiguration\nnslookup ${srv("FS01")}`,
    expectedResults: `Get-NetIPConfiguration shows the corporate DNS servers and nslookup ${srv("FS01")} returns 10.10.2.20.\n${RESOLVES}`,
    alternatives: "If the DNS settings are right but nothing internal resolves for anyone, the DNS servers themselves are down: see \"Investigating a shared-service outage (major incident runbook)\". The simulator changes DNS through Network Connections; there is no Set-DnsClientServerAddress cmdlet.",
    escalationCriteria: "Escalate to Network Services if the corporate DNS servers are configured and reachable but still return wrong answers.",
  },
  {
    revises: "Restarting the Print Spooler service to clear a stuck print queue",
    title: "Restarting the Print Spooler service to clear a stuck print queue",
    category: "Printers",
    symptoms: "Jobs sit in the queue and never print. If only one user is affected, the problem is on their PC; if everyone using one printer is affected, it's the print server's queue.",
    prerequisites: "Tools: Remote Desktop Connection (Services on the PC), Printer Management (print server queues).",
    procedure: steps([
      "Decide where the queue is stuck: one user (their PC's spooler) or everyone on that printer (the print server).",
      "One user: connect to their computer with Remote Desktop, open Services and find Print Spooler. If it's Stopped, click Start. If Start fails with error 1058, its startup type is Disabled: see \"Starting a Windows service whose startup type is Disabled (error 1058)\".",
      'Everyone on one printer: open Printer Management, find the printer and click "Restart spooler". This clears the stuck queue and brings the printer back online.',
      'If the queue is clear but jobs still fail, check the printer\'s consumables (toner, fuser) in Printer Management.',
    ]),
    commands: "Connect-Computer <hostname>\nGet-Service -Name Spooler\nStart-Service -Name Spooler\nGet-Printer\nGet-PrintJob -PrinterName <printer>",
    expectedResults: `Get-Service -Name Spooler shows Running, and the printer's queue in Printer Management is empty and Online.\n${RESOLVES}`,
    alternatives: '"Print queue stuck", "Printer out of toner" and "Printer fuser failed" have their own articles.',
    escalationCriteria: "If the spooler stops again within minutes, check Event Viewer for a crashing driver and reinstall the printer driver; escalate to L2 if it still fails.",
  },
  {
    revises: "Investigating and remediating a noncompliant Intune device",
    title: "Investigating and remediating a noncompliant Intune device",
    category: "Intune",
    symptoms: "Intune reports the device as Noncompliant, and Conditional Access may block Microsoft 365 apps on it. The user may not notice anything else.",
    prerequisites: "Tools: Microsoft Intune Admin Center, Remote Desktop Connection (Services).",
    procedure: steps([
      'Open Microsoft Intune Admin Center > Devices, search for the computer and open it.',
      'Click "Sync" to see the per-policy compliance breakdown. Note every failing check; there may be more than one.',
      'Encryption off: click "Enable BitLocker" on the device page.',
      "Microsoft Defender Antivirus (WinDefend) or Windows Defender Firewall (MpsSvc) stopped: connect with Remote Desktop, open Services and start it.",
      'Click "Sync" again; compliance is only re-evaluated on sync.',
    ]),
    commands: "Connect-Computer <hostname>\nGet-BitLockerVolume\nStart-Service -Name WinDefend\nStart-Service -Name MpsSvc\nGet-MgDevice <hostname>",
    expectedResults: `After Sync the device shows COMPLIANT and every policy check passes.\n${RESOLVES}`,
    alternatives: "Stopping the firewall service to make an app work breaks compliance: disable the one bad firewall rule instead.",
    escalationCriteria: "Escalate to Endpoint Engineering if a device stays noncompliant with every setting healthy after two syncs.",
  },
  {
    revises: "Replacing a failed laptop and transferring the employee's assignment",
    title: "Replacing a failed laptop and transferring the employee's assignment",
    category: "Hardware",
    symptoms: "The user's computer is physically broken and already marked In Repair, so they have no working laptop or desktop.",
    prerequisites: "Tools: IT Asset Management, Employee Directory.",
    procedure: steps([
      "Open IT Asset Management, search for the failed asset and confirm its status is In Repair.",
      "Filter by status In Storage and category Laptop (or Desktop) to find an unassigned spare.",
      'Open the spare and click "Check Out", pick the employee and confirm. It moves to In Use, assigned to them.',
      'Leave the failed asset In Repair until it\'s fixed ("Repair Complete" later puts it back into storage).',
    ]),
    expectedResults: `The employee's Hardware tab in Employee Directory lists the new asset as In Use.\n${RESOLVES}`,
    alternatives: 'If the computer can be repaired quickly instead, see "Repairing hardware: diagnostics, work orders, parts and verification".',
    escalationCriteria: "Escalate to IT Asset Management when no spare is In Storage for the needed category.",
  },
  {
    revises: "Bringing an offline network printer back online",
    title: "Bringing an offline network printer back online",
    category: "Printers",
    symptoms: "Several people near the same printer can't print; the printer shows Offline or Error on the print server.",
    prerequisites: "Tools: Printer Management.",
    procedure: steps([
      "Open Printer Management and find the printer. Check its status, spooler state and queued jobs.",
      'Status Error, or the spooler stopped: click "Restart spooler". It restarts the spooler, clears the queue and brings the printer online.',
      'Status Offline with the spooler running: click "Bring online".',
      'Still failing: check toner and fuser, and use "Reinstall driver" for a corrupt driver.',
    ]),
    commands: "Get-Printer\nGet-PrintJob -PrinterName <printer>",
    expectedResults: `The printer shows Online with the spooler running.\n${RESOLVES}`,
    alternatives: "Printer state is changed from Printer Management; the PowerShell printer cmdlets are read-only here.",
    escalationCriteria: "Escalate to the print vendor for hardware faults (fuser, paper path) when no spare part is on site.",
  },
  {
    revises: "Fixing a broken domain trust relationship on a workstation",
    title: "Fixing a broken domain trust relationship on a workstation",
    category: "Active Directory",
    symptoms: 'Domain sign-ins fail on one workstation with "The trust relationship between this workstation and the primary domain failed", while the same user can sign in elsewhere.',
    prerequisites: "Tools: Microsoft Intune Admin Center.",
    procedure: steps([
      "Open Microsoft Intune Admin Center > Devices and search for the computer.",
      'Open the device: "Domain joined" shows No.',
      'Click "Join Domain", then "Restart" so the user signs in against the restored trust.',
    ]),
    commands: "Get-MgDevice <hostname>\nRestart-Computer -ComputerName <hostname>",
    expectedResults: `"Domain joined" shows Yes on the device page.\n${RESOLVES}`,
    alternatives: "Joining the domain is an Intune device action in this simulator; there is no Add-Computer cmdlet.",
    escalationCriteria: `Escalate to L2 if the computer can't reach a domain controller (Test-NetConnection ${srv("DC01")} -Port 389 fails) once rejoined.`,
  },
  {
    revises: "Enrolling a domain-joined computer that is missing from Intune",
    title: "Enrolling a domain-joined computer that is missing from Intune",
    category: "Intune",
    symptoms: "The computer exists in Active Directory but Intune shows it as not enrolled or NOT EVALUATED, so no compliance policies apply.",
    prerequisites: "Tools: Active Directory Users and Computers, Microsoft Intune Admin Center.",
    procedure: steps([
      "In Active Directory Users and Computers, confirm the computer object exists in the user's OU.",
      "In Microsoft Intune Admin Center > Devices, open the computer and check its enrollment state.",
      'For a device that dropped out of Intune, follow the "Device dropped out of Intune" article. For one that hasn\'t checked in recently, see "Device hasn\'t checked in".',
      "New hardware is enrolled for its user in Administrator Control Panel > Enroll Device (admin only).",
    ]),
    commands: "Get-MgDevice <hostname>",
    expectedResults: "The device shows Enrolled with a recent check-in, and compliance is evaluated.",
    escalationCriteria: "Escalate to Endpoint Engineering if enrollment fails repeatedly with the device online.",
  },
  {
    revises: "Restoring access to a shared network drive",
    title: "Restoring access to a shared network drive",
    category: "File Services",
    symptoms: "A user can't open a shared folder (Access denied), or needs Read or Modify access to one. Others in their team may be fine.",
    prerequisites: "Tools: Network Administration > File Shares, Active Directory Users and Computers. Access is granted through security groups, never to individual users.",
    procedure: steps([
      'Open Network Administration > File Shares, select the share, and use "Check effective access" with the user. It shows their effective level and which groups grant or deny it.',
      'A group with a DENY entry (for example FS-Restricted-Deny) is listed: remove the user from that group. A deny always beats an allow, so adding groups won\'t help.',
      "Otherwise add the user to the group that grants exactly the requested level (FS-<share>-Read or FS-<share>-Modify). Don't use a broader group: more access than requested fails the check.",
      "Group membership applies at sign-in: ask the user to sign out and back in.",
    ]),
    commands: 'Get-ADGroupMember -Identity "<group>"\nAdd-ADGroupMember -Identity "<group>" -Members <username>\nRemove-ADGroupMember -Identity "<deny group>" -Members <username>',
    expectedResults: `"Check effective access" shows exactly the requested level.\n${RESOLVES}`,
    alternatives: 'If the drive is missing rather than denied, check the drive-mapping GPO ("Drive-mapping GPO unlinked") and the user\'s OU ("User in the wrong OU"). If nobody can reach the server, see the major incident runbook.',
    escalationCriteria: "Escalate requests for shares the user's manager hasn't approved to the data owner.",
  },
  {
    revises: "Running SFC and DISM to repair Windows system files",
    title: "Running SFC and DISM to repair Windows system files",
    category: "Windows 11",
    symptoms: "Several built-in Windows components crash (Start menu, Settings), and a cumulative update fails with 0x800f081f.",
    prerequisites: "Tools: Windows PowerShell (Connect-Computer), Event Viewer on the computer. The computer must be online: DISM downloads repair files.",
    procedure: steps([
      "Event Viewer on the computer: Application Error 1000 for StartMenuExperienceHost.exe or SystemSettings.exe, and WindowsUpdateClient event 20 with 0x800F081F.",
      'In PowerShell run Connect-Computer <hostname>, then sfc /verifyonly (integrity violations) and DISM /Online /Cleanup-Image /ScanHealth ("The component store is repairable").',
      "Run DISM /Online /Cleanup-Image /RestoreHealth first. SFC repairs files from the component store, so it can't fix anything while the store itself is damaged.",
      'Then run sfc /scannow: it now reports "found corrupt files and successfully repaired them".',
    ]),
    commands: "Connect-Computer <hostname>\nsfc /verifyonly\nDISM /Online /Cleanup-Image /ScanHealth\nDISM /Online /Cleanup-Image /RestoreHealth\nsfc /scannow\nDISM /Online /Cleanup-Image /CheckHealth",
    expectedResults: `sfc /verifyonly finds no integrity violations and DISM /CheckHealth reports no corruption. Windows Update can now install the failed update.\n${RESOLVES}`,
    alternatives: "Running sfc /scannow first is harmless but won't succeed until DISM has repaired the store.",
    escalationCriteria: "Escalate for a reimage if DISM /RestoreHealth fails with the computer online.",
  },
  {
    revises: "Checking and resetting a local user account with net user / Get-LocalUser",
    title: "Checking and resetting a local user account with net user / Get-LocalUser",
    category: "Account Management",
    symptoms: "A local account on one computer (for example the break-glass local administrator) can't sign in. It doesn't appear in Active Directory because it lives on the device.",
    prerequisites: "Tools: Windows PowerShell.",
    procedure: steps([
      "Open Windows PowerShell and run Connect-Computer <hostname> to target the device.",
      'Run Get-LocalUser: the account shows Enabled False.',
      "Run Enable-LocalUser -Name <account>.",
      "Check membership with net localgroup administrators if the account should be an administrator.",
    ]),
    commands: "Connect-Computer <hostname>\nGet-LocalUser\nEnable-LocalUser -Name <account>\nnet user <account>\nnet localgroup administrators",
    expectedResults: `Get-LocalUser -Name <account> shows Enabled : True.\n${RESOLVES}`,
    alternatives: 'For local administrator requests and unapproved administrators, see "Temporary local admin request" and "Unapproved local administrator".',
    escalationCriteria: "Escalate to Security if a local account was disabled or added without a change record.",
  },
  {
    revises: "Rotating a device's BitLocker recovery key after a support incident",
    title: "Rotating a device's BitLocker recovery key after a support incident",
    category: "Security",
    symptoms: "A BitLocker recovery key was read out to a user (for example after a firmware update triggered recovery). The device works again, but the disclosed key is still valid.",
    prerequisites: "Tools: Microsoft Intune Admin Center.",
    procedure: steps([
      "Open Microsoft Intune Admin Center > Devices and open the computer.",
      "Reveal the BitLocker recovery key and note its last digits: it is the disclosed key.",
      'Click "Rotate BitLocker Key".',
    ]),
    commands: "Connect-Computer <hostname>\nGet-BitLockerVolume",
    expectedResults: `The recovery key shown in Intune has changed.\n${RESOLVES}`,
    alternatives: 'If BitLocker is off altogether, see "BitLocker turned off".',
    escalationCriteria: "Escalate to Security if a recovery key was disclosed to anyone other than the verified device owner.",
  },
  {
    revises: "Configuring Windows Firewall rules for a line-of-business app",
    title: "Configuring Windows Firewall rules for a line-of-business app",
    category: "Security",
    symptoms: "One application on one computer can't reach its service port, while the network and the firewall service are fine.",
    prerequisites: "Tools: Remote Desktop Connection (Windows Defender Firewall), Windows PowerShell.",
    procedure: steps([
      RDP_CONNECT,
      "Open Windows Defender Firewall and look for an enabled inbound block rule covering the application's port (often a broad rule someone added).",
      'Click "Disable" next to that one rule. Don\'t stop the firewall service: that breaks compliance.',
    ]),
    commands: 'Connect-Computer <hostname>\nGet-NetFirewallRule\nDisable-NetFirewallRule -DisplayName "<rule>"\nTest-NetConnection <hostname> -Port 8080',
    expectedResults: `The rule shows Enabled : False and Test-NetConnection to the port succeeds.\n${RESOLVES}`,
    escalationCriteria: "Escalate to Security if you don't know why the rule exists; it may be a deliberate control.",
  },
  {
    revises: "Updating a graphics driver safely",
    title: "Updating a graphics driver safely",
    category: "Drivers and Device Manager",
    symptoms: "Docked external monitors went black overnight without anyone touching the hardware. Device Manager shows the display adapter with Code 43.",
    prerequisites: "Tools: Remote Desktop Connection (Device Manager, Event Viewer).",
    procedure: steps([
      RDP_CONNECT,
      "Open Device Manager > Display adapters > the adapter > Properties: Code 43, and the driver version carries a known-issue note.",
      "Event Viewer: Kernel-PnP 400 shows the driver was installed last night; Display 4101 shows it crashing.",
      'Click "Roll Back Driver" to return to the previous version, or "Update driver" to take the fixed release from Windows Update.',
    ]),
    commands: "Connect-Computer <hostname>\nGet-PnpDevice -Class Display\npnputil /enum-devices /problem",
    expectedResults: `Device Manager shows the adapter working properly.\n${RESOLVES}`,
    alternatives: 'See "Device Manager problem codes and what fixes each" for the other codes.',
    escalationCriteria: "Escalate to Endpoint Engineering to block the bad driver if several computers of the same model are affected.",
  },
  {
    revises: "Troubleshooting a webcam that isn't detected in Teams",
    title: "Troubleshooting a webcam that isn't detected in Teams",
    category: "Hardware",
    symptoms: "Teams or Zoom says there's no camera, though the hardware is present.",
    prerequisites: "Tools: Remote Desktop Connection (Device Manager, System Tools, Settings), Hardware Diagnostics.",
    procedure: steps([
      RDP_CONNECT,
      'Open Device Manager > Cameras. "This device cannot start. (Code 10)" means a damaged driver install: "Uninstall device", then "Scan for hardware changes". Disabling and re-enabling does not repair it.',
      'No problem code, but System Tools lists "Camera access blocked for desktop apps": run "Allow desktop apps to use the camera".',
      "Neither: run Hardware Diagnostics. A failed camera module needs a work order (see the hardware repair article).",
    ]),
    commands: "Connect-Computer <hostname>\nGet-PnpDevice -Class Camera\npnputil /remove-device \"<instance id>\"\npnputil /scan-devices",
    expectedResults: `Device Manager shows the camera working properly and the meeting app sees it.\n${RESOLVES}`,
    alternatives: '"Camera blocked for desktop apps" and "Webcam failed" have their own articles.',
    escalationCriteria: "Escalate for an on-site repair when diagnostics report the camera module failed.",
  },
  {
    revises: "Resolving a frozen Remote Desktop session",
    title: "Resolving a frozen Remote Desktop session",
    category: "Remote Support",
    symptoms: "A Remote Desktop session hangs or won't connect.",
    prerequisites: "Tools: Remote Desktop Connection, Microsoft Intune Admin Center, Network Administration.",
    procedure: steps([
      "Disconnect cleanly and reconnect; most freezes are transient.",
      'If the connection is refused, read the reason. "Offline": use "Open out-of-band console" on the message. "Remote Desktop is turned off": turn it on from the device in Intune or from the out-of-band console.',
      "If every computer refuses, check Network Administration: a switch, router or core resource that is down makes everything behind it unreachable (see \"Network Administration: simulated outages and Restore all\").",
      "If the device is online but sessions keep freezing, restart it from Intune.",
    ]),
    commands: "Test-NetConnection <hostname>\nRestart-Computer -ComputerName <hostname>",
    expectedResults: "The session connects and the remote desktop responds.",
    escalationCriteria: "Escalate to Network Services if several computers at one site can't be reached and Network Administration shows the site's switch down.",
  },
  {
    revises: "Provisioning accounts and hardware for a new employee (onboarding)",
    title: "Provisioning accounts and hardware for a new employee (onboarding)",
    category: "Onboarding and Offboarding",
    symptoms: "HR has requested accounts and a computer for a new hire starting soon.",
    prerequisites: "Tools: Employee Directory (Onboard new hire), IT Asset Management, Administrator Control Panel.",
    procedure: steps([
      "Read the request for name, title, department, manager and license.",
      'In Employee Directory click "Onboard new hire": enter the details, the department, the license, an In Storage laptop and a computer name, then Start onboarding. Each step\'s result is listed.',
      "Or by hand, in this order: New Employee (in the department) → add to the department group → assign the license → check out a laptop in IT Asset Management → enroll it for the hire in Administrator Control Panel > Enroll Device.",
      `Set the first password with the reset dialog (policy: ${POLICY}).`,
    ]),
    commands: "Get-ADUser -Identity <username> -Properties *\nGet-ADGroupMember <department group>",
    expectedResults: `The account is in the department OU and group, holds the license, and has an In Use laptop that's enrolled in Intune and domain-joined.\n${RESOLVES}`,
    escalationCriteria: "Escalate to the license owner if the requested license has no free seats.",
  },
  {
    revises: "Resolving repeated Outlook credential prompts",
    title: "Resolving repeated Outlook credential prompts",
    category: "Microsoft 365",
    symptoms: "Outlook keeps asking for the password even though the user types it correctly.",
    prerequisites: "Tools: Remote Desktop Connection (System Tools), Microsoft Entra Admin Center, Active Directory Users and Computers.",
    procedure: steps([
      "Check the account first: in Active Directory Users and Computers make sure it isn't locked, expired or past its password age, and in Entra ID that cloud sign-in isn't disabled.",
      'Connect to the computer with Remote Desktop and open System Tools. "Outlook: repeated credential prompts" means stale saved credentials: run "Clear saved Office credentials".',
      'If Problems detected lists "Outlook: profile load failed" instead, run "Create a new Outlook profile".',
    ]),
    commands: `Connect-Computer <hostname>\ncmdkey /delete:MicrosoftOffice16_Data:SSPI:<username>@${org().emailDomain}\nGet-ADUser -Identity <username> -Properties LockedOut`,
    expectedResults: `Outlook opens without prompting and Problems detected is clear.\n${RESOLVES}`,
    alternatives: '"Outlook stale cached credentials", "Cloud account disabled, AD enabled" and "Outlook profile corrupt" have their own articles.',
    escalationCriteria: "Escalate to Messaging if many users are prompted at once: check Major Incidents for an Exchange outage.",
  },

  // ── New articles ─────────────────────────────────────────────────────────────────────
  {
    title: "Troubleshooting Windows Update error 0x80070422",
    category: "Windows 11",
    symptoms: '"Check for updates" fails with 0x80070422 and the computer has fallen behind on required updates.',
    prerequisites: "Tools: Remote Desktop Connection (Services, Settings > Windows Update).",
    procedure: steps([
      RDP_CONNECT,
      "Open Services: Windows Update (wuauserv) is Stopped. If its startup type is Disabled, set it to Manual or Automatic first (Start fails with error 1058 otherwise).",
      "Start Windows Update.",
      'In the remote Settings > Windows Update, click "Check for updates", then "Install all".',
      'Click "Restart now" so the cumulative update finishes installing.',
    ]),
    commands: "Connect-Computer <hostname>\nGet-Service -Name wuauserv\nSet-Service -Name wuauserv -StartupType Manual\nStart-Service -Name wuauserv\nGet-WindowsUpdate\nInstall-WindowsUpdate -AcceptAll\nRestart-Computer",
    expectedResults: `Settings > Windows Update shows "You're up to date" and the history lists the cumulative update.\n${RESOLVES}`,
    alternatives: 'Error 0x80248007 is a damaged update store ("Windows Update store damaged"); paused updates are "Updates paused and forgotten".',
    escalationCriteria: `Escalate if updates still fail with the service running and the store reset: check WSUS (${srv("APP02")}) in Network Administration.`,
  },
  {
    title: "Extending an expired Active Directory account (contract end date)",
    category: "Account Management",
    symptoms: "The account isn't locked or disabled, but on-premises sign-in is refused. Cloud sign-in may still work, because Entra Connect doesn't sync accountExpires.",
    prerequisites: "Tools: Active Directory Users and Computers or Employee Directory, Command Prompt.",
    procedure: steps([
      'Open the user and the "Active Directory" tab. "Account expires" is in the past and "Can sign in" lists "the account expired".',
      "Confirm the new end date with the manager or HR (contract extended).",
      'Set "Account expires" to the new date, or Never, and save.',
    ]),
    commands: "Get-ADUser -Identity <username> -Properties AccountExpirationDate\nSet-ADAccountExpiration -Identity <username> -DateTime 2027-06-30\nClear-ADAccountExpiration -Identity <username>\nnet user <username>",
    expectedResults: `net user <username> shows a future "Account expires" (or Never) and the account can sign in.\n${RESOLVES}`,
    alternatives: 'An expired password is different: see "AD password expired".',
    escalationCriteria: "Don't extend an account without the manager's or HR's confirmation.",
  },
  {
    title: "Re-enabling a disabled Active Directory account",
    category: "Account Management",
    symptoms: "The user can't sign in anywhere after returning from leave. Nothing is wrong with their PC.",
    prerequisites: "Tools: Active Directory Users and Computers.",
    procedure: steps([
      'Open the user and the "Active Directory" tab. "Account status" shows Disabled (lockout isn\'t the problem).',
      "Confirm the return with HR or the manager.",
      'Click "Enable Account". The change syncs to Entra ID automatically.',
    ]),
    commands: "Get-ADUser -Identity <username>\nEnable-ADAccount -Identity <username>\nnet user <username>",
    expectedResults: `"Account status" shows Enabled and net user shows "Account active  Yes".\n${RESOLVES}`,
    alternatives: 'If AD is enabled but cloud sign-in is disabled, see "Cloud account disabled, AD enabled".',
    escalationCriteria: "Never re-enable an account disabled for a security or HR reason without written approval.",
  },
  {
    title: "Containing a compromised account (phished password)",
    category: "Security",
    symptoms: "Sign-in logs show failures followed by a success from an unfamiliar location without MFA. The user may report a suspicious email or prompts they didn't start.",
    prerequisites: "Tools: Microsoft Entra Admin Center, Active Directory Users and Computers.",
    procedure: steps([
      "Entra Admin Center > Sign-in Logs: filter for the user and confirm the pattern (failures, then a foreign success).",
      `Reset the password (Reset Password on the user's page; policy: ${POLICY}).`,
      'In Entra Admin Center > Users > the user > "Entra ID" tab, click "Revoke sessions". Both are needed: a reset alone leaves the attacker\'s session; revoking alone leaves them the password.',
      "Check the mailbox for forwarding rules added by the attacker (see \"Unexpected mail forwarding\").",
      "Optional hardening: require MFA registration.",
    ]),
    commands: "Get-ADUser -Identity <username>\nGet-MgUser <username>",
    expectedResults: `The Entra ID tab shows sessions revoked after the ticket opened, and "Password last set" is today.\n${RESOLVES}`,
    escalationCriteria: "Always notify Security Operations of a confirmed compromise.",
  },
  {
    title: "Unblocking an Entra ID sign-in blocked by Conditional Access",
    category: "Entra ID",
    symptoms: 'On-premises AD is fine, but cloud sign-in fails with "Sign-in blocked by Conditional Access".',
    prerequisites: "Tools: Microsoft Entra Admin Center.",
    procedure: steps([
      "Entra Admin Center > Sign-in Logs: the latest failure reads \"Sign-in blocked by Conditional Access\".",
      "Confirm with Security that the flagged sign-in was legitimate before unblocking.",
      'Users > the user > "Entra ID" tab: click "Unblock Sign-in".',
    ]),
    commands: "Get-MgUser <username>",
    expectedResults: `The Entra ID tab shows sign-in allowed.\n${RESOLVES}`,
    escalationCriteria: "If Security hasn't cleared the sign-in, leave it blocked and treat it as a possible compromise.",
  },
  {
    title: "Re-enabling a disabled device object in Entra ID",
    category: "Entra ID",
    symptoms: "The PC is healthy and compliant in Intune, yet one Conditional Access-protected app (for example a line-of-business dispatch app) rejects it.",
    prerequisites: "Tools: Microsoft Entra Admin Center.",
    procedure: steps([
      "Entra Admin Center > Devices: find the computer; its state shows Disabled.",
      'Use "What If" (bottom of the Enterprise applications tab) with the user, the app and the computer to see which check fails.',
      'Click "Enable" next to the computer on the Devices tab.',
    ]),
    expectedResults: `What If for the app on the computer now returns Success.\n${RESOLVES}`,
    escalationCriteria: "Escalate to Security if you can't find who disabled the device and why.",
  },
  {
    title: "USB storage blocked by the USBSTOR registry setting (Code 39)",
    category: "Drivers and Device Manager",
    symptoms: "USB drives and the card reader don't appear on one computer. Group Policy isn't involved: a one-off script changed a driver setting.",
    prerequisites: "Tools: Remote Desktop Connection (Device Manager, Registry Editor).",
    procedure: steps([
      RDP_CONNECT,
      'Device Manager: "USB Mass Storage Device" shows Code 39.',
      "Registry Editor: HKLM > SYSTEM > CurrentControlSet > Services > USBSTOR has Start = 4 (disabled). The default is 3 (load on demand).",
      "Set Start to 3.",
    ]),
    commands: "Connect-Computer <hostname>\nreg query HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start\nreg add HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start /t REG_DWORD /d 3 /f",
    expectedResults: `Device Manager shows the card reader working properly.\n${RESOLVES}`,
    escalationCriteria: "Check with Security before re-enabling USB storage on a computer where it may have been blocked on purpose.",
  },
  {
    title: "Starting a Windows service whose startup type is Disabled (error 1058)",
    category: "Windows 11",
    symptoms: 'A service is stopped and clicking Start fails with "The service cannot be started... because it is disabled" (error 1058). Common after the PrintNightmare mitigation left Print Spooler disabled.',
    prerequisites: "Tools: Remote Desktop Connection (Services), Windows PowerShell.",
    procedure: steps([
      RDP_CONNECT,
      "Open Services: the service shows Stopped, Startup: Disabled. Event 7040 records the change.",
      "Change its startup type to Automatic (or Manual, as appropriate).",
      "Start it.",
    ]),
    commands: "Connect-Computer <hostname>\nGet-Service -Name <service>\nSet-Service -Name <service> -StartupType Automatic\nStart-Service -Name <service>",
    expectedResults: `Get-Service shows Running with StartType Automatic.\n${RESOLVES}`,
    escalationCriteria: "Check the change record first: a service disabled as a security mitigation may need Security's approval to turn back on.",
  },
  {
    title: "Deploying software to a computer with Intune",
    category: "Software",
    symptoms: "A user needs an application installed, or an earlier deployment shows Failed.",
    prerequisites: "Tools: Microsoft Intune Admin Center, Employee Directory (licenses), Active Directory Users and Computers (approval groups).",
    procedure: steps([
      "Open Microsoft Intune Admin Center > Devices, open the user's computer and check its installed apps.",
      "Check the catalog entry's prerequisite. A licensed app needs the license assigned (Employee Directory > the user > \"Entra ID\" tab > Assigned licenses). An approval-gated app needs the user in its approval group.",
      'Meet the prerequisite first; deploying without it fails.',
      'On the device page click "Deploy app", choose the app and click Deploy. If Intune reports Failed with a transient error, deploy again.',
    ]),
    commands: 'Get-ADGroupMember -Identity "<approval group>"\nAdd-ADGroupMember -Identity "<approval group>" -Members <username>',
    expectedResults: `Intune shows the app as SUCCEEDED in the computer's installed apps, and its shortcut appears on the computer's desktop in Remote Desktop.\n${RESOLVES}`,
    alternatives: "Deploying the wrong app, or the right app to a different computer, doesn't count.",
    escalationCriteria: "Escalate to the license owner if no seats are free, and to the app owner for an unapproved request.",
  },
  {
    title: "Working a ticket with more than one fault",
    category: "Common Troubleshooting Procedures",
    symptoms: "You fixed the obvious problem but the ticket didn't resolve.",
    procedure: steps([
      "Some tickets have two independent faults (for example a disabled adapter and wrong DNS, or BitLocker off and Defender stopped). Each has to be fixed.",
      "After each fix, re-test the user's original symptom rather than assuming you're done.",
      "Hints for these tickets list the steps in order, one per fault.",
      "Major incident tickets can also keep a separate problem of their own after the shared outage ends: the incident's related tickets list shows which are still open.",
    ]),
    expectedResults: "Every fault is fixed and the ticket resolves on its own.",
  },
  {
    title: "Device Manager problem codes and what fixes each",
    category: "Drivers and Device Manager",
    symptoms: "Device Manager shows a yellow warning on a device; Properties gives a code.",
    prerequisites: "Tools: Remote Desktop Connection (Device Manager), or the out-of-band console when the computer is offline.",
    procedure: [
      "Code 10 (This device cannot start): a damaged install or an outdated driver. Uninstall device, then Scan for hardware changes; for an outdated driver, Update driver.",
      "Code 22 (This device is disabled): Enable device. A disabled network adapter takes the computer offline.",
      "Code 28 (The drivers for this device are not installed): Update driver > Browse my computer, then pick the package from the driver store.",
      "Code 31 (Windows cannot load the drivers): Update driver > Browse my computer to the right package.",
      "Code 39 (driver corrupted or blocked): for USB storage, check USBSTOR Start in the registry; otherwise reinstall the driver.",
      "Code 43 (device reported problems): usually a bad driver release. Roll Back Driver, or Update driver to the fixed release. If it persists, run Hardware Diagnostics: the hardware may have failed.",
      "",
      "Some drivers only take effect after a restart (the Properties page says so). Restart the computer from Intune or the Start menu.",
    ].join("\n"),
    commands: "Connect-Computer <hostname>\nGet-PnpDevice\npnputil /enum-devices /problem\npnputil /scan-devices",
    expectedResults: "The device shows \"This device is working properly\".",
    alternatives: "Disabling and re-enabling a device doesn't repair a damaged driver install (Code 10).",
    escalationCriteria: ESCALATION["Drivers and Device Manager"],
  },
  {
    title: "Repairing hardware: diagnostics, work orders, parts and verification",
    category: "Hardware",
    symptoms: "A component has physically failed: battery, SSD, memory, fan, keyboard, touchpad, display, ports, adapters, webcam, audio, charger, power supply or dock.",
    prerequisites: "Tools: Remote Desktop Connection (Hardware Diagnostics), Service Desk (Repairs and Parts tabs).",
    procedure: steps([
      "Connect with Remote Desktop and open Hardware Diagnostics; click Run diagnostics. Note the failing component and its evidence. Don't replace a part the diagnostics don't blame: it uses the part and fixes nothing.",
      'On the ticket click "Create work order" and choose the failing component.',
      "Record the diagnosis on the work order.",
      "Parts: reserve a part marked compatible with this model. If it's out of stock, order it; the work order waits in Awaiting Parts until it arrives.",
      "Perform the on-site repair (it can't be done over Remote Desktop).",
      "Run post-repair diagnostics. The work order completes only when they pass.",
    ]),
    expectedResults: `The work order is Completed with diagnostics passed, and stock has dropped by one part.\n${RESOLVES}`,
    alternatives: "When the user can't wait for a part, give them a spare computer from IT Asset Management and repair theirs afterwards. Assets with repeated repairs show a retirement recommendation in their lifecycle.",
    escalationCriteria: ESCALATION.Hardware,
  },
  {
    title: "Using System Tools to clear common computer problems",
    category: "Common Troubleshooting Procedures",
    symptoms: "An app or Windows feature misbehaves on one computer and System Tools lists it under Problems detected.",
    prerequisites: "Tools: Remote Desktop Connection (System Tools, Event Viewer). Some operations need the computer online.",
    procedure: [
      "Connect with Remote Desktop and open System Tools. Problems detected lists what's wrong; Event Viewer has the evidence. Each problem has exactly one operation that clears it, and running the wrong one changes nothing:",
      "",
      ...Object.values(ISSUE_KINDS).map((k) => {
        const op = opFor(k.op)!;
        return `- ${k.symptom} (${k.source} ${k.eventId}): ${op.group} > "${op.label}"${op.needsNetwork ? " (needs the network)" : ""}`;
      }),
    ].join("\n"),
    commands: "Connect-Computer <hostname>\ncmdkey /delete:<target>\ndsregcmd /cleanupaccounts\nonedrive.exe /reset\ncleanmgr\nw32tm /resync\npowercfg /restoredefaultschemes\ncertutil -pulse\nStart-MpScan",
    expectedResults: "Problems detected no longer lists the problem.",
    escalationCriteria: "Escalate if the problem returns straight after the operation, or the operation fails with the computer online.",
  },
  {
    title: "Major incidents: workflow, statuses and closing an incident",
    category: "Common Troubleshooting Procedures",
    symptoms: "Several unrelated people report the same symptom at about the same time. Service Desk > Major Incidents lists an open incident with related tickets.",
    prerequisites: "Tools: Service Desk > Major Incidents, Network Administration, Windows PowerShell.",
    procedure: [
      "Statuses: Investigating → Identified → Mitigating → Monitoring → Resolved → Closed.",
      "- Recording the root cause moves Investigating to Identified. At any later stage it keeps the current status.",
      "- When the shared service checks pass again, the incident moves to Monitoring by itself.",
      "- Resolve needs two things: the shared service restored, and the root cause documented. The incident page lists both under \"Before it can be resolved\".",
      "- Related tickets don't block resolution: each resolves on its own when its own check passes. Some tickets also have a separate problem of their own.",
      "",
      steps([
        'Take ownership, then look at what the affected people have in common (site, department, service).',
        "Find the failing service with Network Administration > Infrastructure and the commands below. See \"Investigating a shared-service outage (major incident runbook)\".",
        'Record the root cause: choose the resource and component and give your evidence. You can do this, or edit it, at any stage, including Monitoring and after resolution. Every change is kept in the timeline and audit log.',
        "Publish updates to affected employees while you work.",
        "Fix the service (and whatever stopped it staying up).",
        'Once it shows Monitoring and both requirements are met, click "Resolve incident", then close it.',
      ]),
    ].join("\n"),
    commands: "Get-InfraService <server>\nGet-InfraEvent <server>\nTest-NetConnection <server> -Port <port>\nnslookup <name>",
    expectedResults: "The incident is Resolved with its root cause recorded; related tickets resolve as their checks pass.",
    alternatives: 'A resolved or closed incident with no root cause can still be completed: open it and record the root cause (or click "Edit root cause" to correct one). Its status and timestamps don\'t change.',
    escalationCriteria: "SEV1 incidents (organisation-wide) go to the on-call infrastructure lead at once.",
  },
  {
    title: "Investigating a shared-service outage (major incident runbook)",
    category: "Networking",
    symptoms: "Many users report the same failure at once, across computers.",
    prerequisites: "Tools: Network Administration (Infrastructure, Services and Maintenance), Windows PowerShell.",
    procedure: [
      "Match the symptom to the service, then check that service's servers in Network Administration > Infrastructure:",
      `- Internal names don't resolve, the internet works: DNS (${srv("DNS01")}, ${srv("DNS02")}). nslookup fails, ping by IP works.`,
      `- "Limited connectivity" or a 169.254.x.x address after a restart or desk move: DHCP (${srv("DHCP01")}).`,
      `- Shared drives gone, names resolve, port 445 fails: file server SMB (${srv("FS01")}/FS02).`,
      `- Domain sign-in or Kerberos errors everywhere: domain controllers (NTDS, Netlogon, Kdc on ${srv("DC01")}/DC02).`,
      "- Nobody can print to any printer: PRINTSRV01 Print Spooler.",
      `- Internal web apps fail with certificate or HTTPS errors: ${srv("APP01")} (IIS and its certificate).`,
      `- Updates, Intune certificates or hybrid mail failing: ${srv("APP02")} services.`,
      `- Remote staff can't connect to VPN: ${srv("VPN-GW01")} (IKEv2 service, gateway certificate).`,
      "- One site or floor offline while others are fine: that site's switch uplink or Wi-Fi access point.",
      "",
      "Fix:",
      steps([
        "Open the server and read its event log (or Get-InfraEvent <server>).",
        "If a service stops again shortly after you start it, something is stopping it staying up. Run the maintenance the log calls for, then start the service.",
        "Renew any expired certificate the log names.",
      ]),
      "",
      "Maintenance operations:",
      ...INFRA_FIXES.map((f) => `- ${f.label}: ${f.description}`),
    ].join("\n"),
    commands: `Get-InfraService <server>\nGet-InfraEvent <server>\nTest-NetConnection <server> -Port 53\nTest-NetConnection <server> -Port 445\nnslookup ${srv("FS01")}\nipconfig`,
    expectedResults: "The service shows Running with no pending problem, and the incident moves to Monitoring.",
    alternatives: 'Restarting a service with the underlying problem unfixed only lasts a moment. See also "Major incidents: workflow, statuses and closing an incident".',
    escalationCriteria: "Escalate to Network Services for switch hardware (an SFP reseat dispatches site staff).",
  },
  {
    title: "Network Administration: simulated outages and Restore all",
    category: "Networking",
    symptoms: "Network Administration shows resources Offline, and Remote Desktop, ping, DNS, sign-in or file shares fail for everyone behind them.",
    prerequisites: "Tools: Network Administration (administrators only).",
    procedure: steps([
      'The Network Inventory\'s "Simulate outage" button takes a resource offline on purpose (fault injection). It asks for confirmation because everything that depends on that resource fails too.',
      'To end one outage, click "Restore" on that resource.',
      'To end all of them, click "Restore all" in the red banner. Each resource goes back to what its own services say; a server whose service is really stopped stays down until that service is fixed in Services and Maintenance.',
    ]),
    expectedResults: "The resources show Online and Remote Desktop connects again.",
    escalationCriteria: "Every outage and restore is in the administrator audit log.",
  },
  {
    title: "Password requirements for simulator accounts",
    category: "Account Management",
    symptoms: "A new password is refused, or you need to know the rules before setting one.",
    procedure: [
      `Every new password the simulator sets must have: ${POLICY}. For example Test123! is accepted.`,
      "",
      "It applies to:",
      "- AD/Entra Reset Password (the dialog asks for the new password and confirms it)",
      "- Workplace portal account creation, resets and changes, including first sign-in",
      "- Technician and administrator accounts (Admin Control Panel > Operators, and Start > Password)",
      "",
      "Every form shows a live checklist, and its submit button stays disabled until the password complies. The server checks the same rules, so nothing can bypass them. The Default Domain Password Policy GPO shows the same minimum length (8, complexity on).",
      "",
      "Existing passwords keep working: the rules only apply when a password is set. Passwords are never written to logs or the audit trail.",
    ].join("\n"),
    expectedResults: "Every rule in the checklist is ticked and the password is accepted.",
  },
  {
    title: "Remote Desktop: connecting, the out-of-band console and remote apps",
    category: "Remote Support",
    symptoms: "You need to work on a user's computer.",
    prerequisites: "Tools: Remote Desktop Connection, Microsoft Intune Admin Center.",
    procedure: steps([
      "Open Remote Desktop Connection, type the computer name and connect; or open the device in Intune and click Remote Desktop.",
      "The remote desktop shows shortcuts for every Windows tool (Settings, File Explorer, Task Manager, Event Viewer, Device Manager, Services, Registry Editor, Network Connections, System Tools, Hardware Diagnostics and more) plus the computer's own installed software (for example Outlook, Word, Excel and Teams when Microsoft 365 Apps is installed). Drag shortcuts to rearrange them; the layout is kept per computer.",
      "Opening an installed app shows how it's doing on that computer right now (Running, Degraded or Failed) and why. Fix the cause with the Windows tools, then click Restart app.",
      "If the computer is offline, the connection is refused; use \"Open out-of-band console\" on the message to reach it anyway.",
      "If Remote Desktop is turned off on the computer, turn it on from the device in Intune or from the out-of-band console.",
      "Disconnect when finished; the computer's own state is unchanged by browsing.",
    ]),
    commands: "Connect-Computer <hostname>\nTest-NetConnection <hostname>",
    expectedResults: "You reach the computer's desktop and its tools.",
    alternatives: "Windows PowerShell's Connect-Computer runs commands on the computer without a desktop session.",
  },
  {
    title: "Getting around the technician desktop",
    category: "Common Troubleshooting Procedures",
    symptoms: "Orientation: where things are on the simulator's desktop.",
    procedure: [
      "- Start (the Windows button) lists every app; type to search. Its footer has Password (your own sign-in), End Session (finish and see your results) and Sign out.",
      "- The taskbar shows pinned apps and open windows as icons; hover for the name. A line under an icon means it's open; a wider line means it's the active window.",
      "- Click an icon to open, focus or minimize that app. Right-click to pin, unpin or close it.",
      "- Drag icons to reorder them. Alt+Shift+Left/Right moves the focused icon. The order is remembered in this browser.",
      "- With many windows open, scroll the taskbar with the wheel or trackpad, or use the arrows at its ends.",
      "- Service Desk is the ticket queue; Major Incidents, Repairs and Parts are its other tabs.",
      "- Hints on a ticket unlock in three levels and are recorded in your session results; try the KB first.",
    ].join("\n"),
  },
  // ── Shared drives, file servers and Network Monitoring ───────────────────────────────
  {
    title: "Shared drive access denied: check the group chain",
    category: "File Shares",
    symptoms: '"\\\\server\\share is not accessible. Access is denied." for one person (or one team) while the server and other shares work.',
    prerequisites: "Tools: File Server Manager (Effective access), Active Directory Users and Computers, Windows PowerShell.",
    procedure: steps([
      "File Server Manager > the share > Effective access: enter the username. It shows the share permission, the NTFS permission, the result, and the groups that grant (or deny) it.",
      "Permissions are granted to FS-<Share>-Read / FS-<Share>-Modify. Department groups (Dept-*) are nested inside them, so follow the chain: user → department group → FS group.",
      "If the user isn't in the department group, add them back. If the department group isn't inside the FS group any more, nest it again (ADUC > the FS group > Add group).",
      "A DENY entry (e.g. FS-Deny-Contractors) beats every allow: remove the user from the deny group instead of adding more groups.",
      "Never grant access that wasn't approved. New access goes through a portal access request.",
    ]),
    commands: "Get-ADGroupMember FS-<Share>-Modify\nAdd-ADGroupMember -Identity Dept-<Dept> -Members <username>\nAdd-ADGroupMember -Identity FS-<Share>-Modify -Members Dept-<Dept>\nGet-Acl \\\\<server>\\<share>",
    expectedResults: `Effective access shows the expected level, and the share opens on the user's computer.\n${RESOLVES}`,
    escalationCriteria: "Escalate to IT-SystemAdmins if the share's own permission entries are missing or the access group no longer exists.",
  },
  {
    title: "Share vs NTFS permissions: the most restrictive wins",
    category: "File Shares",
    symptoms: "Files open but won't save over the network, even though Get-Acl (NTFS) looks right — or the reverse.",
    prerequisites: "Tools: File Server Manager, Windows PowerShell.",
    procedure: steps([
      "Over the network, Windows checks two lists: the share permission (Read / Change / Full) and the NTFS permission (Read / Modify / Full Control). The effective access is the lower of the two.",
      "Get-SmbShareAccess -Name <share> shows the share permission; Get-Acl \\\\<server>\\<share> shows NTFS.",
      "Fix whichever layer is below what the group should have: share permission Change for the Modify group, NTFS Modify for the Modify group.",
      "Deny entries always win, at either layer.",
    ]),
    commands: "Get-SmbShareAccess -Name <share>\nGet-Acl \\\\<server>\\<share>",
    expectedResults: `Effective access for an affected user is Modify again.\n${RESOLVES}`,
  },
  {
    title: "Subfolder access denied: inheritance and explicit entries",
    category: "File Shares",
    symptoms: "The share opens, but one folder inside it says Access is denied.",
    prerequisites: "Tools: File Server Manager > Folders, Windows PowerShell.",
    procedure: steps([
      "Get-Acl on the folder: if \"Inheritance : Disabled\", the folder no longer gets its parent's entries.",
      "Either re-enable inheritance (the folder then has the parent's entries plus its own), or add the right group with the right level explicitly.",
      "Leave restricted folders (e.g. Payroll) restricted: check with the share owner before opening them up.",
    ]),
    commands: "Get-Acl \\\\<server>\\<share>\\<folder>",
    expectedResults: `The user has the expected level on the folder.\n${RESOLVES}`,
  },
  {
    title: "Mapped drives: persistent, per-user and Group Policy",
    category: "File Shares",
    symptoms: "A drive letter is missing, points somewhere old, shows a red X, uses the wrong letter, or disappears after restarting — while typing the \\\\server\\share path still works.",
    prerequisites: "Tools: Remote Desktop (File Explorer on the user's computer), Windows PowerShell connected to that computer, Group Policy.",
    procedure: steps([
      "Separate the path from the letter: Test-Path \\\\<server>\\<share>. True means access and the server are fine.",
      "net use (or Get-SmbMapping) on the user's computer lists every drive with its status. gpresult /r shows which drives Group Policy gives the user and when policy last applied.",
      "Group Policy drives come from Drive Maps items in a GPO, optionally targeted to a group. Fix the item (letter, path, targeting), then gpupdate /force on the computer (or sign out and in).",
      "Personal drives: net use <L>: /delete, then net use <L>: \\\\<server>\\<share> /persistent:yes. Without /persistent:yes the drive is gone after the next sign-in.",
      "A drive mapped with /user:<someone else> keeps using that account; if it is disabled, the drive fails while the path works. Remap without /user.",
      "A disconnected drive (red X) reconnects when opened once the path works again.",
    ]),
    commands: "Connect-Computer <hostname>\nnet use\nnet use <L>: \\\\<server>\\<share> /persistent:yes\nnet use <L>: /delete\nGet-SmbMapping\nNew-SmbMapping -LocalPath <L>: -RemotePath \\\\<server>\\<share> -Persistent $true\ngpresult /r\ngpupdate /force",
    expectedResults: `net use shows the drive as OK and it is still there after a restart.\n${RESOLVES}`,
  },
  {
    title: "Shares renamed or moved: fix the paths that point at them",
    category: "File Shares",
    symptoms: '"The network name cannot be found" for one drive while the same server\'s other shares work.',
    prerequisites: "Tools: File Server Manager, Group Policy, Windows PowerShell.",
    procedure: steps([
      "Get-SmbShare -CimSession <server> lists the shares that exist now. Compare with the drive's path.",
      "Renaming or moving a share never updates drive maps: policy items and personal mappings keep the old path.",
      "Update the Group Policy item (and run gpupdate /force), remap personal drives, or — if the rename was a mistake — rename the share back.",
    ]),
    commands: "Get-SmbShare -CimSession <server>\nnet use\ngpupdate /force",
    expectedResults: `The drive opens the share at its current path.\n${RESOLVES}`,
  },
  {
    title: "File server unreachable: work out from the server",
    category: "File Shares",
    symptoms: '"The network path was not found" on every drive, for one person, one floor, or everyone.',
    prerequisites: "Tools: Network Monitoring (dashboard and topology), Network Administration > Infrastructure, File Server Manager, Windows PowerShell.",
    procedure: steps([
      "Network Monitoring shows what is Down and the topology map shows where: a red switch turns everything below it red; a red server alone means the server.",
      "Server Ping Down → it's off or cut off. Power it on (File Server Manager) or fix the device between it and the core.",
      "Ping Up but SMB Service Down → start the Server (LanmanServer) service. If it keeps stopping, read Get-InfraEvent and run the maintenance action first.",
      "Only one site or floor → the access switch uplink. Run the switch's maintenance action, then start its uplink port.",
      "Only one computer → its adapters or DNS settings.",
      "Several users on one server → check Service Desk > Major Incidents; monitoring correlates the reports.",
    ]),
    commands: "ping <server>\nTest-NetConnection <server> -Port 445\nGet-InfraService <server>\nGet-InfraEvent <server>\nGet-SmbShare -CimSession <server>",
    expectedResults: `Monitoring shows the server and its SMB sensor Up; the share opens from the user's computer.\n${RESOLVES}`,
    escalationCriteria: "Declare a major incident when more than one department is affected.",
  },
  {
    title: "Name works, IP works: troubleshooting DNS for file servers",
    category: "File Shares",
    symptoms: '\\\\<server>\\<share> fails with "The network name cannot be found" but \\\\<server IP>\\<share> opens.',
    prerequisites: "Tools: Windows PowerShell, File Server Manager > DNS, Network Monitoring.",
    procedure: steps([
      "nslookup <server> on the affected computer. Compare the answer with the server's real address (File Server Manager).",
      "If the computer uses the wrong DNS servers, fix the computer (see \"Correcting incorrect DNS server settings on a workstation\").",
      "If the corporate DNS returns the wrong address, correct the A record.",
      "If DNS doesn't answer at all, it's the DNS servers: check monitoring and Major Incidents.",
    ]),
    commands: "nslookup <server>\nGet-DnsServerResourceRecord -Name <server>\nSet-DnsServerResourceRecordA -Name <server> -IPv4Address <ip>",
    expectedResults: `nslookup returns the server's real address and the drive opens by name.\n${RESOLVES}`,
  },
  {
    title: "Disk full on the file server",
    category: "File Shares",
    symptoms: '"There is not enough space on the disk" when saving to a network drive, although the user\'s computer has space.',
    prerequisites: "Tools: Network Monitoring (Disk Free sensor), File Server Manager.",
    procedure: steps([
      "Network Monitoring: the file server's Disk Free sensor is Down (or Warning) and shows the free space.",
      "File Server Manager > the server shows what uses D:: share data and everything else (shadow copies, logs).",
      "Clean up D: (removes old shadow copies and logs) or extend the volume. A share with its own quota can be full while the volume isn't: raise or remove the quota.",
    ]),
    expectedResults: `Disk Free is Up and saving works.\n${RESOLVES}`,
  },
  {
    title: "Shared drive access requests: approval and fulfilment",
    category: "File Shares",
    symptoms: "An employee needs Read or Modify access to a shared drive.",
    prerequisites: "Tools: Employee Portal (Request Shared Drive Access, Approvals), Service Desk (Access Request panel), Active Directory Users and Computers.",
    procedure: steps([
      "The employee submits Request Shared Drive Access in the portal: share, Read or Modify (Full Control can't be requested), justification. It creates a REQ ticket in Pending Approval.",
      "The share owner approves or denies it in their portal (Approvals). With no owner, it goes to administrative review. Nobody approves their own request.",
      "Changing the ticket's status doesn't approve it. An administrator can decide instead, with a reason; that is recorded as an override.",
      "Once approved: Grant approved access in the Access Request panel (or add the user to the approved FS group in ADUC). Automated Support does this when enabled.",
      "Verification checks effective access and that the share opens from the requester's computer. If it fails, the ticket stays open.",
      "Temporary access is removed automatically when it expires.",
    ]),
    expectedResults: `The requester has exactly the approved level; the ticket resolves with who approved, which group changed and how it was verified.\n${RESOLVES}`,
  },
  {
    title: "Network Monitoring: sensors, alerts and the topology map",
    category: "Networking",
    symptoms: "How to read the Network Monitoring app and act on its alerts.",
    prerequisites: "Tools: Network Monitoring.",
    procedure: steps([
      "Status colours: green Up, red Down, yellow Warning, grey Paused or Unknown. Each reading comes from the live state of the device.",
      "The tree is Organization > Site > Network Infrastructure / Servers / Printers / Workstations > device > sensor. Open a sensor for its current value, last success and failure, thresholds, history graph, alerts and related tickets.",
      "The topology map shows dependencies: when a switch fails, only what's behind it goes red.",
      "Acknowledge an alert to show you own it. Acknowledging doesn't fix anything: the alert recovers only when the next check passes.",
      "Create incident raises a ticket for an alert. When several people report problems behind the same failed device, monitoring opens (or links them to) a major incident.",
      "Administrators can add and remove monitored devices and sensors, pause monitoring for maintenance, and change warning/critical thresholds. Removing monitoring never deletes the device.",
    ]),
    expectedResults: "Down sensors point at the failed component; fixing it turns them green within a few seconds.",
  },
]);

/** Every maintained article, hand-written first (their titles win). */

export function maintainedArticles(): KbArticleSpec[] {
  const hand = handwrittenArticles();
  const titles = new Set(hand.map((a) => a.title));
  return [...hand, ...scenarioArticles().filter((a) => !titles.has(a.title))];
}
