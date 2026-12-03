import { departmentGroupName } from "@/server/services/onboardingService";
import { prisma } from "@/lib/prisma";
import { shareConditionHints } from "@/server/services/shareHints";
import { articleTitleForScenario } from "@/server/knowledge/kbCatalog";
import { missingRequiredUpdates } from "@/server/services/windowsUpdateService";
import { evaluateDeviceCompliance } from "@/server/services/deviceService";
import { validateResolution, splitCheck } from "@/server/services/resolutionValidator";
import { effectiveShareAccess, approvedGroupFor, ACCESS_LABEL, type AccessLevel } from "@/server/services/fileShareService";
import { getScenario } from "@/server/scenarios/definitions";
import { DENY_GROUP, DISPATCH_APP, lobAppName } from "@/server/scenarios/referenceData";
import type { AppId } from "@/store/windowStore";
import { allShortNames, org, srv } from "@/lib/org";

/**
 * Ticket hints for Service Desk's "Hints" panel. Built from the ticket's own scenario
 * metadata — its `resolutionCheck` (the same DSL validateResolution() enforces), the
 * real employee/device/printer/asset rows it references, and their *current* state —
 * so the advice names the actual user, hostname, service, rule, or printer involved,
 * not generic troubleshooting text.
 *
 * Every instruction references a console, button, tab, or terminal command that
 * actually exists in this simulator. If you add a scenario or change a UI label, update
 * the matching builder here (tests/simulator-improvements.test.ts covers each kind).
 *
 * Three levels, revealed progressively in the UI:
 *   1. direction  — where to look, without giving the answer away
 *   2. rootCause/affected/tool/diagnosis — the specific tool and how to confirm it
 *   3. fix/powershell/verify/kbArticle — the full step-by-step solution
 */
export interface TicketHints {
  ticketNumber: string;
  scenario: string;
  automatedCheck: boolean;
  checkSatisfied: boolean;
  direction: string;
  rootCause: string;
  affected: { label: string; value: string }[];
  tool: { appId: AppId; name: string };
  diagnosis: string[];
  fix: string[];
  powershell: string[];
  verify: string[];
  kbArticle: { id: string; articleId: string; title: string } | null;
  note?: string;
}

type Body = Omit<TicketHints, "ticketNumber" | "automatedCheck" | "checkSatisfied" | "kbArticle"> & { kbTitle?: string };

const CORPORATE_DNS = "10.10.1.10,10.10.1.11";
const RESOLVE_STEP = "No need to click Resolve: within seconds of the fix the ticket moves to Resolved on its own (with a work note listing what passed), then closes automatically 60 seconds later if the fix holds.";

const TOOLS = {
  aduc: { appId: "active-directory", name: "Active Directory Users and Computers" },
  rdp: { appId: "remote-desktop", name: "Remote Desktop Connection" },
  intune: { appId: "intune", name: "Microsoft Intune Admin Center" },
  entra: { appId: "entra-id", name: "Microsoft Entra Admin Center" },
  assets: { appId: "asset-management", name: "IT Asset Management" },
  printers: { appId: "printer-management", name: "Printer Management" },
  powershell: { appId: "powershell", name: "Windows PowerShell" },
  directory: { appId: "employee-directory", name: "Employee Directory" },
  kb: { appId: "knowledge-base", name: "IT Knowledge Base" },
  network: { appId: "network-admin", name: "Network Administration" },
} satisfies Record<string, TicketHints["tool"]>;

export async function getTicketHints(ticketId: string): Promise<TicketHints> {
  const ticket = await prisma.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    include: {
      requestingEmployee: { include: { organizationalUnit: true } },
      affectedDevice: true,
      affectedAsset: true,
    },
  });

  const requester = ticket.requestingEmployee;
  const who = { label: "Requester", value: `${requester.displayName} (${requester.username})` };
  let body: Body;
  const owned = getScenario(ticket.scenarioId);
  if (owned?.guide && ticket.scenarioDataJson) {
    const guide = await owned.guide(JSON.parse(ticket.scenarioDataJson) as Record<string, string>);
    body = { ...guide, scenario: owned.title, tool: guide.tool as Body["tool"], verify: [...guide.verify, RESOLVE_STEP] };
  } else if (ticket.resolutionCheck) {
    const parts: Body[] = [];
    const conditions = splitCheck(ticket.resolutionCheck);
    // A compromised account is one incident with one playbook, not two unrelated fixes.
    const revoke = conditions.find((c) => c.kind === "sessions_revoked");
    // Likewise a disabled service: changing the startup type and starting it are one fix.
    const disabled = conditions.find((c) => c.kind === "service_not_disabled");
    if (revoke) parts.push(await compromisedAccountHints(revoke.args[0]));
    else if (disabled) parts.push(await disabledServiceHints(disabled.args[0], disabled.args[1], who));
    else for (const { kind, args } of conditions) parts.push(await hintsForCondition(kind, args, ticket, who));
    body = mergeBodies(parts);
    const scenario = getScenario(ticket.scenarioId);
    if (scenario) {
      body.scenario = scenario.title;
      if (parts.length > 1) body.rootCause = `${scenario.rootCause} ${body.rootCause}`;
    }
  } else {
    body = judgmentCallHints(ticket.category, ticket.subcategory, requester, ticket.affectedDevice?.hostname ?? null);
  }

  const check = await validateResolution(ticket.resolutionCheck);
  const { kbTitle, ...rest } = body;
  if (!check.automated) rest.verify = rest.verify.map((v) => (v === RESOLVE_STEP ? MANUAL_RESOLVE_STEP : v));
  // The scenario's own article when the hint names none (see src/server/knowledge/kbCatalog.ts).
  const title = kbTitle ?? articleTitleForScenario(ticket.scenarioId);
  const kbArticle = title ? await prisma.knowledgeArticle.findFirst({ where: { title }, select: { id: true, articleId: true, title: true } }) : null;

  return {
    ticketNumber: ticket.number,
    automatedCheck: !!ticket.resolutionCheck,
    checkSatisfied: !!ticket.resolutionCheck && check.ok,
    kbArticle,
    ...rest,
  };
}


const MANUAL_RESOLVE_STEP = "This ticket was created manually and has no automated check — set it to Resolved yourself once the work is done.";

type TicketForHints = { subcategory: string | null; affectedAsset: { assetTag: string; status: string } | null };

async function hintsForCondition(kind: string, args: string[], ticket: TicketForHints, who: { label: string; value: string }): Promise<Body> {
  switch (kind) {
    case "account_unlocked":
      return accountHints(args[0], ticket.subcategory);
    case "password_reset":
      return passwordResetHints(args[0]);
    case "entra_signin_allowed":
      return entraSigninHints(args[0]);
    case "device_online":
      return deviceOnlineHints(args[0], who);
    case "dns_correct":
      return dnsHints(args[0], who);
    case "service_running":
      return serviceHints(args[0], args[1], who);
    case "device_compliant":
      return complianceHints(args[0], who);
    case "asset_assigned":
      return assetHints(args[0], ticket.affectedAsset);
    case "printer_online":
      return printerHints(args[0], who);
    case "domain_joined":
      return domainHints(args[0], who);
    case "local_user_enabled":
      return localUserHints(args[0], args[1], who);
    case "firewall_rule_disabled":
      return firewallHints(args[0], args.slice(1).join(":"), who);
    case "software_installed":
      return softwareHints(args[0], args[1]);
    case "share_access":
      return shareHints(args[0], args[1], args[2] as AccessLevel);
    case "bitlocker_key_rotated":
      return bitlockerRotationHints(args[0], args[1], who);
    case "updates_installed":
      return windowsUpdateHints(args[0], who);
    case "account_not_expired":
      return accountExpiredHints(args[0]);
    case "sessions_revoked":
      return compromisedAccountHints(args[0]);
    case "entra_device_enabled":
      return entraDeviceHints(args[0], who);
    case "system_files_healthy":
      return systemFilesHints(args[0], who);
    case "driver_ok":
      return driverHints(args[0], who);
    case "usb_storage_enabled":
      return usbStorageHints(args[0], who);
    case "service_not_disabled":
      return disabledServiceHints(args[0], args[1], who);
    case "onboarded":
      return onboardingHints(args[0], args[1], args[2], args[3]);
    default: {
      const shared = await shareConditionHints(kind, args, RESOLVE_STEP);
      if (shared) return shared as Body;
      throw new Error(`No hint builder for resolution check "${kind}".`);
    }
  }
}

/** Multi-step tickets: one body per condition, merged in order with duplicates removed. */
function mergeBodies(parts: Body[]): Body {
  if (parts.length === 1) return parts[0];
  const uniq = <T,>(items: T[], key: (t: T) => string = (t) => String(t)) => items.filter((x, i) => items.findIndex((y) => key(y) === key(x)) === i);
  const [first] = parts;
  return {
    scenario: first.scenario,
    direction: `${first.direction} There is more than one thing wrong — fixing one problem won't close this ticket on its own.`,
    rootCause: parts.map((p) => p.rootCause).join(" "),
    affected: uniq(parts.flatMap((p) => p.affected), (a) => `${a.label}:${a.value}`),
    tool: first.tool,
    diagnosis: uniq(parts.flatMap((p) => p.diagnosis)),
    fix: parts.flatMap((p, i) => p.fix.map((f, j) => (j === 0 ? `Step ${i + 1} — ${f}` : f))),
    powershell: uniq(parts.flatMap((p) => p.powershell)),
    verify: [...uniq(parts.flatMap((p) => p.verify.filter((v) => v !== RESOLVE_STEP))), RESOLVE_STEP],
    note: parts.map((p) => p.note).filter(Boolean).join(" ") || undefined,
    kbTitle: first.kbTitle,
  };
}

async function passwordResetHints(employeeId: string): Promise<Body> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { organizationalUnit: true } });
  return {
    scenario: "Password reset",
    direction: "The account itself is fine — the employee simply doesn't know their password. This is a credential reset on their AD account.",
    rootCause: `${e.displayName} forgot their AD password; it was last set ${e.adPasswordLastSet.toLocaleString()}.`,
    affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, { label: "OU", value: ouPath(e) }],
    tool: TOOLS.aduc,
    diagnosis: [
      `Open ${TOOLS.aduc.name} and search for "${e.username}" on the Organizational Units tab (or use ${TOOLS.directory.name}).`,
      `Open ${e.displayName}'s "Active Directory" tab and note "Password last set".`,
    ],
    fix: [`Click "Reset Password" at the top of ${e.displayName}'s page and set a temporary password that meets the policy (8+ characters with upper, lower, number and special character). The employee changes it at next logon.`],
    powershell: [`Get-ADUser -Identity ${e.username}`],
    verify: [`"Password last set" now shows today's date and time.`, RESOLVE_STEP],
    note: "Password resets are done from the account page; this simulator has no Set-ADAccountPassword cmdlet.",
  };
}

async function entraSigninHints(employeeId: string): Promise<Body> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
  return {
    scenario: "Entra sign-in blocked",
    direction: "On-premises AD is fine — the block is in the cloud identity. Look at the user's sign-in state in Entra ID and their recent sign-in logs.",
    rootCause: `${e.displayName}'s Entra sign-in is ${e.entraSignInBlocked ? "blocked" : "allowed"} (Conditional Access). Security confirmed the flagged sign-in was legitimate.`,
    affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, { label: "Sign-in status", value: e.entraSignInBlocked ? "Blocked" : "Allowed" }],
    tool: TOOLS.entra,
    diagnosis: [
      `Open ${TOOLS.entra.name} > Sign-in logs and filter for ${e.displayName} — the latest failure reads "Sign-in blocked by Conditional Access".`,
      `Open ${TOOLS.entra.name} > Users, select ${e.displayName}, and open the "Entra ID" tab — "Conditional Access" shows Blocked.`,
    ],
    fix: [`On ${e.displayName}'s "Entra ID" tab, click "Unblock Sign-in".`],
    powershell: [`Get-MgUser ${e.username}`],
    verify: [`The "Entra ID" tab shows sign-in allowed / not blocked.`, RESOLVE_STEP],
  };
}

async function softwareHints(deviceId: string, appId: string): Promise<Body> {
  const d = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { assignedEmployee: { include: { licenseAssignments: { include: { license: true } } } } } });
  const app = await prisma.softwareCatalogApp.findUniqueOrThrow({ where: { id: appId } });
  const install = await prisma.softwareInstallation.findFirst({ where: { deviceId, appName: app.name } });
  const user = d.assignedEmployee;
  const hasLicense = !app.requiredLicenseSku || !!user?.licenseAssignments.some((l) => l.license.skuName === app.requiredLicenseSku);
  const inGroup = !app.requiredGroupName || (!!user && !!(await prisma.groupMembership.findFirst({ where: { employeeId: user.id, group: { name: app.requiredGroupName } } })));
  const fix: string[] = [];
  if (app.requiredLicenseSku && !hasLicense) {
    fix.push(`Open ${TOOLS.directory.name}, select ${user?.displayName}, open the "Entra ID" tab, and under "Assigned licenses" assign "${app.requiredLicenseSku}".`);
  }
  if (app.requiredGroupName && !inGroup) {
    fix.push(`Open ${TOOLS.aduc.name} > Security Groups, select "${app.requiredGroupName}", and add ${user?.displayName} as a member (or run the Add-ADGroupMember command below).`);
  }
  fix.push(`Open ${TOOLS.intune.name} > Devices, open ${d.hostname}, click "Deploy app", choose "${app.name}", and click Deploy.`);
  fix.push(`If Intune reports Failed with a transient error, click Deploy again — only the exact app on ${d.hostname} counts.`);
  const requirement = app.requiredLicenseSku ? `${app.requiredLicenseSku} license (${hasLicense ? "assigned" : "missing"})` : app.requiredGroupName ? `${app.requiredGroupName} membership (${inGroup ? "present" : "missing"})` : "none";
  return {
    scenario: "Software installation",
    direction: app.requiredLicenseSku || app.requiredGroupName
      ? "Deploying straight away will fail — this app has a prerequisite on the user's account. Check the catalog entry's requirement first, then deploy through device management."
      : install?.status === "FAILED"
        ? "The app was already pushed once and failed. Look at the deployment status on the device in the device management console."
        : "This is a software deployment request. The device management console can push catalog apps to a specific computer.",
    rootCause: `${app.name} ${app.version} is ${install ? `${install.status}${install.errorMessage ? ` (${install.errorMessage})` : ""}` : "not installed"} on ${d.hostname}. Prerequisite: ${requirement}.`,
    affected: [
      { label: "Application", value: `${app.name} ${app.version}` },
      { label: "Target device", value: d.hostname },
      { label: "Primary user", value: user ? `${user.displayName} (${user.username})` : "None" },
      { label: "Prerequisite", value: requirement },
    ],
    tool: TOOLS.intune,
    diagnosis: [
      `Open ${TOOLS.intune.name} > Devices, search "${d.hostname}", and check its installed apps list for ${app.name}.`,
      ...(app.requiredLicenseSku ? [`In ${TOOLS.directory.name}, open ${user?.displayName}'s "Entra ID" tab and check "Assigned licenses" for ${app.requiredLicenseSku}.`] : []),
      ...(app.requiredGroupName ? [`Run Get-ADGroupMember -Identity "${app.requiredGroupName}" to see whether ${user?.username} is a member.`] : []),
    ],
    fix,
    powershell: app.requiredGroupName && !inGroup && user ? [`Get-ADGroupMember -Identity "${app.requiredGroupName}"`, `Add-ADGroupMember -Identity "${app.requiredGroupName}" -Members ${user.username}`] : [],
    verify: [`Intune shows ${app.name} as SUCCEEDED in ${d.hostname}'s installed apps.`, RESOLVE_STEP],
    note: "Deploying the wrong app, or the right app to a different computer, does not satisfy this ticket.",
  };
}

async function shareHints(employeeId: string, shareId: string, level: AccessLevel): Promise<Body> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
  const share = await prisma.fileShare.findUniqueOrThrow({ where: { id: shareId } });
  const access = await effectiveShareAccess(employeeId, shareId);
  const group = await approvedGroupFor(shareId, level);
  const denied = access.deniedBy.length > 0;
  const fix = denied
    ? [
        `Open ${TOOLS.aduc.name} > Security Groups, select "${DENY_GROUP}", and click Remove next to ${e.displayName}. A deny entry always beats an allow, so adding more groups won't help.`,
        `${e.displayName}'s department group already grants ${ACCESS_LABEL[level]} through nesting — once the deny is gone, nothing else is needed.`,
      ]
    : [
        `Open ${TOOLS.aduc.name} > Security Groups, select "${group?.name ?? `FS-${share.name}-${level === "READ" ? "Read" : "Modify"}`}", and add ${e.displayName} as a member.`,
        `Don't use a broader group (Modify for a Read request, or IT-SystemAdmins) — more access than requested fails the check.`,
      ];
  return {
    scenario: denied ? "Explicit deny on a file share" : "File share access request",
    direction: denied
      ? "The user's group memberships look like they should grant access, yet access is denied. Something is overriding the allow — compare the share's NTFS entries with every group the user is in."
      : "Share access here is granted through security groups, never per user. Find which group grants the requested level on that share.",
    rootCause: denied
      ? `${e.displayName} is a member of ${access.deniedBy.map((d) => d.group).join(", ")}, which has an NTFS DENY on ${share.uncPath}.`
      : `${e.displayName}'s effective access to ${share.uncPath} is ${ACCESS_LABEL[access.level]}; the request is for ${ACCESS_LABEL[level]}.`,
    affected: [
      { label: "User", value: `${e.displayName} (${e.username})` },
      { label: "Share", value: share.uncPath },
      { label: "Requested", value: ACCESS_LABEL[level] },
      { label: "Current effective access", value: ACCESS_LABEL[access.level] },
      { label: denied ? "Blocking group" : "Approved group", value: denied ? DENY_GROUP : group?.name ?? "—" },
    ],
    tool: TOOLS.network,
    diagnosis: [
      `Open ${TOOLS.network.name} > File Shares and select "${share.name}" to see its share and NTFS permissions.`,
      `Use "Check effective access" with ${e.displayName} — it shows the effective level and which groups grant or deny it.`,
    ],
    fix,
    powershell: denied
      ? [`Get-ADGroupMember -Identity "${DENY_GROUP}"`, `Remove-ADGroupMember -Identity "${DENY_GROUP}" -Members ${e.username}`]
      : group
        ? [`Get-ADGroupMember -Identity "${group.name}"`, `Add-ADGroupMember -Identity "${group.name}" -Members ${e.username}`]
        : [],
    verify: [`"Check effective access" for ${e.displayName} on ${share.name} shows exactly ${ACCESS_LABEL[level]}.`, RESOLVE_STEP],
    kbTitle: "Restoring access to a shared network drive",
  };
}

async function bitlockerRotationHints(deviceId: string, suffix: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  return {
    scenario: "Rotate a disclosed BitLocker recovery key",
    direction: "The device works again — the remaining task is security hygiene. A recovery key that has been read out loud must not stay valid.",
    rootCause: `${d.hostname}'s current BitLocker recovery key ${d.bitlockerRecoveryKey?.endsWith(suffix) ? `still ends …${suffix} (the disclosed key)` : "has already been rotated"}.`,
    affected: deviceAffected(d, who),
    tool: TOOLS.intune,
    diagnosis: [`Open ${TOOLS.intune.name} > Devices, open ${d.hostname}, and reveal the BitLocker recovery key — it ends …${suffix}.`],
    fix: [`Click "Rotate BitLocker Key" on ${d.hostname}'s device page.`],
    powershell: [`Connect-Computer ${d.hostname}`, `Get-BitLockerVolume`],
    verify: [`The recovery key shown in Intune no longer ends …${suffix}.`, RESOLVE_STEP],
  };
}

function ouPath(e: { organizationalUnit: { path: string } | null }) {
  return e.organizationalUnit?.path ?? "(no OU)";
}

async function accountHints(employeeId: string, subcategory: string | null): Promise<Body> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { organizationalUnit: true } });
  const disabledCase = subcategory === "Disabled Account" || (!e.adEnabled && !e.adLockedOut);
  const findUser = [
    `Open ${TOOLS.aduc.name}.`,
    `Type "${e.username}" (or "${e.displayName}") into the search bar at the top of the Organizational Units tab — or browse the tree to ${ouPath(e)}.`,
    `Click ${e.displayName} in the results and open the "Active Directory" tab.`,
  ];
  if (disabledCase) {
    return {
      scenario: "Disabled Active Directory account",
      direction: "The user can't sign in anywhere, but nothing is wrong with their PC. Look at the state of their identity in on-premises Active Directory.",
      rootCause: `${e.displayName}'s AD account was disabled (e.g. during leave) and never re-enabled. AD is the source of authority, so Entra ID mirrors the disabled state.`,
      affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, { label: "OU", value: ouPath(e) }],
      tool: TOOLS.aduc,
      diagnosis: [...findUser, `Check "Account status" — it shows Disabled (Lockout status is not the problem here).`],
      fix: [
        `Click "Enable Account" at the top of ${e.displayName}'s page. The change syncs to Entra ID automatically (AD → Entra sync rule).`,
        `Optionally confirm on the "Entra ID" tab that sign-in status now reads enabled.`,
      ],
      powershell: [`Get-ADUser -Identity ${e.username}`, `Enable-ADAccount -Identity ${e.username}`, `# or: Set-ADUser -Identity ${e.username} -Enabled $true`],
      verify: [
        `"Account status" shows Enabled, or Get-ADUser -Identity ${e.username} shows Enabled : true.`,
        `net user ${e.username} (Command Prompt) shows "Account active  Yes".`,
        RESOLVE_STEP,
      ],
    };
  }
  return {
    scenario: "Active Directory account lockout",
    direction: "This is an identity problem, not a device problem. Repeated failed sign-ins have changed the state of the user's on-premises AD account — start there before touching their PC.",
    rootCause: `${e.displayName}'s AD account is locked out after ${e.adBadPasswordCount || "several"} failed sign-in attempts. Lockout is evaluated on-prem and does not sync to Entra ID.`,
    affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, { label: "OU", value: ouPath(e) }],
    tool: TOOLS.aduc,
    diagnosis: [...findUser, `Confirm "Lockout status" shows Locked out, note the "Bad password count", and confirm "Account status" is still Enabled (so it's a lockout, not a disabled account).`],
    fix: [
      `Click "Unlock Account" at the top of ${e.displayName}'s page (the button only appears while the account is locked).`,
      `If the user has forgotten their password, also click "Reset Password" — otherwise they'll just lock themselves out again.`,
    ],
    powershell: [`Get-ADUser -Identity ${e.username} -Properties LockedOut`, `Unlock-ADAccount -Identity ${e.username}`],
    verify: [
      `Get-ADUser -Identity ${e.username} -Properties LockedOut shows LockedOut : false, and the "Unlock Account" button is gone from the user's page.`,
      `Ask the user to sign in again; net user ${e.username} should show "Account locked  No".`,
      RESOLVE_STEP,
    ],
    kbTitle: "Unlocking an Active Directory account locked out due to failed logons",
  };
}

async function loadDevice(deviceId: string) {
  return prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { assignedEmployee: true } });
}

function deviceAffected(d: { hostname: string; ipAddress: string | null; assignedEmployee: { displayName: string } | null }, who: { label: string; value: string }) {
  return [
    { label: "Device", value: `${d.hostname}${d.ipAddress ? ` (${d.ipAddress})` : ""}` },
    { label: "Assigned to", value: d.assignedEmployee?.displayName ?? "Unassigned" },
    who,
  ];
}

function connectSteps(hostname: string) {
  return [`Open ${TOOLS.rdp.name}, type "${hostname}" in the Computer name box, and click it to connect (or open the device in Intune and click "Remote Desktop"). The tools below are in the remote computer's Start menu.`];
}

async function deviceOnlineHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  return {
    scenario: "Device offline — network adapters disabled",
    direction: "The device can't reach anything, including the internet, and a restart didn't help. Look at the device's own network hardware configuration rather than the network infrastructure.",
    rootCause: `Both network adapters on ${d.hostname} are disabled (Ethernet ${d.ethernetEnabled ? "enabled" : "disabled"}, Wi-Fi ${d.wifiEnabled ? "enabled" : "disabled"}), so the device reports OFFLINE.`,
    affected: deviceAffected(d, who),
    tool: TOOLS.rdp,
    diagnosis: [
      ...connectSteps(d.hostname),
      `Remote Desktop refuses the connection because the computer is offline. Choose "Open out-of-band console" on the failure message.`,
      `In the console, open Network Connections from the Start menu: "Overall status" shows ${d.onlineStatus}.`,
      `Open Device Manager: under Network adapters, Ethernet and Wi-Fi show as Disabled.`,
    ],
    fix: [`In Device Manager (or Settings > Network & internet), turn the Ethernet adapter back on (and Wi-Fi if the user needs wireless).`],
    powershell: [`Connect-Computer ${d.hostname}`, `Get-NetAdapter`, `Enable-NetAdapter -Name Ethernet`, `Enable-NetAdapter -Name "Wi-Fi"`],
    verify: [
      `"Overall status" in Network Connections reads ONLINE.`,
      `Test-NetConnection ${d.hostname} (or ping ${d.hostname}) succeeds.`,
      RESOLVE_STEP,
    ],
    kbTitle: "Resolving \"Network cable unplugged\" when the cable is connected",
  };
}

async function dnsHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  return {
    scenario: "Incorrect DNS configuration",
    direction: "Internet works but internal names (file shares, intranet) don't resolve. That pattern points at name resolution on the device, not connectivity.",
    rootCause: `${d.hostname} is configured to use public DNS servers (${d.dnsServers}) instead of the corporate DNS servers (${CORPORATE_DNS}), so internal hostnames such as ${srv("FS01")} can't be resolved.`,
    affected: deviceAffected(d, who),
    tool: TOOLS.rdp,
    diagnosis: [
      ...connectSteps(d.hostname),
      `In Network Connections, compare "DNS servers" (${d.dnsServers}) with the corporate standard shown below the field (${CORPORATE_DNS}).`,
      `Optional: in PowerShell, Connect-Computer ${d.hostname} then nslookup ${srv("FS01")} — it fails with "Non-existent domain".`,
    ],
    fix: [`In Network Connections, replace the DNS servers value with ${CORPORATE_DNS} and click Apply.`],
    powershell: [`Connect-Computer ${d.hostname}`, `Get-NetIPConfiguration`, `nslookup ${srv("FS01")}`],
    verify: [`Get-NetIPConfiguration shows DNSServer ${CORPORATE_DNS}.`, `nslookup ${srv("FS01")} now returns 10.10.2.20.`, RESOLVE_STEP],
    note: "This simulator changes DNS servers through Network Connections; there's no Set-DnsClientServerAddress cmdlet.",
    kbTitle: "Correcting incorrect DNS server settings on a workstation",
  };
}

async function serviceHints(deviceId: string, serviceName: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName } } });
  const display = svc?.displayName ?? serviceName;
  const isSpooler = serviceName === "Spooler";
  return {
    scenario: `Stopped Windows service (${display})`,
    direction: isSpooler
      ? "Jobs never leave the user's PC, while the printer itself is fine for everyone else. Look at the Windows component on the workstation that hands jobs to printers."
      : `Something that depends on a Windows service on ${d.hostname} has stopped working. Check the state of the device's services.`,
    rootCause: `The ${display} service (${serviceName}) on ${d.hostname} is ${svc?.status ?? "stopped"}.`,
    affected: [...deviceAffected(d, who), { label: "Service", value: `${display} (${serviceName})` }],
    tool: TOOLS.rdp,
    diagnosis: [...connectSteps(d.hostname), `Open Services and find "${display}" — its status shows ${svc?.status ?? "Stopped"}.`],
    fix: [`Click "Start" next to ${display} in Services.`],
    powershell: [`Connect-Computer ${d.hostname}`, `Get-Service -Name ${serviceName}`, `Start-Service -Name ${serviceName}`],
    verify: [`Get-Service -Name ${serviceName} shows Running (or Services shows Running).`, RESOLVE_STEP],
    kbTitle: isSpooler ? "Restarting the Print Spooler service to clear a stuck print queue" : "Checking service status and dependencies with Get-Service",
  };
}

async function compromisedAccountHints(employeeId: string): Promise<Body> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { organizationalUnit: true } });
  const risky = await prisma.signInLog.findFirst({ where: { employeeId, result: "Success", NOT: { OR: allShortNames().map((n) => ({ location: { contains: n } })) } }, orderBy: { timestamp: "desc" } });
  return {
    scenario: "Compromised account (phished password)",
    direction: "Someone else has this user's password and a live session. Containing it takes two things: a credential the attacker doesn't know, and throwing away the session they already hold.",
    rootCause: `${e.displayName}'s password was phished. A sign-in succeeded from ${risky ? `${risky.location} (${risky.ipAddress})` : "an unfamiliar location"} after repeated failures. Resetting the password alone doesn't end the attacker's existing session; revoking sessions alone leaves them the password.`,
    affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, ...(risky ? [{ label: "Risky sign-in", value: `${risky.location} · ${risky.ipAddress}` }] : [])],
    tool: TOOLS.entra,
    diagnosis: [
      `${TOOLS.entra.name} > Sign-in Logs: filter for ${e.username} — failures followed by a success from ${risky?.location ?? "abroad"}, without MFA.`,
      `Open ${e.displayName} on the Users tab, "Entra ID" tab, to see MFA status and sessions.`,
    ],
    fix: [
      `Reset ${e.displayName}'s password ("Reset Password" on their page in ${TOOLS.aduc.name} or ${TOOLS.directory.name}).`,
      `In ${TOOLS.entra.name} > Users > ${e.displayName} > "Entra ID" tab, click "Revoke sessions".`,
      "Optional hardening (not required to close): require MFA registration so a stolen password alone isn't enough next time.",
    ],
    powershell: [`Get-ADUser -Identity ${e.username}`],
    verify: ["The Entra ID tab shows sessions revoked at a time after the ticket opened, and \"Password last set\" is today.", RESOLVE_STEP],
  };
}

async function entraDeviceHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  // The name this database uses (renamed in the rebrand; older databases keep the former name).
  const dispatch = await lobAppName(prisma, DISPATCH_APP);
  return {
    scenario: "Entra device object disabled",
    direction: "The PC is healthy and compliant in Intune, yet one Conditional Access-protected app rejects it. Look at the device's identity in the cloud directory, not the device itself.",
    rootCause: `${d.hostname}'s device object in Entra ID is disabled, so Conditional Access can't treat it as a registered, compliant device.`,
    affected: deviceAffected(d, who),
    tool: TOOLS.entra,
    diagnosis: [`${TOOLS.entra.name} > Devices: find ${d.hostname} — its state shows Disabled.`, `Use "What If" (bottom of the Enterprise applications tab) with ${d.assignedEmployee?.displayName ?? "the user"} + ${dispatch} + ${d.hostname} to see which check fails.`],
    fix: [`Click "Enable" next to ${d.hostname} on the Devices tab.`],
    powershell: [],
    verify: [`What If for ${dispatch} on ${d.hostname} now returns Success.`, RESOLVE_STEP],
  };
}

async function systemFilesHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  return {
    scenario: "Corrupt system files and component store",
    direction: "Several built-in Windows components crash and a cumulative update fails with 0x800f081f. That points at Windows' own files, not at an app or the user's profile.",
    rootCause: `Protected system files on ${d.hostname} are corrupt, and so is the component store (WinSxS) that SFC repairs them from. Order matters: SFC can't fix anything until DISM has repaired the store.`,
    affected: deviceAffected(d, who),
    tool: TOOLS.powershell,
    diagnosis: [
      ...connectSteps(d.hostname),
      `Event Viewer: Application Error 1000 for StartMenuExperienceHost.exe / SystemSettings.exe, and WindowsUpdateClient event 20 with 0x800F081F.`,
      `PowerShell (Connect-Computer ${d.hostname}): sfc /verifyonly reports integrity violations; DISM /Online /Cleanup-Image /ScanHealth says "The component store is repairable".`,
    ],
    fix: [`DISM /Online /Cleanup-Image /RestoreHealth (downloads repair files from Windows Update — the device must be online).`, `Then sfc /scannow — it now reports "found corrupt files and successfully repaired them".`],
    powershell: [`Connect-Computer ${d.hostname}`, `DISM /Online /Cleanup-Image /ScanHealth`, `DISM /Online /Cleanup-Image /RestoreHealth`, `sfc /scannow`],
    verify: [`sfc /verifyonly finds no integrity violations and DISM /CheckHealth reports no corruption.`, `Optional: Settings > Windows Update now installs the failed cumulative update.`, RESOLVE_STEP],
  };
}

async function driverHints(driverId: string, who: { label: string; value: string }): Promise<Body> {
  const drv = await prisma.deviceDriver.findUniqueOrThrow({ where: { id: driverId } });
  const d = await loadDevice(drv.deviceId);
  const camera = drv.deviceClass === "Camera";
  return camera
    ? {
        scenario: "Device can't start (Code 10)",
        direction: "Apps say there's no camera, but the hardware is present. Device Manager will tell you whether Windows sees it and why it won't start.",
        rootCause: `${drv.friendlyName} on ${d.hostname} reports Code 10 — its driver install is damaged. Disabling and re-enabling doesn't repair an install; removing the device and letting Windows redetect it does.`,
        affected: [...deviceAffected(d, who), { label: "Device", value: drv.friendlyName }],
        tool: TOOLS.rdp,
        diagnosis: [...connectSteps(d.hostname), `Open Device Manager: ${drv.friendlyName} shows "This device cannot start. (Code 10)".`, `Event Viewer: Kernel-PnP event 411 for the camera.`],
        fix: [`Device Manager: "Uninstall device" on ${drv.friendlyName}, then "Scan for hardware changes".`],
        powershell: [`Connect-Computer ${d.hostname}`, `Get-PnpDevice -Class Camera`, `pnputil /remove-device "${drv.instanceId}"`, `pnputil /scan-devices`],
        verify: [`Device Manager shows ${drv.friendlyName} working properly (Get-PnpDevice -Class Camera shows OK).`, RESOLVE_STEP],
      }
    : {
        scenario: "Driver regression (Code 43)",
        direction: "Something broke overnight without anyone touching the hardware. Find out what changed on the device — the event log and the driver's version history will tell you.",
        rootCause: `${drv.friendlyName} on ${d.hostname} was updated to ${drv.version}, a release with a known defect (Code 43). ${drv.previousVersion ? `The previous driver, ${drv.previousVersion}, is still available to roll back to.` : ""}`,
        affected: [...deviceAffected(d, who), { label: "Device", value: `${drv.friendlyName} (${drv.version})` }],
        tool: TOOLS.rdp,
        diagnosis: [...connectSteps(d.hostname), `Open "Device Manager": ${drv.friendlyName} reports Code 43; its driver version is ${drv.version} with a known-issue note.`, `Event Viewer: Kernel-PnP 400 shows the driver was installed last night; Display 4101 shows it crashing.`],
        fix: [`Device Manager: "Roll Back Driver" on ${drv.friendlyName}.`, `Or "Update driver" — Windows Update offers a fixed release (31.0.101.5590).`],
        powershell: [`Connect-Computer ${d.hostname}`, `Get-PnpDevice -Class Display`, `pnputil /enum-devices /problem`],
        verify: [`Device Manager shows ${drv.friendlyName} working properly.`, RESOLVE_STEP],
      };
}

async function usbStorageHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  return {
    scenario: "USB storage disabled in the registry",
    direction: "Group Policy isn't involved here — a one-off script changed a driver's start setting on this machine. Device Manager shows which driver; the registry holds the setting.",
    rootCause: `HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR\\Start on ${d.hostname} is 4 (disabled), so the USB Mass Storage driver never loads. The default is 3 (load on demand).`,
    affected: [...deviceAffected(d, who), { label: "Registry value", value: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR → Start" }],
    tool: TOOLS.rdp,
    diagnosis: [...connectSteps(d.hostname), `Device Manager: "USB Mass Storage Device (Realtek USB 3.0 Card Reader)" shows Code 39.`, `Registry Editor: HKLM › SYSTEM › CurrentControlSet › Services › USBSTOR — Start = 4.`],
    fix: [`Registry Editor: set USBSTOR Start to 3.`],
    powershell: [`Connect-Computer ${d.hostname}`, `reg query HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start`, `reg add HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start /t REG_DWORD /d 3 /f`],
    verify: [`Device Manager shows the card reader working properly.`, RESOLVE_STEP],
  };
}

async function disabledServiceHints(deviceId: string, serviceName: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName } } });
  const display = svc?.displayName ?? serviceName;
  return {
    scenario: `Disabled Windows service (${display})`,
    direction: `The service is stopped — but try starting it and read the error. A service can be prevented from starting at all.`,
    rootCause: `${display} on ${d.hostname} has its startup type set to Disabled (a security mitigation), so it's stopped and Start fails with error 1058.`,
    affected: [...deviceAffected(d, who), { label: "Service", value: `${display} (${serviceName}) — Disabled` }],
    tool: TOOLS.rdp,
    diagnosis: [...connectSteps(d.hostname), `Services: ${display} shows Stopped, Startup: Disabled. Event 7040 records the change.`],
    fix: [`Services: change ${display}'s startup type to Automatic, then Start it.`],
    powershell: [`Connect-Computer ${d.hostname}`, `Get-Service -Name ${serviceName}`, `Set-Service -Name ${serviceName} -StartupType Automatic`, `Start-Service -Name ${serviceName}`],
    verify: [`Get-Service -Name ${serviceName} shows Running with StartType Automatic.`, RESOLVE_STEP],
    kbTitle: serviceName === "Spooler" ? "Restarting the Print Spooler service to clear a stuck print queue" : undefined,
  };
}

async function onboardingHints(firstName: string, lastName: string, departmentId: string, licenseId: string): Promise<Body> {
  const dept = await prisma.department.findUniqueOrThrow({ where: { id: departmentId } });
  const license = await prisma.license.findUniqueOrThrow({ where: { id: licenseId } });
  const group = departmentGroupName(dept.name);
  return {
    scenario: "New-hire onboarding (Scenario E)",
    direction: "Nothing is broken — this is provisioning. Identity first (account, OU, group, license), then hardware (laptop), then device management (Intune).",
    rootCause: `${firstName} ${lastName} doesn't exist yet. The request is only complete when the account is in OU=${dept.name} and ${group}, holds ${license.skuName}, and has an In Use laptop that's enrolled in Intune and domain-joined.`,
    affected: [{ label: "New hire", value: `${firstName} ${lastName}` }, { label: "Department", value: dept.name }, { label: "License", value: license.skuName }],
    tool: TOOLS.directory,
    diagnosis: [`Read the request for the name, title, department and manager.`, `In ${TOOLS.assets.name}, filter to In Storage laptops to pick one.`, `Check ${license.skuName} has a free seat (Entra ID > Licenses or the onboarding wizard's license list).`],
    fix: [
      `${TOOLS.directory.name} > "Onboard new hire": fill in the hire's details, department ${dept.name}, ${license.skuName}, an In Storage laptop and a computer name, then Start onboarding — each step's result is listed.`,
      `Or by hand: New Employee (department ${dept.name}) → add to ${group} → assign ${license.skuName} → check out a laptop in Asset Management → enroll it for the hire in Admin Control Panel > Enroll Device.`,
    ],
    powershell: [`Get-ADUser -Identity ${`${firstName[0]}${lastName}`.toLowerCase()} -Properties *`, `Get-ADGroupMember ${group}`],
    verify: [`The wizard's checklist (or the ticket's resolution preview) shows every step green.`, RESOLVE_STEP],
  };
}

async function accountExpiredHints(employeeId: string): Promise<Body> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { organizationalUnit: true } });
  const expired = e.adAccountExpires ? e.adAccountExpires.toLocaleDateString() : "a past date";
  return {
    scenario: "Expired Active Directory account (contract end date)",
    direction: "The account isn't locked or disabled, yet domain sign-in is refused. Look at the account's own validity dates in on-premises AD.",
    rootCause: `${e.displayName}'s AD account had an expiration date (${expired}) set for the end of their original contract. The contract was extended but the date wasn't. Note: Entra Connect doesn't sync accountExpires, so cloud sign-in may still work — only on-premises sign-in fails.`,
    affected: [{ label: "User", value: `${e.displayName} (${e.username})` }, { label: "OU", value: ouPath(e) }, { label: "Account expired", value: expired }],
    tool: TOOLS.aduc,
    diagnosis: [
      `Open ${TOOLS.aduc.name} (or Employee Directory), find ${e.displayName} and open the "Active Directory" tab.`,
      `"Account expires" shows ${expired} and "Can sign in" lists "the account expired".`,
      `Command Prompt: net user ${e.username} shows "Account expires" in the past.`,
    ],
    fix: [`On the "Active Directory" tab, set "Account expires" to the new contract end date (any future date), or to Never, and save.`],
    powershell: [`Get-ADUser -Identity ${e.username} -Properties AccountExpirationDate`, `Set-ADAccountExpiration -Identity ${e.username} -DateTime 2027-06-30`, `# or: Clear-ADAccountExpiration -Identity ${e.username}`],
    verify: [`net user ${e.username} shows a future "Account expires" (or Never) and "Can sign in  Yes".`, RESOLVE_STEP],
  };
}

async function windowsUpdateHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName: "wuauserv" } } });
  const stopped = !!svc && svc.status !== "Running";
  const { missing } = await missingRequiredUpdates(deviceId);
  return {
    scenario: "Windows Update not installing",
    direction: `${d.hostname} has fallen behind on patches and its own update attempts keep failing. Look at what Windows Update depends on, on the device itself, before trying to install anything.`,
    rootCause: `${stopped ? `The Windows Update service (wuauserv) on ${d.hostname} is ${svc!.status.toLowerCase()}, so scans fail with 0x80070422. ` : ""}${d.hostname} is missing ${missing.map((u) => u.kb).join(", ") || "required updates"}.`,
    affected: [...deviceAffected(d, who), { label: "Missing updates", value: missing.map((u) => u.kb).join(", ") || "—" }],
    tool: TOOLS.rdp,
    diagnosis: [
      `Connect to ${d.hostname} in ${TOOLS.rdp.name}, open Settings from its Start menu, and go to Windows Update — "Check for updates" fails with error 0x80070422.`,
      `In ${TOOLS.rdp.name} connected to ${d.hostname}, Services shows Windows Update (wuauserv) ${svc?.status ?? "Stopped"}.`,
    ],
    fix: [
      ...(stopped ? [`Start the Windows Update service (wuauserv) on ${d.hostname}: ${TOOLS.rdp.name} > Services > Start "Windows Update".`] : []),
      `In the remote Settings > Windows Update on ${d.hostname}: "Check for updates", then "Install all".`,
      `Restart the device ("Restart now" on the same page) so the cumulative update finishes installing.`,
    ],
    powershell: [`Connect-Computer ${d.hostname}`, "Start-Service -Name wuauserv", "Get-WindowsUpdate", "Install-WindowsUpdate -AcceptAll", "Restart-Computer"],
    verify: ["The remote computer's Settings > Windows Update shows \"You're up to date\" and the update history lists the October cumulative update.", RESOLVE_STEP],
    kbTitle: "Troubleshooting Windows Update error 0x80070422",
  };
}

async function complianceHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  const { checks } = await evaluateDeviceCompliance(deviceId);
  const failing = checks.filter((c) => !c.compliant);
  const defender = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName: "WinDefend" } } });
  const firewall = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName: "MpsSvc" } } });

  const fix: string[] = [];
  const powershell: string[] = [`Connect-Computer ${d.hostname}`];
  if (!d.encryptionEnabled) {
    fix.push(`In ${TOOLS.intune.name} > Devices, open ${d.hostname} and click "Enable BitLocker" (only shown while encryption is off).`);
    powershell.push("Get-BitLockerVolume", "Enable-BitLocker");
  }
  if (defender && defender.status !== "Running") {
    fix.push(`In ${TOOLS.rdp.name} connected to ${d.hostname}, open Services and Start "${defender.displayName}" (WinDefend).`);
    powershell.push("Start-Service -Name WinDefend");
  }
  if (firewall && firewall.status !== "Running") {
    fix.push(`In ${TOOLS.rdp.name} connected to ${d.hostname}, open Services and Start "${firewall.displayName}" (MpsSvc).`);
    powershell.push("Start-Service -Name MpsSvc");
  }
  if (fix.length === 0) {
    fix.push(failing.length ? `Remediate each failing policy listed under the device's compliance details.` : `The underlying settings already look healthy — the device just needs to check in again.`);
  }
  fix.push(`Back in Intune, open ${d.hostname} and click "Sync" — compliance is only re-evaluated on sync.`);
  powershell.push(`Get-MgDevice ${d.hostname}`);

  return {
    scenario: "Intune compliance failure",
    direction: "Intune is reporting the device as Noncompliant. Find out which assigned policy it's failing — Intune's device page tells you — then fix that setting on the device itself.",
    rootCause: failing.length
      ? `${d.hostname} fails: ${failing.map((f) => `${f.policyName} — ${f.reason}`).join("; ")}`
      : `${d.hostname} currently passes every policy check but its stored status is ${d.complianceStatus}; it needs a fresh sync.`,
    affected: [...deviceAffected(d, who), { label: "Compliance", value: d.complianceStatus.replaceAll("_", " ") }],
    tool: TOOLS.intune,
    diagnosis: [
      `Open ${TOOLS.intune.name}, stay on the "Devices" tab, and search for "${d.hostname}".`,
      `Open the device and click "Sync" to see the per-policy compliance breakdown; note which checks fail.`,
      `Check the "Encryption" field and, via ${TOOLS.rdp.name} > Services, the Windows Defender (WinDefend) and Windows Firewall (MpsSvc) services.`,
    ],
    fix,
    powershell,
    verify: [`After Sync, the device shows COMPLIANT and every policy check passes (Get-MgDevice ${d.hostname} shows IsCompliant : true).`, RESOLVE_STEP],
    kbTitle: "Investigating and remediating a noncompliant Intune device",
  };
}

async function assetHints(employeeId: string, affectedAsset: { assetTag: string; status: string } | null): Promise<Body> {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
  const broken =
    affectedAsset ??
    (await prisma.asset.findFirst({ where: { assignedEmployeeId: employeeId, status: "IN_REPAIR", category: { in: ["LAPTOP", "DESKTOP"] } } }));
  const spares = await prisma.asset.count({ where: { status: "IN_STORAGE", category: { in: ["LAPTOP", "DESKTOP"] }, assignedEmployeeId: null } });
  return {
    scenario: "Failed hardware — replacement needed",
    direction: "The user's computer is physically broken and already pulled for repair. This isn't a troubleshooting job — it's an inventory job: get them a working machine.",
    rootCause: `${e.displayName}'s ${broken ? `asset ${broken.assetTag}` : "computer"} is In Repair, so they have no in-use laptop or desktop assigned.`,
    affected: [
      { label: "User", value: `${e.displayName} (${e.username})` },
      ...(broken ? [{ label: "Failed asset", value: `${broken.assetTag} (${broken.status.replaceAll("_", " ")})` }] : []),
      { label: "Spare laptops/desktops in storage", value: String(spares) },
    ],
    tool: TOOLS.assets,
    diagnosis: [
      `Open ${TOOLS.assets.name} and search for ${broken ? broken.assetTag : e.displayName} to confirm the failed device's status is In Repair.`,
      `Filter the list by status In Storage and category Laptop (or Desktop) to find an unassigned spare.`,
    ],
    fix: [
      `Open the spare asset and click "Check Out".`,
      `Pick ${e.displayName} in the employee picker and confirm. The asset moves to In Use, assigned to them.`,
      `Leave the failed asset In Repair until the vendor returns it ("Repair Complete" later puts it back into storage).`,
    ],
    powershell: [],
    verify: [`${e.displayName}'s Employee Directory "Hardware" tab lists the new asset as In Use.`, RESOLVE_STEP],
    note: "Hardware assignment is done in Asset Management; there's no PowerShell equivalent in this simulator.",
    kbTitle: "Replacing a failed laptop and transferring the employee's assignment",
  };
}

async function printerHints(printerId: string, who: { label: string; value: string }): Promise<Body> {
  const p = await prisma.printer.findUniqueOrThrow({ where: { id: printerId } });
  const spooler = !p.spoolerRunning || p.status === "Error";
  return {
    scenario: "Network printer offline",
    direction: "Several people near the same printer are affected, so it's not one user's PC. Look at the printer and its queue on the print server.",
    rootCause: spooler
      ? `${p.name} is in status ${p.status} with its print-server spooler ${p.spoolerRunning ? "running" : "stopped"} (${p.queuedJobs} job(s) queued).`
      : `${p.name} is marked ${p.status} on the print server.`,
    affected: [{ label: "Printer", value: `${p.name} — ${p.location}` }, { label: "Shared as", value: p.sharedAs ?? "—" }, who],
    tool: TOOLS.printers,
    diagnosis: [`Open ${TOOLS.printers.name} and find ${p.name}.`, `Check its Status (${p.status}), spooler state, and queued job count.`],
    fix: spooler
      ? [`Click "Restart spooler" on ${p.name} — this restarts the spooler, clears the stuck queue, and brings it Online.`]
      : [`Click "Bring online" on ${p.name}.`, `If it still reports an error afterwards, use "Restart spooler" (or "Reinstall driver" for a corrupted driver).`],
    powershell: [`Get-Printer`, `Get-PrintJob -PrinterName ${p.name}`],
    verify: [`${p.name} shows Online with the spooler running (Get-Printer lists it as Online).`, RESOLVE_STEP],
    note: "Printer state is changed from Printer Management; the PowerShell cmdlets here are read-only.",
    kbTitle: spooler ? "Restarting the Print Spooler service to clear a stuck print queue" : "Bringing an offline network printer back online",
  };
}

async function domainHints(deviceId: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  return {
    scenario: "Broken domain trust relationship",
    direction: "Domain sign-ins fail on one specific workstation with a trust-relationship error, while the same user can sign in elsewhere. Look at that computer's membership in the domain.",
    rootCause: `${d.hostname} is no longer joined to ${org().adDomain}, so it can't authenticate domain accounts.`,
    affected: deviceAffected(d, who),
    tool: TOOLS.intune,
    diagnosis: [`Open ${TOOLS.intune.name} > Devices and search for "${d.hostname}".`, `Open the device — "Domain joined" shows No.`],
    fix: [`Click "Join Domain" on ${d.hostname}'s device page.`, `Then click "Restart" so the user signs in against the restored trust.`],
    powershell: [`Get-MgDevice ${d.hostname}`, `Restart-Computer -ComputerName ${d.hostname}`],
    verify: [`"Domain joined" shows Yes on the device page.`, RESOLVE_STEP],
    note: "Joining the domain is an Intune device action here; there's no Add-Computer cmdlet.",
    kbTitle: "Fixing a broken domain trust relationship on a workstation",
  };
}

async function localUserHints(deviceId: string, username: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  return {
    scenario: "Disabled local account",
    direction: "This is about an account that lives on the device itself, not in Active Directory — ADUC won't show it. Inspect the computer's local accounts from a remote shell.",
    rootCause: `The local account "${username}" on ${d.hostname} is disabled.`,
    affected: [...deviceAffected(d, who), { label: "Local account", value: username }],
    tool: TOOLS.powershell,
    diagnosis: [`Open ${TOOLS.powershell.name}.`, `Run Connect-Computer ${d.hostname} to target the device.`, `Run Get-LocalUser — "${username}" shows Enabled False.`],
    fix: [`Run Enable-LocalUser -Name ${username}.`],
    powershell: [`Connect-Computer ${d.hostname}`, `Get-LocalUser`, `Enable-LocalUser -Name ${username}`, `net localgroup administrators`],
    verify: [`Get-LocalUser -Name ${username} shows Enabled : true.`, RESOLVE_STEP],
    kbTitle: "Checking and resetting a local user account with net user / Get-LocalUser",
  };
}

async function firewallHints(deviceId: string, ruleName: string, who: { label: string; value: string }): Promise<Body> {
  const d = await loadDevice(deviceId);
  const rule = await prisma.firewallRule.findUnique({ where: { deviceId_name: { deviceId, name: ruleName } } });
  return {
    scenario: "Overly broad firewall block rule",
    direction: "One application on one device can't reach its service port, but the network and the firewall service are fine. Something in the device's firewall *rules* is blocking it.",
    rootCause: `The inbound rule "${ruleName}"${rule ? ` (${rule.action} ${rule.protocol} ${rule.localPort ?? "any"})` : ""} on ${d.hostname} blocks the application's port.`,
    affected: [...deviceAffected(d, who), { label: "Firewall rule", value: ruleName }],
    tool: TOOLS.rdp,
    diagnosis: [...connectSteps(d.hostname), `Open Windows Defender Firewall and find "${ruleName}" — it's enabled.`],
    fix: [`Click "Disable" next to that one rule in Windows Defender Firewall. Don't stop the firewall service itself — that would break compliance.`],
    powershell: [`Connect-Computer ${d.hostname}`, `Get-NetFirewallRule`, `Disable-NetFirewallRule -DisplayName "${ruleName}"`],
    verify: [`Get-NetFirewallRule "${ruleName}" shows Enabled : false.`, `Test-NetConnection ${d.hostname} -Port 8080 succeeds.`, RESOLVE_STEP],
    kbTitle: "Configuring Windows Firewall rules for a line-of-business app",
  };
}

/** Tickets with no machine-checkable resolution (`resolutionCheck: null`). Guidance
 * points at the real consoles involved and says plainly when the simulator doesn't
 * model the final fix, so the user documents and resolves rather than hunting for a
 * button that doesn't exist. */
function judgmentCallHints(
  category: string,
  subcategory: string | null,
  e: { displayName: string; username: string; organizationalUnit: { path: string } | null },
  hostname: string | null
): Body {
  const user = { label: "User", value: `${e.displayName} (${e.username})` };
  const device = hostname ? [{ label: "Device", value: hostname }] : [];
  const close = "Document what you checked and did as a work note, then set the ticket to Resolved — it has no automated resolution check.";
  const key = `${category}/${subcategory ?? ""}`;

  if (key.startsWith("Identity/MFA")) {
    return {
      scenario: "MFA registration problem",
      direction: "This is a cloud-identity issue. Look at the user in Entra ID — their MFA registration state and recent sign-in attempts.",
      rootCause: `${e.displayName} has no completed MFA registration, and a recent sign-in from an unrecognized location failed with "MFA required but not registered".`,
      affected: [user],
      tool: TOOLS.entra,
      diagnosis: [`Open ${TOOLS.entra.name} > "Sign-in Logs" and search for ${e.displayName} — note any failures and their location.`, `On the "Users" tab, open ${e.displayName} and check "MFA registered" on the Entra ID tab.`],
      fix: [
        `If the unfamiliar sign-in looks malicious, click "Block Sign-in (Conditional Access)" first and reset the password in ADUC.`,
        `Click "Require MFA Re-registration" so the user is prompted to register again, walk them through it, then "Mark MFA Registered" once done.`,
      ],
      powershell: [`Get-MgUser ${e.username}`],
      verify: [`"MFA registered" shows Yes and sign-in is not blocked.`, close],
      kbTitle: "Guiding a user through MFA registration",
    };
  }
  if (key.startsWith("File Services/Permissions")) {
    return {
      scenario: "Shared drive access denied",
      direction: "Access to a share is granted through security-group membership. Compare the groups the user is in with the group that grants the share.",
      rootCause: `${e.displayName} isn't a member of the security group that grants access to the share (for the Finance share, "Finance-ReadOnly").`,
      affected: [user],
      tool: TOOLS.aduc,
      diagnosis: [`In ${TOOLS.aduc.name}, search for "${e.username}" and check the "Security group memberships" list on the Active Directory tab.`, `Switch to the "Security Groups" tab and open the group that grants the share.`],
      fix: [`On the group's page click "Add Member", search for ${e.displayName}, and select them.`, `Have the user sign out and back in (group membership applies at logon).`],
      powershell: [`Get-ADGroupMember -Identity Finance-ReadOnly`, `Add-ADGroupMember -Identity Finance-ReadOnly -Members ${e.username}`],
      verify: [`Get-ADGroupMember -Identity Finance-ReadOnly lists ${e.username}.`, close],
      kbTitle: "Restoring access to a shared network drive",
    };
  }
  if (key.startsWith("Security/BitLocker")) {
    return {
      scenario: "BitLocker recovery prompt",
      direction: "The drive is fine — the device wants its BitLocker recovery key after a firmware change. That key is escrowed in Intune.",
      rootCause: `${hostname ?? "The device"} entered BitLocker recovery after a firmware update and needs its 48-digit recovery key.`,
      affected: [user, ...device],
      tool: TOOLS.intune,
      diagnosis: [`Open ${TOOLS.intune.name} > Devices, search for ${hostname ?? "the user's device"}, and open it.`, `Verify the caller's identity before disclosing anything.`],
      fix: [`Reveal the "BitLocker recovery key" with the eye icon and read it to the verified user.`, `Once they're back in, click "Rotate BitLocker Key" — a disclosed key must not stay valid.`],
      powershell: hostname ? [`Connect-Computer ${hostname}`, `Get-BitLockerVolume`] : [],
      verify: [`The device boots normally and the recovery key shown in Intune has changed.`, close],
      kbTitle: "Handling a BitLocker recovery key prompt at startup",
    };
  }
  if (key.startsWith("Intune/Enrollment")) {
    return {
      scenario: "Device missing from Intune",
      direction: "The computer exists in Active Directory but isn't managed by Intune. Compare what ADUC and Intune each know about it.",
      rootCause: `${hostname ?? "The device"} is domain-joined but not enrolled in Intune, so no compliance policies apply.`,
      affected: [user, ...device],
      tool: TOOLS.intune,
      diagnosis: [`In ${TOOLS.aduc.name}, confirm the computer object exists in the user's OU.`, `In ${TOOLS.intune.name} > Devices, search for ${hostname ?? "it"} and check its enrollment/compliance state (NOT EVALUATED means unenrolled).`],
      fix: [`Follow the linked KB article's enrollment procedure with the user.`],
      powershell: hostname ? [`Get-MgDevice ${hostname}`] : [],
      verify: [close],
      note: "Re-enrolling an existing device isn't modeled as a button in this simulator — this ticket is about diagnosis and documentation.",
      kbTitle: "Enrolling a domain-joined computer that is missing from Intune",
    };
  }
  if (key.startsWith("Windows/User Profile")) {
    return {
      scenario: "Corrupted user profile",
      direction: "Windows logged the user in with a temporary profile. The device's event log will say why.",
      rootCause: `The User Profile Service on ${hostname ?? "the device"} couldn't load ${e.displayName}'s profile (Event ID 1511).`,
      affected: [user, ...device],
      tool: TOOLS.rdp,
      diagnosis: hostname ? [...connectSteps(hostname), `Open Event Viewer and find the "User Profile Service" error, Event ID 1511.`] : [`Connect to the device in ${TOOLS.rdp.name} and check Event Viewer.`],
      fix: [`Follow the linked KB article: back up the user's data, rename the corrupted profile, and let Windows rebuild it at next logon.`],
      powershell: hostname ? [`Connect-Computer ${hostname}`, `Get-WinEvent`] : [],
      verify: [close],
      note: "Profile repair itself isn't modeled in this simulator; finding the 1511 event is the diagnostic goal.",
      kbTitle: "Repairing a corrupted Windows user profile (temporary profile)",
    };
  }
  if (key.startsWith("Microsoft 365/Outlook")) {
    return {
      scenario: "Outlook credential prompt loop",
      direction: "Repeated prompts despite a correct password usually mean authentication is failing somewhere other than the password itself. Check the user's sign-in history and account state.",
      rootCause: `Outlook on ${hostname ?? "the user's PC"} keeps failing modern authentication for ${e.displayName}.`,
      affected: [user, ...device],
      tool: TOOLS.entra,
      diagnosis: [`In ${TOOLS.entra.name} > "Sign-in Logs", search for ${e.displayName} and look for failures against Exchange Online.`, `In ADUC, confirm the account isn't locked or expired.`],
      fix: [`Follow the linked KB article (clear cached credentials, recreate the Outlook profile if needed).`],
      powershell: [`Get-ADUser -Identity ${e.username} -Properties LockedOut`, `Get-MgUser ${e.username}`],
      verify: [close],
      kbTitle: "Resolving repeated Outlook credential prompts",
    };
  }
  if (key.startsWith("Onboarding")) {
    return {
      scenario: "New-hire onboarding",
      direction: "Onboarding touches several consoles in order: identity first, then hardware, then device management.",
      rootCause: "A new employee needs an AD account (which syncs to Entra), a laptop assigned, and that laptop enrolled.",
      affected: [{ label: "Requested by", value: e.displayName }],
      tool: TOOLS.directory,
      diagnosis: [`Read the request details and confirm the start date and job title with HR.`],
      fix: [
        `${TOOLS.directory.name}: click "New Employee" and fill in the details — the AD account syncs to Entra ID immediately.`,
        `${TOOLS.assets.name}: open an In Storage laptop and "Check Out" to the new employee.`,
        `Administrator Control Panel > Enroll Device: enroll the laptop for the new employee (admin only).`,
      ],
      powershell: [`Get-ADUser -Identity <new username>`],
      verify: [`The employee appears in ADUC and Entra, with an In Use laptop.`, close],
      kbTitle: "Provisioning accounts and hardware for a new employee (onboarding)",
    };
  }
  if (key.startsWith("Software/Installation")) {
    return {
      scenario: "Software installation request",
      direction: "Software goes onto managed devices through Intune, not by hand.",
      rootCause: `${e.displayName} needs an application deployed to their workstation.`,
      affected: [user, ...device],
      tool: TOOLS.intune,
      diagnosis: [`Confirm which app and that the request is approved.`, `In ${TOOLS.intune.name} > Devices, find ${e.displayName}'s device.`],
      fix: [`On the device page, click "Deploy app", enter the app name/version, and click "Deploy".`],
      powershell: [],
      verify: [`The app shows as installed (Succeeded) on the device page. If the deployment failed, retry it.`, close],
    };
  }
  if (key.startsWith("Microsoft 365/Distribution List")) {
    return {
      scenario: "Distribution list membership",
      direction: "Distribution lists are groups in Active Directory.",
      rootCause: `${e.displayName} was left off a department list after a transfer.`,
      affected: [user],
      tool: TOOLS.aduc,
      diagnosis: [`In ${TOOLS.aduc.name} > "Security Groups", find the department's list (type DISTRIBUTION) or department group.`],
      fix: [`Open the group, click "Add Member", and select ${e.displayName}.`],
      powershell: [`Add-ADGroupMember -Identity <group> -Members ${e.username}`],
      verify: [`Get-ADGroupMember -Identity <group> lists ${e.username}.`, close],
      kbTitle: "Adding and removing members from a security group",
    };
  }
  return {
    scenario: `${category}${subcategory ? ` / ${subcategory}` : ""} request`,
    direction: "This ticket is a judgment call with no single broken setting behind it. Start by confirming exactly what the requester needs.",
    rootCause: "No automated fault is attached to this ticket.",
    affected: [user, ...device],
    tool: TOOLS.kb,
    diagnosis: [`Search the ${TOOLS.kb.name} for "${subcategory ?? category}" to find the relevant procedure.`, `Review ${e.displayName}'s record in the ${TOOLS.directory.name} for context.`],
    fix: [`Fulfil the request following the KB procedure.`],
    powershell: [],
    verify: [close],
  };
}

// ── Hint reveal tracking ──────────────────────────────────────────────────────────

export const HINT_LEVEL_FIELDS: Record<1 | 2 | 3, (keyof TicketHints)[]> = {
  1: ["direction"],
  2: ["rootCause", "affected", "tool", "diagnosis"],
  3: ["fix", "powershell", "verify", "kbArticle", "note"],
};

export async function getRevealedLevels(ticketId: string): Promise<number> {
  const reveals = await prisma.hintReveal.findMany({ where: { ticketId }, select: { level: true } });
  return reveals.reduce((max, r) => Math.max(max, r.level), 0);
}

/** Only the levels already revealed are sent to the browser — the rest stay on the
 * server until the technician explicitly asks for them (and that request is recorded). */
export function redactHints(hints: TicketHints, revealed: number): Partial<TicketHints> {
  const out: Partial<TicketHints> = { ticketNumber: hints.ticketNumber, scenario: hints.scenario, automatedCheck: hints.automatedCheck, checkSatisfied: hints.checkSatisfied };
  for (const level of [1, 2, 3] as const) {
    if (revealed < level) continue;
    for (const field of HINT_LEVEL_FIELDS[level]) (out as Record<string, unknown>)[field] = hints[field];
  }
  return out;
}

/**
 * Records that hint `level` was revealed on a ticket (levels unlock in order). Idempotent:
 * revealing an already-revealed level writes nothing new, so usage statistics count each
 * level once per ticket.
 */
export async function revealHint(ticketId: string, level: number, actor: { displayName: string; id: string }) {
  if (![1, 2, 3].includes(level)) throw new Error("Hint level must be 1, 2, or 3.");
  const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: { id: true, number: true, sessionId: true } });
  const current = await getRevealedLevels(ticketId);
  if (level > current + 1) throw new Error(`Reveal hint ${current + 1} first.`);
  if (level <= current) return current;
  await prisma.$transaction(async (tx) => {
    if (await tx.hintReveal.findUnique({ where: { ticketId_level: { ticketId, level } } })) return;
    await tx.hintReveal.create({ data: { ticketId, level, sessionId: ticket.sessionId, operatorName: actor.displayName } });
    await tx.ticketActivity.create({ data: { ticketId, actor: actor.displayName, action: "HINT_REVEALED", details: `Hint level ${level} revealed` } });
    await tx.auditEvent.create({ data: { actorId: actor.id, actorName: actor.displayName, action: "HINT_REVEALED", targetType: "Ticket", targetId: ticketId, details: `${ticket.number}: hint level ${level}` } });
  });
  return level;
}
