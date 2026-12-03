import { licenseCount } from "@/server/services/licenseInventory";
import { ensureDrivers } from "@/server/services/driverService";
import { USBSTOR_PATH } from "@/server/services/registryService";
import { CORPORATE_DNS, unmetSoftwareRequirement } from "@/server/services/resolutionValidator";
import { effectiveShareAccess, ACCESS_LABEL, ACCESS_RANK, approvedGroupFor, type AccessLevel } from "@/server/services/fileShareService";
import { DENY_GROUP, DISPATCH_APP, lobAppName } from "@/server/scenarios/referenceData";
import { departmentGroupName } from "@/server/services/onboardingService";
import { missingRequiredUpdates } from "@/server/services/windowsUpdateService";
import type { Employee } from "@prisma/client";
import type { ScenarioContext, ScenarioDefinition, Tx } from "@/server/scenarios/types";
import { EXPANDED_SCENARIOS } from "@/server/scenarios/expanded";
import { HARDWARE_SCENARIOS } from "@/server/scenarios/hardware";
import { SHARE_SCENARIOS } from "@/server/scenarios/shares";
import { INCIDENT_SCENARIOS } from "@/server/scenarios/incidents";
import { SECONDARY_SCENARIOS } from "@/server/scenarios/secondary";
import { audit, BAD_DNS, escalate, FIREWALL_BLOCK_RULE, kind, pickDevice, pickEmployee, setCompliance, SLA_HOURS, SOURCES, stopService } from "@/server/scenarios/helpers";
import { org, srv } from "@/lib/org";

/**
 * The central registry of every ticket type the simulator can generate. Each one is a
 * real fault (or a genuinely unmet request) in the simulated environment, with an
 * automated resolution check over live state — see resolutionValidator.ts for the
 * check DSL and ticketHintService.ts for the hints built from the same resource ids.
 *
 * Tiers drive difficulty: BASIC (quick, single-console), INTERMEDIATE (deeper
 * diagnosis or two consoles), ADVANCED (multi-fault / multi-step dependencies). The
 * workload settings weight tiers per difficulty (src/lib/workload.ts).
 */

export { SLA_HOURS, FIREWALL_BLOCK_RULE };

// ── Software helpers ──────────────────────────────────────────────────────────────

async function pickSoftwareTarget(
  ctx: ScenarioContext,
  appFilter: (app: { name: string; requiredLicenseSku: string | null; requiredGroupName: string | null }) => boolean
) {
  const apps = (await ctx.tx.softwareCatalogApp.findMany({ where: { availableInIntune: true }, orderBy: { name: "asc" } })).filter(appFilter);
  if (!apps.length) return null;
  for (let attempt = 0; attempt < 12; attempt++) {
    const target = await pickDevice(ctx, { intuneEnrolled: true });
    if (!target) return null;
    const installed = new Set((await ctx.tx.softwareInstallation.findMany({ where: { deviceId: target.device.id } })).map((i) => i.appName));
    const candidates = apps.filter((a) => !installed.has(a.name));
    if (candidates.length) return { ...target, app: ctx.rng.pick(candidates) };
  }
  return null;
}

function softwareDescription(
  employee: Employee,
  device: { hostname: string; deviceType: string },
  app: { name: string; version: string; publisher: string },
  requirement: string
) {
  return [
    `Employee ${employee.displayName} (${employee.username}) requests ${app.name} on ${kind(device)} ${device.hostname}.`,
    ``,
    `• Application: ${app.name} ${app.version} (${app.publisher}) — from the ${org().shortName} software catalog`,
    `• Target computer: ${device.hostname} (primary user ${employee.displayName})`,
    `• Available in Intune: Yes — Intune > Devices > ${device.hostname} > Deploy app`,
    `• License / approval: ${requirement}`,
    `• Expected result: Intune reports the deployment as Succeeded and ${app.name} appears in ${device.hostname}'s installed apps.`,
  ].join("\n");
}

// ── Share helpers ─────────────────────────────────────────────────────────────────

async function shareRequestDescription(
  tx: Tx,
  employee: Employee,
  share: { id: string; name: string; uncPath: string },
  level: AccessLevel,
  current: AccessLevel,
  extra = ""
) {
  const group = await approvedGroupFor(share.id, level, tx);
  return [
    `Employee ${employee.displayName} (${employee.username}) requires ${ACCESS_LABEL[level]} access to the ${share.name} shared drive at ${share.uncPath}.`,
    ``,
    `• Network share: ${share.name} (${share.uncPath})`,
    `• Required access level: ${ACCESS_LABEL[level]}`,
    `• Approved access group: ${group?.name ?? "see share permissions"}`,
    `• Current effective access: ${ACCESS_LABEL[current]}`,
    `• Expected effective access: ${ACCESS_LABEL[level]} — no more, no less`,
    extra ? `` : null,
    extra || null,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

async function pickShareRequest(ctx: ScenarioContext, level: AccessLevel) {
  const shares = await ctx.tx.fileShare.findMany({ orderBy: { name: "asc" } });
  if (!shares.length) return null;
  for (let attempt = 0; attempt < 25; attempt++) {
    const employee = await pickEmployee(ctx, { adEnabled: true });
    if (!employee) return null;
    const share = ctx.rng.pick(shares);
    if (ctx.busy.has(share.id + employee.id)) continue;
    const access = await effectiveShareAccess(employee.id, share.id, ctx.tx);
    // Only a genuine gap: the employee must currently have less than requested, and
    // no deny entry may block the approved group from working.
    if (ACCESS_RANK[access.level] < ACCESS_RANK[level] && access.deniedBy.length === 0) {
      return { employee, share, current: access.level };
    }
  }
  return null;
}

// ── Scenarios ─────────────────────────────────────────────────────────────────────

export const SCENARIOS: ScenarioDefinition[] = [
  {
    id: "account_lockout",
    title: "AD account locked out",
    category: "Account Management",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 16,
    consoles: ["Active Directory Users and Computers", "Employee Directory", "Windows PowerShell"],
    rootCause: "Too many failed sign-in attempts tripped the domain account lockout policy.",
    resolutionPaths: ["ADUC/Employee Directory > Unlock account", "PowerShell: Unlock-ADAccount"],
    async create(ctx) {
      const employee = await pickEmployee(ctx, { adEnabled: true, adLockedOut: false });
      if (!employee) return null;
      const bad = ctx.rng.int(5, 8);
      await ctx.tx.employee.update({ where: { id: employee.id }, data: { adLockedOut: true, adBadPasswordCount: bad } });
      await audit(ctx, "SIMULATED_FAULT", "Employee", employee.id, `${employee.username} locked out after ${bad} bad password attempts`);
      const p = escalate(employee, "P2", "Low", "High");
      return {
        data: { employeeId: employee.id },
        ticket: {
          type: "INC",
          shortDescription: `${employee.displayName} is locked out of their AD account`,
          description: `${employee.displayName} (${employee.username}) cannot sign in to their workstation — "The referenced account is currently locked out" after ${bad} failed sign-in attempts. Unlock the AD account.`,
          category: "Account Management",
          subcategory: "Lockout",
          ...p,
          requestingEmployeeId: employee.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `Hi, I keep getting "account locked out" when I try to sign in. I'm not sure how many times I tried my password before this happened. Can someone unlock it?`,
          resolutionCheck: `account_unlocked:${employee.id}`,
        },
      };
    },
  },
  {
    id: "account_expired",
    title: "Contractor account expired",
    category: "Account Management",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 6,
    consoles: ["Active Directory Users and Computers", "Employee Directory", "Windows PowerShell"],
    rootCause: "The AD account's expiration date (the end of the original contract) passed; the contract was extended but the account wasn't.",
    resolutionPaths: ["ADUC/Employee Directory > Active Directory tab > Account expires: a future date or Never", "PowerShell: Set-ADAccountExpiration / Clear-ADAccountExpiration"],
    async create(ctx) {
      const employee = await pickEmployee(ctx, { adEnabled: true, adLockedOut: false, adAccountExpires: null });
      if (!employee) return null;
      const expired = new Date(ctx.now.getTime() - 86_400_000);
      await ctx.tx.employee.update({ where: { id: employee.id }, data: { adAccountExpires: expired } });
      await audit(ctx, "SIMULATED_FAULT", "Employee", employee.id, `${employee.username}: AD account expired ${expired.toLocaleDateString()}`);
      const p = escalate(employee, "P3", "Low", "High");
      return {
        data: { employeeId: employee.id },
        ticket: {
          type: "INC",
          shortDescription: `${employee.displayName} can't sign in — "Your account has expired"`,
          description: `${employee.displayName} (${employee.username}) is a contractor whose engagement was extended last month. Since this morning, signing in to their workstation fails with "Your account has expired. Please contact your system administrator." The account isn't locked out. HR confirms the contract now runs until June 30 next year.`,
          category: "Account Management",
          subcategory: "Account Expired",
          ...p,
          requestingEmployeeId: employee.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `Windows says my account has expired. My contract was extended — HR said they'd sort it out with IT. Outlook on my phone still works, oddly.`,
          resolutionCheck: `account_not_expired:${employee.id}`,
        },
      };
    },
  },
  {
    id: "system_file_corruption",
    title: "Corrupt system files (Start menu and Settings crash)",
    category: "Windows",
    tier: "ADVANCED",
    multiStep: true,
    quick: false,
    weight: 4,
    consoles: ["Windows PowerShell", "Remote Desktop Connection"],
    rootCause: "An interrupted cumulative update left protected system files corrupt — and the component store (WinSxS) that SFC repairs them from is corrupt too, so the update also fails with 0x800f081f.",
    resolutionPaths: ["PowerShell (connected): DISM /Online /Cleanup-Image /RestoreHealth (device must be online), then sfc /scannow"],
    async create(ctx) {
      const target = await pickDevice(ctx, { systemFilesCorrupt: false, componentStoreCorrupt: false });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.device.update({ where: { id: device.id }, data: { systemFilesCorrupt: true, componentStoreCorrupt: true } });
      const t = (min: number) => new Date(ctx.now.getTime() - min * 60_000);
      await ctx.tx.eventLogEntry.createMany({
        data: [
          { deviceId: device.id, timestamp: t(180), level: "Error", source: "Microsoft-Windows-WindowsUpdateClient", eventId: 20, message: "Installation Failure: Windows failed to install the following update with error 0x800F081F: 2026-10 Cumulative Update for Windows 11 for x64-based Systems (KB5066835)." },
          { deviceId: device.id, timestamp: t(95), level: "Error", source: "Application Error", eventId: 1000, message: "Faulting application name: StartMenuExperienceHost.exe, version: 10.0.22621.3672, faulting module name: twinapi.appcore.dll, exception code: 0xc0000005." },
          { deviceId: device.id, timestamp: t(40), level: "Error", source: "Application Error", eventId: 1000, message: "Faulting application name: SystemSettings.exe, faulting module name: Windows.UI.Xaml.dll, exception code: 0xc000027b." },
        ],
      });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: protected system files and component store corrupted (interrupted update)`);
      const p = escalate(employee, "P3", "Medium", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `Start menu and Settings crash on ${device.hostname}`,
          description: `${employee.displayName} reports that since an update was interrupted by a power cut yesterday, the Start menu flashes and closes and the Settings app crashes on launch on ${device.hostname}. Windows Update also fails to install the October cumulative update. Restarting hasn't helped. The device is online and reachable.`,
          category: "Windows",
          subcategory: "Operating System",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `The Start button does nothing — the menu blinks and vanishes — and Settings closes straight away. It started after my ${kind(device)} lost power mid-update.`,
          resolutionCheck: `system_files_healthy:${device.id}`,
        },
      };
    },
  },
  {
    id: "display_driver_regression",
    title: "Display driver update broke docked monitors (Code 43)",
    category: "Hardware",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 5,
    consoles: ["Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "Intel graphics driver 31.0.101.5333 (installed last night) has a known defect: external displays on USB-C docks go black and the adapter reports Code 43.",
    resolutionPaths: ["Remote Desktop > Device Manager > Intel(R) Iris(R) Xe Graphics > Roll Back Driver", "Device Manager > Update driver (installs the fixed 31.0.101.5590 from Windows Update)", "Uninstall device with \"remove the driver\", then Scan for hardware changes"],
    async create(ctx) {
      const target = await pickDevice(ctx, { deviceType: "WINDOWS_LAPTOP" });
      if (!target) return null;
      const { device, employee } = target;
      await ensureDrivers(device.id, ctx.tx);
      const driver = await ctx.tx.deviceDriver.findFirst({ where: { deviceId: device.id, deviceClass: "Display", installed: true, enabled: true, problemCode: 0 } });
      if (!driver || driver.version !== "31.0.101.5186") return null;
      await ctx.tx.deviceDriver.update({ where: { id: driver.id }, data: { version: "31.0.101.5333", previousVersion: driver.version, driverDate: new Date("2026-08-18") } });
      await ctx.tx.eventLogEntry.createMany({
        data: [
          { deviceId: device.id, timestamp: new Date(ctx.now.getTime() - 14 * 3_600_000), level: "Information", source: "Microsoft-Windows-Kernel-PnP", eventId: 400, message: `Device ${driver.instanceId} was configured. Driver version 31.0.101.5333.` },
          { deviceId: device.id, timestamp: new Date(ctx.now.getTime() - 50 * 60_000), level: "Warning", source: "Display", eventId: 4101, message: "Display driver igfxn stopped responding and has successfully recovered." },
        ],
      });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: display driver updated to known-bad 31.0.101.5333`);
      const p = escalate(employee, "P3", "Medium", "High");
      return {
        data: { employeeId: employee.id, deviceId: device.id, driverId: driver.id },
        ticket: {
          type: "INC",
          shortDescription: `External monitors black on ${device.hostname} after driver update`,
          description: `${employee.displayName}'s two external monitors on their USB-C dock stopped working this morning; the laptop screen flickers every few minutes. The laptop installed a graphics driver update overnight. Other docks on the floor work with other laptops.`,
          category: "Hardware",
          subcategory: "Display",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `Both my monitors are just black since this morning. I tried another cable and another dock. My laptop screen keeps flickering too.`,
          resolutionCheck: `driver_ok:${driver.id}`,
        },
      };
    },
  },
  {
    id: "webcam_code10",
    title: "Webcam not working (Code 10)",
    category: "Hardware",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 5,
    consoles: ["Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "The Integrated Webcam's driver install is damaged, so the device can't start (Code 10). Disabling/enabling doesn't help; it needs uninstalling and redetecting.",
    resolutionPaths: ["Remote Desktop > Device Manager > Integrated Webcam > Uninstall device, then Scan for hardware changes", "PowerShell: pnputil /remove-device \"<instance id>\" then pnputil /scan-devices"],
    async create(ctx) {
      const target = await pickDevice(ctx, { deviceType: "WINDOWS_LAPTOP" });
      if (!target) return null;
      const { device, employee } = target;
      await ensureDrivers(device.id, ctx.tx);
      const cam = await ctx.tx.deviceDriver.findFirst({ where: { deviceId: device.id, deviceClass: "Camera", installed: true, enabled: true, problemCode: 0 } });
      if (!cam) return null;
      await ctx.tx.deviceDriver.update({ where: { id: cam.id }, data: { problemCode: 10 } });
      await ctx.tx.eventLogEntry.create({ data: { deviceId: device.id, timestamp: new Date(ctx.now.getTime() - 30 * 60_000), level: "Error", source: "Microsoft-Windows-Kernel-PnP", eventId: 411, message: `Device ${cam.instanceId} had a problem starting. Problem: 0xA (CM_PROB_FAILED_START). Problem Status: 0xC0000001.` } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: Integrated Webcam fails to start (Code 10)`);
      const p = escalate(employee, "P4", "Low", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id, driverId: cam.id },
        ticket: {
          type: "INC",
          shortDescription: `Camera not detected in Teams on ${device.hostname}`,
          description: `${employee.displayName} says Teams shows "We can't find a camera" on ${device.hostname}. The privacy shutter is open, and the Camera app says no camera is attached. It worked last week.`,
          category: "Hardware",
          subcategory: "Webcam",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `Teams can't find my camera and the Camera app says there isn't one. The shutter's open — I checked twice.`,
          resolutionCheck: `driver_ok:${cam.id}`,
        },
      };
    },
  },
  {
    id: "usb_storage_blocked",
    title: "USB storage blocked by a leftover registry setting",
    category: "Windows",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 4,
    consoles: ["Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "A hardening script set HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR\\Start to 4 (disabled), so the USB Mass Storage driver never loads (Code 39). Security approved an exception for this user.",
    resolutionPaths: ["Remote Desktop > Registry Editor: set USBSTOR Start to 3", "reg add HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start /t REG_DWORD /d 3 /f", "Set-ItemProperty -Path HKLM:\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR -Name Start -Value 3"],
    async create(ctx) {
      const target = await pickDevice(ctx, { deviceType: "WINDOWS_LAPTOP", registryValues: { none: { path: USBSTOR_PATH, name: "Start" } } });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.registryValue.create({ data: { deviceId: device.id, path: USBSTOR_PATH, name: "Start", type: "REG_DWORD", data: "4" } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: USBSTOR Start set to 4 by a hardening script`);
      const p = escalate(employee, "P3", "Low", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "REQ",
          shortDescription: `Approved exception: enable USB storage on ${device.hostname}`,
          description: `${employee.displayName} audits inventory-scanner memory cards using the laptop's built-in SD card reader. Since last month's hardening script ran, inserted cards don't appear in File Explorer. IT Security approved a USB-storage exception for ${device.hostname} (SEC-EXC-2291). Re-enable USB mass storage on this device only — don't change Group Policy.`,
          category: "Windows",
          subcategory: "Device Configuration",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "SELF_SERVICE_PORTAL",
          employeeVoiceComment: `The SD card reader doesn't do anything since that security update. Security signed off on my exception — ticket SEC-EXC-2291.`,
          resolutionCheck: `usb_storage_enabled:${device.id}`,
        },
      };
    },
  },
  {
    id: "spooler_disabled",
    title: "Print Spooler disabled (PrintNightmare mitigation left on)",
    category: "Printing",
    tier: "INTERMEDIATE",
    multiStep: true,
    quick: false,
    weight: 4,
    consoles: ["Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "A PrintNightmare mitigation set the Print Spooler's startup type to Disabled and stopped it. Starting it fails (error 1058) until the startup type is changed back.",
    resolutionPaths: ["Remote Desktop > Services: set Print Spooler's startup type to Automatic, then Start", "Set-Service -Name Spooler -StartupType Automatic; Start-Service Spooler", "Registry Editor: Services\\Spooler\\Start = 2, then start the service"],
    async create(ctx) {
      const target = await pickDevice(ctx, { services: { some: { serviceName: "Spooler", status: "Running", startType: { not: "Disabled" } } } });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.deviceService.update({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "Spooler" } }, data: { status: "Stopped", startType: "Disabled" } });
      await ctx.tx.eventLogEntry.create({ data: { deviceId: device.id, timestamp: new Date(ctx.now.getTime() - 3 * 3_600_000), level: "Information", source: "Service Control Manager", eventId: 7040, message: "The start type of the Print Spooler service was changed from auto start to disabled." } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: Print Spooler disabled by mitigation script`);
      const p = escalate(employee, "P3", "Medium", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `Can't print from ${device.hostname} — no printers listed`,
          description: `${employee.displayName} can't print anything from ${device.hostname}; every app's print dialog shows no printers. Colleagues print to the same printers fine. A security mitigation script ran on some machines overnight.`,
          category: "Printing",
          subcategory: "Print Spooler",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `All my printers vanished. Restarting didn't bring them back.`,
          resolutionCheck: `service_running:${device.id}:Spooler&&service_not_disabled:${device.id}:Spooler`,
        },
      };
    },
  },
  {
    id: "new_hire_onboarding",
    title: "New-hire onboarding request",
    category: "Onboarding and Offboarding",
    tier: "ADVANCED",
    multiStep: true,
    quick: false,
    weight: 4,
    consoles: ["Employee Directory", "Active Directory Users and Computers", "Asset Management", "Microsoft Intune Admin Center"],
    rootCause: "Not a fault: HR has a new starter who needs an AD account in the department OU, the department group, a license, a laptop, and that laptop enrolled.",
    resolutionPaths: ["Employee Directory > Onboard new hire (guided: every step at once)", "By hand: New Employee → ADUC group membership → Entra license → Asset Management check-out → Admin Control Panel enroll"],
    async create(ctx) {
      const depts = (await ctx.tx.department.findMany({ orderBy: { name: "asc" } })).filter((dep) => !ctx.busy.has(dep.id));
      const groups = new Set((await ctx.tx.securityGroup.findMany({ select: { name: true } })).map((g) => g.name));
      const eligible = depts.filter((dep) => groups.has(departmentGroupName(dep.name)));
      const laptops = await ctx.tx.asset.count({ where: { category: "LAPTOP", status: "IN_STORAGE" } });
      const license = await ctx.tx.license.findFirst({ where: { skuName: "Microsoft 365 E3" } });
      if (!eligible.length || !laptops || !license) return null;
      // A new hire raises the headcount; capacity follows it (licenseInventory.ts).
      const dept = ctx.rng.pick(eligible);
      const manager = await pickEmployee(ctx, { departmentId: dept.id, adEnabled: true });
      if (!manager) return null;
      const FIRST = ["Priya", "Marcus", "Elena", "Tomasz", "Aisha", "Daniel", "Mei", "Oluwaseun", "Sofia", "Rafael", "Hannah", "Kenji"];
      const LAST = ["Okafor", "Lindqvist", "Ramirez", "Nakamura", "Brennan", "Haddad", "Kowalski", "Mensah", "Duarte", "Fitzgerald", "Iyer", "Volkov"];
      let firstName = "", lastName = "";
      for (let i = 0; i < 20; i++) {
        firstName = ctx.rng.pick(FIRST);
        lastName = ctx.rng.pick(LAST);
        const username = `${firstName[0]}${lastName}`.toLowerCase();
        if (!(await ctx.tx.employee.findFirst({ where: { OR: [{ username }, { firstName, lastName }] } }))) break;
        firstName = "";
      }
      if (!firstName) return null;
      const title = ctx.rng.pick(["Analyst", "Coordinator", "Specialist", "Administrator"]);
      const start = new Date(ctx.now.getTime() + 3 * 86_400_000).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
      return {
        data: { employeeId: manager.id, departmentId: dept.id },
        ticket: {
          type: "REQ",
          shortDescription: `Onboarding: ${firstName} ${lastName}, ${dept.name} ${title}, starts ${start}`,
          description: `HR onboarding request. New hire: ${firstName} ${lastName}, job title "${dept.name} ${title}", department ${dept.name}, reporting to ${manager.displayName}. Start date ${start}. Needs: AD account in OU=${dept.name} and the ${departmentGroupName(dept.name)} group, a ${license.skuName} license, and a laptop from storage checked out to them and enrolled in Intune (domain-joined) before day one.`,
          category: "Onboarding and Offboarding",
          subcategory: "New Hire",
          priority: "P3",
          impact: "Low",
          urgency: "Medium",
          requestingEmployeeId: manager.id,
          source: "SELF_SERVICE_PORTAL",
          employeeVoiceComment: `${firstName} starts ${start}. Could everything be ready for their first morning — account, email and a laptop? Thanks!`,
          resolutionCheck: `onboarded:${firstName}:${lastName}:${dept.id}:${license.id}:${ctx.now.getTime()}`,
        },
      };
    },
  },
  {
    id: "compromised_account",
    title: "Suspicious sign-in — possible compromised account",
    category: "Security",
    tier: "INTERMEDIATE",
    multiStep: true,
    quick: false,
    weight: 5,
    consoles: ["Microsoft Entra Admin Center", "Active Directory Users and Computers", "Employee Directory"],
    rootCause: "The user's password was phished: after a burst of failed attempts, a sign-in succeeded from an unfamiliar country. The attacker holds a valid session.",
    resolutionPaths: ["Reset the password (ADUC/Employee Directory) AND Revoke sessions (Entra > Users > Revoke sessions) — either alone leaves the attacker in"],
    async create(ctx) {
      const employee = await pickEmployee(ctx, { adEnabled: true, adLockedOut: false, entraEnabled: true, entraSignInBlocked: false, adPasswordLastSet: { lt: ctx.now } });
      if (!employee) return null;
      const since = ctx.now.getTime();
      const ip = `185.220.${ctx.rng.int(100, 250)}.${ctx.rng.int(2, 250)}`;
      const location = ctx.rng.pick(["Lagos, NG", "Bucharest, RO", "Hanoi, VN", "Minsk, BY"]);
      for (let i = 0; i < 4; i++) {
        await ctx.tx.signInLog.create({ data: { employeeId: employee.id, timestamp: new Date(since - (40 - i * 3) * 60_000), application: "Microsoft 365", ipAddress: ip, location, result: "Failure", failureReason: "Invalid username or password (AADSTS50126)" } });
      }
      await ctx.tx.signInLog.create({ data: { employeeId: employee.id, timestamp: new Date(since - 25 * 60_000), application: "Microsoft 365", ipAddress: ip, location, result: "Success", mfaUsed: false } });
      await audit(ctx, "SIMULATED_FAULT", "Employee", employee.id, `${employee.username}: suspicious successful sign-in from ${location} (${ip})`);
      const p = escalate(employee, "P2", "High", "High");
      return {
        data: { employeeId: employee.id },
        ticket: {
          type: "INC",
          shortDescription: `Suspicious sign-in for ${employee.displayName} from ${location}`,
          description: `Identity Protection flagged a successful sign-in to Microsoft 365 for ${employee.displayName} (${employee.username}) from ${location} (${ip}), following four failed attempts from the same address. ${employee.displayName} is in the office today and says they clicked a "shared document" link in an email yesterday. Contain the account.`,
          category: "Security",
          subcategory: "Compromised Account",
          ...p,
          requestingEmployeeId: employee.id,
          source: "MONITORING_ALERT",
          employeeVoiceComment: `I got an email saying someone signed in as me from ${location}?! I did open a weird document link yesterday... what do I do?`,
          monitoringNote: `Risky sign-in: ${employee.username} from ${ip} (${location}), no MFA, after 4 failures.`,
          resolutionCheck: `password_reset:${employee.id}:${since}&&sessions_revoked:${employee.id}:${since}`,
        },
      };
    },
  },
  {
    id: "entra_device_disabled",
    title: "Entra device object disabled",
    category: "Entra ID",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 4,
    consoles: ["Microsoft Entra Admin Center", "Microsoft Intune Admin Center"],
    rootCause: "A stale-device cleanup script disabled the wrong device object in Entra ID, so Conditional Access no longer sees the PC as a compliant, registered device.",
    resolutionPaths: ["Entra Admin Center > Devices > enable the device object (then What If shows Success)"],
    async create(ctx) {
      const target = await pickDevice(ctx, {
        entraDeviceEnabled: true,
        complianceStatus: "COMPLIANT",
        intuneEnrolled: true,
        assignedEmployee: { employmentStatus: "ACTIVE", groupMemberships: { some: { group: { name: { in: ["Dept-Operations", "Dept-Transportation"] } } } } },
      });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.device.update({ where: { id: device.id }, data: { entraDeviceEnabled: false } });
      // The app's name in this database (it was renamed in the rebrand; older databases keep the former name).
      const dispatch = await lobAppName(ctx.tx, DISPATCH_APP);
      await ctx.tx.signInLog.create({ data: { employeeId: employee.id, application: dispatch, ipAddress: device.ipAddress ?? "10.20.0.10", location: `${org().shortName} HQ`, result: "Failure", failureReason: `Device ${device.hostname} is disabled in Entra ID — Conditional Access requires a compliant device (AADSTS135011)` } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: Entra device object disabled`);
      const p = escalate(employee, "P2", "Medium", "High");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `${dispatch} says ${device.hostname} isn't allowed`,
          description: `${employee.displayName} can no longer open ${dispatch} on ${device.hostname}: "Your device is disabled. Contact your administrator." Other apps still work and Intune reports the device compliant. Restore access.`,
          category: "Entra ID",
          subcategory: "Device Registration",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `Dispatch won't let me in from my ${kind(device)} — it says my device is disabled. I need it for the morning schedule.`,
          resolutionCheck: `entra_device_enabled:${device.id}`,
        },
      };
    },
  },
  {
    id: "password_reset",
    title: "Forgotten password",
    category: "Account Management",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 12,
    consoles: ["Active Directory Users and Computers", "Employee Directory"],
    rootCause: "The employee forgot their password and needs an administrator reset.",
    resolutionPaths: ["ADUC/Employee Directory > Reset password"],
    async create(ctx) {
      const employee = await pickEmployee(ctx, { adEnabled: true, adLockedOut: false, adPasswordLastSet: { lt: ctx.now } });
      if (!employee) return null;
      const since = ctx.now.getTime();
      await ctx.tx.employee.update({ where: { id: employee.id }, data: { adBadPasswordCount: 2 } });
      const p = escalate(employee, "P3", "Low", "Medium");
      return {
        data: { employeeId: employee.id },
        ticket: {
          type: "REQ",
          shortDescription: `Password reset for ${employee.displayName}`,
          description: `${employee.displayName} (${employee.username}) forgot their domain password after returning from a long weekend. Identity verified by callback to extension ${employee.phoneExtension}. Reset the AD password (the employee will change it at next logon).`,
          category: "Account Management",
          subcategory: "Password Reset",
          ...p,
          requestingEmployeeId: employee.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `I've completely blanked on my password. I haven't locked myself out yet — can you reset it for me?`,
          resolutionCheck: `password_reset:${employee.id}:${since}`,
        },
      };
    },
  },
  {
    id: "account_disabled_return",
    title: "Account still disabled after leave",
    category: "Account Management",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 6,
    consoles: ["Active Directory Users and Computers", "Employee Directory", "Windows PowerShell"],
    rootCause: "The AD account was disabled for the employee's leave and never re-enabled.",
    resolutionPaths: ["ADUC/Employee Directory > Enable account", "PowerShell: Enable-ADAccount"],
    async create(ctx) {
      const employee = await pickEmployee(ctx, { adEnabled: true, adLockedOut: false });
      if (!employee) return null;
      await ctx.tx.employee.update({ where: { id: employee.id }, data: { adEnabled: false, entraEnabled: false } });
      await audit(ctx, "SIMULATED_FAULT", "Employee", employee.id, `${employee.username} AD account left disabled after leave`);
      const p = escalate(employee, "P2", "Low", "High");
      return {
        data: { employeeId: employee.id },
        ticket: {
          type: "INC",
          shortDescription: `${employee.displayName} cannot sign in — account disabled`,
          description: `${employee.displayName} (${employee.username}) returned from extended leave and cannot sign in to any system. The AD account was disabled during the leave and was not re-enabled on return. HR confirms they are active again.`,
          category: "Account Management",
          subcategory: "Disabled Account",
          ...p,
          requestingEmployeeId: employee.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `I just came back from leave and I can't log into my computer at all — it says my account is disabled.`,
          resolutionCheck: `account_unlocked:${employee.id}`,
        },
      };
    },
  },
  {
    id: "entra_signin_blocked",
    title: "Entra sign-in blocked (false positive)",
    category: "Identity",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 7,
    consoles: ["Microsoft Entra Admin Center", "Employee Directory"],
    rootCause: "A risky sign-in alert blocked Entra sign-in; Security has confirmed it was a false positive.",
    resolutionPaths: ["Employee Directory / Entra > Unblock sign-in"],
    async create(ctx) {
      const employee = await pickEmployee(ctx, { adEnabled: true, entraEnabled: true, entraSynced: true, entraSignInBlocked: false });
      if (!employee) return null;
      await ctx.tx.employee.update({ where: { id: employee.id }, data: { entraSignInBlocked: true } });
      await ctx.tx.signInLog.create({
        data: { employeeId: employee.id, application: "Office 365 Exchange Online", ipAddress: "203.0.113.77", location: "Lisbon, Portugal", result: "Failure", failureReason: "Sign-in blocked by Conditional Access", mfaUsed: true },
      });
      await audit(ctx, "SIMULATED_FAULT", "Employee", employee.id, `${employee.username} sign-in blocked after risky sign-in alert`);
      const p = escalate(employee, "P2", "Low", "High");
      return {
        data: { employeeId: employee.id },
        ticket: {
          type: "INC",
          shortDescription: `${employee.displayName} blocked from Microsoft 365 sign-in`,
          description: `${employee.displayName} (${employee.username}) is travelling for a conference and was blocked from signing in to Microsoft 365 after a risky sign-in alert from Lisbon, Portugal. IT Security reviewed the sign-in logs and confirmed it was the employee (MFA was completed). Remove the sign-in block in Entra ID.`,
          category: "Identity",
          subcategory: "Conditional Access",
          ...p,
          requestingEmployeeId: employee.id,
          source: "EMAIL",
          employeeVoiceComment: `I'm at the industry conference in Lisbon and Outlook says my sign-in was blocked. Security already called me to confirm it was me — can you turn it back on?`,
          resolutionCheck: `entra_signin_allowed:${employee.id}`,
        },
      };
    },
  },
  {
    id: "print_spooler_stopped",
    title: "Print Spooler service stopped",
    category: "Printers",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 9,
    consoles: ["Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "The Print Spooler service on the workstation stopped after a Windows Update.",
    resolutionPaths: ["Remote Desktop > Services > Start Print Spooler", "PowerShell (connected): Start-Service Spooler"],
    async create(ctx) {
      for (let i = 0; i < 6; i++) {
        const target = await pickDevice(ctx);
        if (!target) return null;
        const { device, employee } = target;
        if (!(await stopService(ctx, device.id, "Spooler"))) continue;
        await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: Print Spooler stopped`);
        const p = escalate(employee, "P3", "Medium", "Medium");
        return {
          data: { employeeId: employee.id, deviceId: device.id },
          ticket: {
            type: "INC",
            shortDescription: `Nothing will print from ${device.hostname}`,
            description: `${employee.displayName} reports nothing will print from ${device.hostname}. Jobs never reach the printer; the Print Spooler service on the workstation appears to have stopped, possibly after a Windows Update.`,
            category: "Printers",
            subcategory: "Spooler",
            ...p,
            requestingEmployeeId: employee.id,
            affectedDeviceId: device.id,
            source: ctx.rng.pick(SOURCES),
            employeeVoiceComment: `Nothing I send to the printer is coming out. Can someone take a look at my machine (${device.hostname})?`,
            resolutionCheck: `service_running:${device.id}:Spooler`,
          },
        };
      }
      return null;
    },
  },
  {
    id: "printer_offline",
    title: "Network printer offline",
    category: "Printers",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 7,
    consoles: ["Printer Management"],
    rootCause: "The printer dropped offline on the print server.",
    resolutionPaths: ["Printer Management > Set Online (and restart the spooler if needed)"],
    async create(ctx) {
      const printers = (await ctx.tx.printer.findMany({ where: { status: "Online", spoolerRunning: true }, orderBy: { name: "asc" } })).filter((p) => !ctx.busy.has(p.id));
      if (!printers.length) return null;
      const printer = ctx.rng.pick(printers);
      const requester = await pickEmployee(ctx);
      if (!requester) return null;
      await ctx.tx.printer.update({ where: { id: printer.id }, data: { status: "Offline" } });
      await audit(ctx, "SIMULATED_FAULT", "Printer", printer.id, `${printer.name} went offline`);
      return {
        data: { employeeId: requester.id, printerId: printer.id },
        ticket: {
          type: "INC",
          shortDescription: `${printer.name} is offline`,
          description: `${printer.name} (${printer.model}, ${printer.ipAddress}) in ${printer.location} is showing Offline and cannot be reached from any workstation. Multiple employees nearby are affected.`,
          category: "Printers",
          subcategory: "Connectivity",
          priority: "P3",
          impact: "Medium",
          urgency: "Medium",
          requestingEmployeeId: requester.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `The printer in ${printer.location} (${printer.name}) isn't working for anyone over here, it just shows offline.`,
          resolutionCheck: `printer_online:${printer.id}`,
        },
      };
    },
  },
  {
    id: "software_install",
    title: "Software installation request",
    category: "Software",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 12,
    consoles: ["Microsoft Intune Admin Center"],
    rootCause: "The requested catalog application isn't installed on the employee's computer yet.",
    resolutionPaths: ["Intune > Devices > (device) > Deploy app > (the requested app)"],
    async create(ctx) {
      const target = await pickSoftwareTarget(ctx, (a) => !a.requiredLicenseSku && !a.requiredGroupName);
      if (!target) return null;
      const { device, employee, app } = target;
      const p = escalate(employee, "P4", "Low", "Low");
      return {
        data: { employeeId: employee.id, deviceId: device.id, appId: app.id },
        ticket: {
          type: "REQ",
          shortDescription: `${employee.displayName} requests ${app.name} on ${device.hostname}`,
          description: softwareDescription(employee, device, app, "None required (free catalog app)"),
          category: "Software",
          subcategory: "Installation",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "SELF_SERVICE_PORTAL",
          employeeVoiceComment: `Could you install ${app.name} on my ${kind(device)} (${device.hostname})? I need it for my work this week. Thanks!`,
          resolutionCheck: `software_installed:${device.id}:${app.id}`,
        },
      };
    },
  },
  {
    id: "share_access_read",
    title: "Shared drive Read access request",
    category: "File Services",
    tier: "BASIC",
    multiStep: false,
    quick: true,
    weight: 9,
    consoles: ["Active Directory Users and Computers", "Network Administration > File Shares", "Windows PowerShell"],
    rootCause: "The employee isn't in any group that grants Read on the share.",
    resolutionPaths: ["Add the employee to the share's FS-<Share>-Read group (ADUC Groups or Add-ADGroupMember)", "Any other group that grants exactly Read on the share, e.g. a nested read group"],
    async create(ctx) {
      const req = await pickShareRequest(ctx, "READ");
      if (!req) return null;
      const { employee, share, current } = req;
      const p = escalate(employee, "P4", "Low", "Low");
      return {
        data: { employeeId: employee.id, shareId: share.id, level: "READ" },
        ticket: {
          type: "REQ",
          shortDescription: `${employee.displayName} needs Read access to ${share.uncPath}`,
          description: await shareRequestDescription(ctx.tx, employee, share, "READ", current, "Approved by the share owner. Grant the narrowest access that satisfies the request."),
          category: "File Services",
          subcategory: "Permissions",
          ...p,
          requestingEmployeeId: employee.id,
          source: "SELF_SERVICE_PORTAL",
          employeeVoiceComment: `I need to open some files on the ${share.name} drive (${share.uncPath}) — just to read them. I get "Access is denied" right now.`,
          resolutionCheck: `share_access:${employee.id}:${share.id}:READ`,
        },
      };
    },
  },

  // ── INTERMEDIATE ────────────────────────────────────────────────────────────────
  {
    id: "device_offline",
    title: "Workstation network adapters disabled",
    category: "Networking",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 10,
    consoles: ["Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "Both network adapters on the device are disabled.",
    resolutionPaths: ["Remote Desktop > Network Connections > Enable adapter", "PowerShell (connected): Enable-NetAdapter"],
    async create(ctx) {
      const target = await pickDevice(ctx);
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.device.update({ where: { id: device.id }, data: { ethernetEnabled: false, wifiEnabled: false, onlineStatus: "OFFLINE" } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: network adapters disabled`);
      const p = escalate(employee, "P2", "Medium", "High");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `${device.hostname} will not connect to the network`,
          description: `${employee.displayName}'s ${kind(device)} (${device.hostname}) will not connect to the network. Ethernet reports "Network cable unplugged" and Wi-Fi is unavailable. Both adapters appear to be disabled.`,
          category: "Networking",
          subcategory: "Connectivity",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `My ${kind(device)} (${device.hostname}) suddenly can't get online — no internet, no shared drives. I restarted it twice already.`,
          resolutionCheck: `device_online:${device.id}`,
        },
      };
    },
  },
  {
    id: "dns_misconfigured",
    title: "Non-corporate DNS servers",
    category: "Networking",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 9,
    consoles: ["Remote Desktop Connection", "Windows PowerShell / CMD (ipconfig, nslookup)"],
    rootCause: "The device's DNS servers were changed to public resolvers, so internal names don't resolve.",
    resolutionPaths: ["Remote Desktop > Network Connections > set DNS to 10.10.1.10, 10.10.1.11"],
    async create(ctx) {
      const target = await pickDevice(ctx, { dnsServers: CORPORATE_DNS });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.device.update({ where: { id: device.id }, data: { dnsServers: BAD_DNS } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: DNS servers changed to ${BAD_DNS}`);
      const p = escalate(employee, "P3", "Medium", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `${device.hostname} cannot reach internal resources`,
          description: `${device.hostname} can reach the internet but cannot resolve internal hostnames like ${srv("FS01")}. ipconfig /all shows public DNS servers instead of the corporate DNS servers.`,
          category: "Networking",
          subcategory: "DNS",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `I can browse the internet fine but I can't get to any internal sites or shared drives from ${device.hostname}.`,
          resolutionCheck: `dns_correct:${device.id}`,
        },
      };
    },
  },
  {
    id: "device_noncompliant",
    title: "Device noncompliant in Intune",
    category: "Intune",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 9,
    consoles: ["Microsoft Intune Admin Center", "Remote Desktop Connection"],
    rootCause: "A required security control (BitLocker, Defender, or Firewall) is off, failing the compliance policy.",
    resolutionPaths: ["Fix the failing control (Enable BitLocker / start WinDefend or MpsSvc), then Sync the device in Intune"],
    async create(ctx) {
      const target = await pickDevice(ctx, { complianceStatus: "COMPLIANT", encryptionEnabled: true, intuneEnrolled: true });
      if (!target) return null;
      const { device, employee } = target;
      const fault = ctx.rng.pick(["encryption", "defender", "firewall"] as const);
      if (fault === "encryption") await ctx.tx.device.update({ where: { id: device.id }, data: { encryptionEnabled: false } });
      else if (!(await stopService(ctx, device.id, fault === "defender" ? "WinDefend" : "MpsSvc"))) return null;
      await setCompliance(ctx.tx, device.id);
      const symptom = { encryption: "BitLocker drive encryption is reported disabled", defender: "Microsoft Defender Antivirus (WinDefend) is not running", firewall: "Windows Defender Firewall (MpsSvc) is not running" }[fault];
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: ${symptom}`);
      const p = escalate(employee, "P2", "Medium", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id, fault },
        ticket: {
          type: "INC",
          shortDescription: `${device.hostname} flagged noncompliant in Intune`,
          description: `${device.hostname} is Noncompliant in Intune after its last check-in: ${symptom}, which fails its compliance policy. ${employee.displayName} may lose access to Conditional Access-protected resources until it is fixed and the device checks in again.`,
          category: "Intune",
          subcategory: "Compliance",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "MONITORING_ALERT",
          employeeVoiceComment: `IT messaged me that my ${kind(device)} (${device.hostname}) is noncompliant and I might lose email access. I don't know what changed.`,
          monitoringNote: `Compliance drift detected on ${device.hostname} during scheduled check-in: ${symptom}.`,
          resolutionCheck: `device_compliant:${device.id}`,
        },
      };
    },
  },
  {
    id: "hardware_replacement",
    title: "Failed computer needs a replacement",
    category: "Hardware",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 6,
    consoles: ["IT Asset Management"],
    rootCause: "The employee's only computer failed and was pulled for repair.",
    resolutionPaths: ["Asset Management > check out an IN_STORAGE laptop/desktop to the employee"],
    async create(ctx) {
      const spare = await ctx.tx.asset.count({ where: { status: "IN_STORAGE", category: { in: ["LAPTOP", "DESKTOP"] } } });
      if (spare === 0) return null; // never generate a ticket nobody could fulfill
      const assets = (await ctx.tx.asset.findMany({
        where: { status: "IN_USE", category: { in: ["LAPTOP", "DESKTOP"] }, assignedEmployeeId: { not: null }, assignedEmployee: { employmentStatus: "ACTIVE" } },
        include: { assignedEmployee: true },
        orderBy: { assetTag: "asc" },
      })).filter((a) => a.assignedEmployee && !ctx.busy.has(a.id) && !ctx.busy.has(a.assignedEmployee.id) && !(a.deviceId && ctx.busy.has(a.deviceId)));
      if (!assets.length) return null;
      const asset = ctx.rng.pick(assets);
      const employee = asset.assignedEmployee!;
      const reason = ctx.rng.pick(["will not power on — diagnostics indicate a motherboard failure", "has a cracked screen after being dropped", "suffered liquid damage and will not boot", "has a swollen battery and is unsafe to use"]);
      await ctx.tx.asset.update({ where: { id: asset.id }, data: { status: "IN_REPAIR", notes: `Reported by employee: device ${reason}.` } });
      await ctx.tx.assetMaintenanceEvent.create({ data: { assetId: asset.id, eventType: "Repair", notes: `Pulled from service: ${reason}.`, performedBy: ctx.actor.displayName } });
      const p = escalate(employee, "P2", "Medium", "High");
      const label = asset.category === "LAPTOP" ? "laptop" : "desktop";
      return {
        data: { employeeId: employee.id, assetId: asset.id },
        ticket: {
          type: "REQ",
          shortDescription: `${employee.displayName} needs a replacement ${label}`,
          description: `${employee.displayName}'s ${label} (${asset.assetTag}, ${asset.manufacturer} ${asset.model}) ${reason}. It has been pulled from service for repair; assign a working laptop or desktop from storage.`,
          category: "Hardware",
          subcategory: "Replacement",
          ...p,
          requestingEmployeeId: employee.id,
          affectedAssetId: asset.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `My ${label} ${reason}. I don't have a working machine right now — can I get a loaner today?`,
          resolutionCheck: `asset_assigned:${employee.id}`,
        },
      };
    },
  },
  {
    id: "software_failed_deployment",
    title: "Failed Intune app deployment",
    category: "Software",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 6,
    consoles: ["Microsoft Intune Admin Center"],
    rootCause: "The previous deployment failed with a transient download timeout and was never retried.",
    resolutionPaths: ["Intune > Devices > (device) > Installed apps shows FAILED > Deploy app again"],
    async create(ctx) {
      const target = await pickSoftwareTarget(ctx, (a) => !a.requiredLicenseSku && !a.requiredGroupName);
      if (!target) return null;
      const { device, employee, app } = target;
      const errorMessage = "0x87D300C9: content download timed out (the device went to sleep during the deployment window)";
      await ctx.tx.softwareInstallation.create({ data: { deviceId: device.id, appName: app.name, version: app.version, status: "FAILED", installedAt: null, errorMessage } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: ${app.name} deployment failed (${errorMessage})`);
      const p = escalate(employee, "P3", "Low", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id, appId: app.id },
        ticket: {
          type: "INC",
          shortDescription: `${app.name} failed to install on ${device.hostname}`,
          description: [
            `${employee.displayName} reports ${app.name} never appeared on ${device.hostname}. Intune shows the deployment as Failed:`,
            `  ${errorMessage}`,
            ``,
            `• Application: ${app.name} ${app.version} — available in Intune, no license or approval required`,
            `• Target computer: ${device.hostname}`,
            `• Expected result: the deployment shows Succeeded and the app is in the device's installed apps.`,
          ].join("\n"),
          category: "Software",
          subcategory: "Deployment Failure",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `${app.name} was supposed to be pushed to my computer yesterday but it isn't there.`,
          resolutionCheck: `software_installed:${device.id}:${app.id}`,
        },
      };
    },
  },
  {
    id: "software_license_required",
    title: "Licensed software request (license + deploy)",
    category: "Software",
    tier: "INTERMEDIATE",
    multiStep: true,
    quick: false,
    weight: 6,
    consoles: ["Employee Directory (Licenses)", "Microsoft Intune Admin Center"],
    rootCause: "The application needs a license the employee doesn't hold yet; Intune refuses the deployment until it's assigned.",
    resolutionPaths: ["Employee Directory > (employee) > Licenses > Assign the required SKU, then Intune > Deploy app"],
    async create(ctx) {
      const licensed = await ctx.tx.softwareCatalogApp.findMany({ where: { availableInIntune: true, requiredLicenseSku: { not: null } } });
      const usable: string[] = [];
      for (const app of licensed) {
        const lic = await ctx.tx.license.findUnique({ where: { skuName: app.requiredLicenseSku! } });
        if (lic && (await licenseCount(lic.id, ctx.tx)).available > 0) usable.push(app.name);
      }
      if (!usable.length) return null; // no free seats: the request couldn't be fulfilled
      for (let i = 0; i < 8; i++) {
        const target = await pickSoftwareTarget(ctx, (a) => usable.includes(a.name));
        if (!target) return null;
        const { device, employee, app } = target;
        if (!(await unmetSoftwareRequirement(app, employee.id, ctx.tx))) continue; // already licensed
        const lic = await licenseCount((await ctx.tx.license.findUniqueOrThrow({ where: { skuName: app.requiredLicenseSku! } })).id, ctx.tx);
        const p = escalate(employee, "P3", "Low", "Medium");
        return {
          data: { employeeId: employee.id, deviceId: device.id, appId: app.id, licenseId: lic.id },
          ticket: {
            type: "REQ",
            shortDescription: `${employee.displayName} requests ${app.name} on ${device.hostname}`,
            description: softwareDescription(employee, device, app, `${app.requiredLicenseSku} license required — approved by the employee's manager; ${lic.available} of ${lic.totalSeats} seats available. Assign the license first, then deploy.`),
            category: "Software",
            subcategory: "Installation",
            ...p,
            requestingEmployeeId: employee.id,
            affectedDeviceId: device.id,
            source: "SELF_SERVICE_PORTAL",
            employeeVoiceComment: `My manager approved ${app.name} for me — could you set it up on ${device.hostname}?`,
            resolutionCheck: `software_installed:${device.id}:${app.id}`,
          },
        };
      }
      return null;
    },
  },
  {
    id: "software_approval_group",
    title: "Approval-gated software request (group + deploy)",
    category: "Software",
    tier: "INTERMEDIATE",
    multiStep: true,
    quick: false,
    weight: 6,
    consoles: ["Active Directory Users and Computers (Groups)", "Microsoft Intune Admin Center"],
    rootCause: "The application is approval-gated by a security group the employee isn't in yet.",
    resolutionPaths: ["Add the employee to the app's approval group (ADUC or Add-ADGroupMember), then Intune > Deploy app"],
    async create(ctx) {
      for (let i = 0; i < 8; i++) {
        const target = await pickSoftwareTarget(ctx, (a) => !!a.requiredGroupName && !a.requiredLicenseSku);
        if (!target) return null;
        const { device, employee, app } = target;
        const group = await ctx.tx.securityGroup.findUnique({ where: { name: app.requiredGroupName! } });
        if (!group || !(await unmetSoftwareRequirement(app, employee.id, ctx.tx))) continue;
        const manager = employee.managerId ? await ctx.tx.employee.findUnique({ where: { id: employee.managerId } }) : null;
        const p = escalate(employee, "P3", "Low", "Medium");
        return {
          data: { employeeId: employee.id, deviceId: device.id, appId: app.id, groupId: group.id },
          ticket: {
            type: "REQ",
            shortDescription: `${employee.displayName} requests ${app.name} on ${device.hostname}`,
            description: softwareDescription(employee, device, app, `Approval required via the ${group.name} security group — approved by ${manager?.displayName ?? "the department head"}. Add the employee to ${group.name}, then deploy.`),
            category: "Software",
            subcategory: "Installation",
            ...p,
            requestingEmployeeId: employee.id,
            affectedDeviceId: device.id,
            source: "SELF_SERVICE_PORTAL",
            employeeVoiceComment: `${manager?.displayName ?? "My manager"} signed off on ${app.name} for me. Can you install it on ${device.hostname}?`,
            resolutionCheck: `software_installed:${device.id}:${app.id}`,
          },
        };
      }
      return null;
    },
  },
  {
    id: "share_access_modify",
    title: "Shared drive Modify access request",
    category: "File Services",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 7,
    consoles: ["Active Directory Users and Computers", "Network Administration > File Shares", "Windows PowerShell"],
    rootCause: "The employee has less than Modify on the share — no group they're in grants it.",
    resolutionPaths: ["Add the employee to the share's FS-<Share>-Modify group", "Any group granting exactly Modify on the share"],
    async create(ctx) {
      const req = await pickShareRequest(ctx, "MODIFY");
      if (!req) return null;
      const { employee, share, current } = req;
      const p = escalate(employee, "P3", "Low", "Medium");
      return {
        data: { employeeId: employee.id, shareId: share.id, level: "MODIFY" },
        ticket: {
          type: "REQ",
          shortDescription: `${employee.displayName} needs Modify access to ${share.uncPath}`,
          description: await shareRequestDescription(ctx.tx, employee, share, "MODIFY", current, "Joining a cross-department project; approved by the share owner. Do not grant Full Control."),
          category: "File Services",
          subcategory: "Permissions",
          ...p,
          requestingEmployeeId: employee.id,
          source: "SELF_SERVICE_PORTAL",
          employeeVoiceComment: `I've been added to a project that keeps its working files on ${share.uncPath}. I need to be able to edit and save files there.`,
          resolutionCheck: `share_access:${employee.id}:${share.id}:MODIFY`,
        },
      };
    },
  },
  {
    id: "domain_trust_failure",
    title: "Domain trust relationship failure",
    category: "Active Directory",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 5,
    consoles: ["Microsoft Intune Admin Center"],
    rootCause: "The computer lost its domain membership (secure channel broken).",
    resolutionPaths: ["Intune > Devices > (device) > Join domain"],
    async create(ctx) {
      const target = await pickDevice(ctx, { domainJoined: true });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.device.update({ where: { id: device.id }, data: { domainJoined: false } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: secure channel to the domain broken`);
      const p = escalate(employee, "P2", "Medium", "High");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `Trust relationship failure on ${device.hostname}`,
          description: `${device.hostname} shows "The trust relationship between this workstation and the primary domain failed" when ${employee.displayName} signs in with a domain account. The computer needs to be rejoined to ${org().adDomain}.`,
          category: "Active Directory",
          subcategory: "Domain Trust",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: `My computer says something about a trust relationship failing and won't let me log in.`,
          resolutionCheck: `domain_joined:${device.id}`,
        },
      };
    },
  },
  {
    id: "local_admin_disabled",
    title: "Break-glass local admin disabled",
    category: "Windows",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 4,
    consoles: ["Remote Desktop Connection (Local Users)", "Windows PowerShell"],
    rootCause: "The break-glass 'localadmin' account was disabled during an account cleanup.",
    resolutionPaths: ["Remote Desktop > Local Users > Enable localadmin", "PowerShell (connected): Enable-LocalUser -Name localadmin"],
    async create(ctx) {
      const target = await pickDevice(ctx, { localUsers: { some: { username: "localadmin", enabled: true } } });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.localUser.update({ where: { deviceId_username: { deviceId: device.id, username: "localadmin" } }, data: { enabled: false } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: localadmin disabled`);
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `Local admin account disabled on ${device.hostname}`,
          description: `Field Support can't perform offline maintenance on ${device.hostname}: the break-glass "localadmin" local account was disabled during a routine cleanup pass and now rejects logins. Re-enable it (do not create a new account).`,
          category: "Windows",
          subcategory: "Local Accounts",
          priority: "P3",
          impact: "Medium",
          urgency: "Medium",
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "EMAIL",
          employeeVoiceComment: `Field crew says the local admin login on my machine (${device.hostname}) doesn't work anymore — they need it for maintenance.`,
          resolutionCheck: `local_user_enabled:${device.id}:localadmin`,
        },
      };
    },
  },
  {
    id: "bitlocker_recovery_rotation",
    title: "BitLocker recovery key disclosed — rotate",
    category: "Security",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: false,
    weight: 4,
    consoles: ["Microsoft Intune Admin Center"],
    rootCause: "A firmware update triggered BitLocker recovery; the recovery key was read to the user and must be rotated per policy.",
    resolutionPaths: ["Intune > Devices > (device) > BitLocker > Rotate key"],
    async create(ctx) {
      const target = await pickDevice(ctx, { encryptionEnabled: true, bitlockerRecoveryKey: { not: null } });
      if (!target) return null;
      const { device, employee } = target;
      const suffix = device.bitlockerRecoveryKey!.slice(-6);
      const p = escalate(employee, "P3", "Low", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id, keySuffix: suffix },
        ticket: {
          type: "INC",
          shortDescription: `BitLocker recovery on ${device.hostname} — rotate disclosed key`,
          description: `${device.hostname} prompted for its 48-digit BitLocker recovery key after a firmware update. The service desk read the key (ending …${suffix}) to ${employee.displayName} over the phone and the device booted. Security policy: a disclosed recovery key must be rotated. Rotate the BitLocker recovery key in Intune.`,
          category: "Security",
          subcategory: "BitLocker",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "PHONE",
          employeeVoiceComment: `Thanks for the recovery key earlier, my laptop booted. The person on the phone said someone would need to finish something on your side.`,
          resolutionCheck: `bitlocker_key_rotated:${device.id}:${suffix}`,
        },
      };
    },
  },
  {
    id: "lockout_and_password_reset",
    title: "Locked out and forgot password",
    category: "Account Management",
    tier: "INTERMEDIATE",
    multiStep: true,
    quick: true,
    weight: 6,
    consoles: ["Active Directory Users and Computers", "Employee Directory", "Windows PowerShell"],
    rootCause: "The employee forgot their password and locked the account guessing it — both the lockout and the password need fixing.",
    resolutionPaths: ["Unlock the account AND reset the password (ADUC/Employee Directory or Unlock-ADAccount + reset)"],
    async create(ctx) {
      const employee = await pickEmployee(ctx, { adEnabled: true, adLockedOut: false, adPasswordLastSet: { lt: ctx.now } });
      if (!employee) return null;
      await ctx.tx.employee.update({ where: { id: employee.id }, data: { adLockedOut: true, adBadPasswordCount: 6 } });
      await audit(ctx, "SIMULATED_FAULT", "Employee", employee.id, `${employee.username} locked out after 6 bad password attempts`);
      const p = escalate(employee, "P2", "Low", "High");
      return {
        data: { employeeId: employee.id },
        ticket: {
          type: "INC",
          shortDescription: `${employee.displayName} locked out and forgot password`,
          description: `${employee.displayName} (${employee.username}) forgot their password and locked their account trying to guess it (6 failed attempts). Identity verified via manager callback. Unlock the account and reset the password — unlocking alone won't help, they don't know the password.`,
          category: "Account Management",
          subcategory: "Lockout",
          ...p,
          requestingEmployeeId: employee.id,
          source: "PHONE",
          employeeVoiceComment: `I forgot my password and now it says my account is locked. I really can't remember what I changed it to.`,
          resolutionCheck: `account_unlocked:${employee.id}&&password_reset:${employee.id}:${ctx.now.getTime()}`,
        },
      };
    },
  },

  // ── ADVANCED ────────────────────────────────────────────────────────────────────
  {
    id: "firewall_block_rule",
    title: "Overly broad firewall block rule",
    category: "Network",
    tier: "ADVANCED",
    multiStep: false,
    quick: false,
    weight: 5,
    consoles: ["Remote Desktop Connection (Firewall)", "Windows PowerShell"],
    rootCause: "An inbound block rule added in a security sweep also blocks the billing validator port.",
    resolutionPaths: ["Disable the specific rule (Disable-NetFirewallRule / Remote Desktop firewall rules) — not the firewall service"],
    async create(ctx) {
      const target = await pickDevice(ctx);
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.firewallRule.upsert({
        where: { deviceId_name: { deviceId: device.id, name: FIREWALL_BLOCK_RULE } },
        update: { enabled: true },
        create: { deviceId: device.id, name: FIREWALL_BLOCK_RULE, direction: "Inbound", action: "Block", protocol: "TCP", localPort: "8080", enabled: true },
      });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: firewall rule '${FIREWALL_BLOCK_RULE}' enabled`);
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `Billing client on ${device.hostname} can't reach the validator`,
          description: `The billing client on ${device.hostname} times out connecting to the validator service on TCP 8080. A recent security sweep added broad firewall rules on several machines. Find the rule blocking this traffic and disable only that rule — the firewall itself must stay on.`,
          category: "Network",
          subcategory: "Firewall",
          priority: "P2",
          impact: "Medium",
          urgency: "High",
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "PHONE",
          employeeVoiceComment: `The billing system on ${device.hostname} keeps timing out. It worked last week.`,
          resolutionCheck: `firewall_rule_disabled:${device.id}:${FIREWALL_BLOCK_RULE}`,
        },
      };
    },
  },
  {
    id: "network_multi_fault",
    title: "Offline device with bad DNS (two faults)",
    category: "Networking",
    tier: "ADVANCED",
    multiStep: true,
    quick: false,
    weight: 5,
    consoles: ["Remote Desktop Connection", "Windows PowerShell / CMD"],
    rootCause: "Both network adapters are disabled AND the DNS servers were changed to public resolvers — fixing one still leaves the other.",
    resolutionPaths: ["Enable a network adapter, then correct DNS to 10.10.1.10, 10.10.1.11"],
    async create(ctx) {
      const target = await pickDevice(ctx, { dnsServers: CORPORATE_DNS });
      if (!target) return null;
      const { device, employee } = target;
      await ctx.tx.device.update({ where: { id: device.id }, data: { ethernetEnabled: false, wifiEnabled: false, onlineStatus: "OFFLINE", dnsServers: BAD_DNS } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: adapters disabled and DNS set to ${BAD_DNS}`);
      const p = escalate(employee, "P2", "Medium", "High");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `${device.hostname} offline after "network tweaks"`,
          description: `${employee.displayName} followed an online guide to "speed up the internet" on ${device.hostname}. The device is now completely offline, and the employee mentions they also changed some DNS setting. Restore full connectivity to internal resources.`,
          category: "Networking",
          subcategory: "Connectivity",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "WALK_IN",
          employeeVoiceComment: `I changed a couple of network settings from a YouTube video and now nothing works at all. Sorry!`,
          resolutionCheck: `device_online:${device.id}&&dns_correct:${device.id}`,
        },
      };
    },
  },
  {
    id: "windows_update_stalled",
    title: "Windows Update not installing",
    category: "Windows",
    tier: "INTERMEDIATE",
    multiStep: true,
    quick: false,
    weight: 6,
    consoles: ["Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "The Windows Update service (wuauserv) was stopped, so the device stopped scanning and fell behind on the current cumulative update.",
    resolutionPaths: [
      "Remote Desktop > Services > Start Windows Update, then the remote computer's Settings > Windows Update > Check for updates > Install all > Restart now",
      "PowerShell (connected): Start-Service wuauserv; Install-WindowsUpdate -AcceptAll; Restart-Computer",
    ],
    async create(ctx) {
      const candidates = await ctx.tx.device.findMany({ where: { retired: false, updatesPausedUntil: null, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, select: { id: true } });
      const behind = [];
      for (const c of candidates) if ((await missingRequiredUpdates(c.id, ctx.tx)).missing.length) behind.push(c.id);
      const target = await pickDevice(ctx, { id: { in: behind } });
      if (!target) return null;
      const { device, employee } = target;
      if (!(await stopService(ctx, device.id, "wuauserv"))) return null;
      const lastCheck = new Date(ctx.now.getTime() - 41 * 86_400_000);
      await ctx.tx.device.update({ where: { id: device.id }, data: { lastUpdateCheck: lastCheck } });
      await ctx.tx.eventLogEntry.create({ data: { deviceId: device.id, level: "Error", source: "Microsoft-Windows-WindowsUpdateClient", eventId: 20, message: "Installation Failure: Windows failed to install updates with error 0x80070422 (the Windows Update service is not running)." } });
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: wuauserv stopped; no successful update scan in 41 days`);
      const p = escalate(employee, "P3", "Medium", "Medium");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `Windows Update failing on ${device.hostname} (0x80070422)`,
          description: `Patch reporting shows ${device.hostname} hasn't completed an update scan in over a month and is missing the current cumulative update. ${employee.displayName} reports Windows Update shows error 0x80070422 whenever they click "Check for updates". Get the device fully patched.`,
          category: "Windows",
          subcategory: "Windows Update",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "MONITORING_ALERT",
          employeeVoiceComment: `Windows Update on my ${kind(device)} just says "There were problems installing updates" with some code 0x80070422. It's been like that for weeks.`,
          monitoringNote: `Patch compliance: ${device.hostname} last scanned ${lastCheck.toLocaleDateString()}; missing the current cumulative update.`,
          resolutionCheck: `updates_installed:${device.id}`,
        },
      };
    },
  },
  {
    id: "compliance_multi_fault",
    title: "Noncompliant device with two failing controls",
    category: "Intune",
    tier: "ADVANCED",
    multiStep: true,
    quick: false,
    weight: 4,
    consoles: ["Microsoft Intune Admin Center", "Remote Desktop Connection", "Windows PowerShell"],
    rootCause: "BitLocker is off AND Microsoft Defender Antivirus is stopped; compliance only returns after both are fixed and the device syncs.",
    resolutionPaths: ["Enable BitLocker, start WinDefend, then Sync in Intune"],
    async create(ctx) {
      const target = await pickDevice(ctx, { complianceStatus: "COMPLIANT", encryptionEnabled: true, intuneEnrolled: true });
      if (!target) return null;
      const { device, employee } = target;
      if (!(await stopService(ctx, device.id, "WinDefend"))) return null;
      await ctx.tx.device.update({ where: { id: device.id }, data: { encryptionEnabled: false } });
      await setCompliance(ctx.tx, device.id);
      await audit(ctx, "SIMULATED_FAULT", "Device", device.id, `${device.hostname}: BitLocker off and WinDefend stopped`);
      const p = escalate(employee, "P2", "Medium", "High");
      return {
        data: { employeeId: employee.id, deviceId: device.id },
        ticket: {
          type: "INC",
          shortDescription: `${device.hostname} noncompliant — multiple security controls failing`,
          description: `Intune reports ${device.hostname} Noncompliant after a technician troubleshooting session left it in a bad state. The compliance report lists more than one failing setting. Restore every required control and confirm compliance.`,
          category: "Intune",
          subcategory: "Compliance",
          ...p,
          requestingEmployeeId: employee.id,
          affectedDeviceId: device.id,
          source: "MONITORING_ALERT",
          employeeVoiceComment: `I got another noncompliance email about ${device.hostname}. Someone worked on it last week.`,
          monitoringNote: `Compliance drift on ${device.hostname}: multiple security controls failing.`,
          resolutionCheck: `service_running:${device.id}:WinDefend&&device_compliant:${device.id}`,
        },
      };
    },
  },
  {
    id: "share_access_denied",
    title: "Explicit deny blocking share access",
    category: "File Services",
    tier: "ADVANCED",
    multiStep: false,
    quick: false,
    weight: 4,
    consoles: ["Network Administration > File Shares (Effective access)", "Active Directory Users and Computers"],
    rootCause: `The employee is still in ${DENY_GROUP} from their contractor period; its NTFS DENY entry overrides the access their department group grants.`,
    resolutionPaths: [`Remove the employee from ${DENY_GROUP} (adding more groups cannot override a deny)`],
    async create(ctx) {
      const deny = await ctx.tx.securityGroup.findUnique({ where: { name: DENY_GROUP } });
      if (!deny) return null;
      const shares = await ctx.tx.fileShare.findMany({ where: { ntfsPermissions: { some: { groupId: deny.id, type: "DENY" } } }, orderBy: { name: "asc" } });
      for (let i = 0; i < 20 && shares.length; i++) {
        const share = ctx.rng.pick(shares);
        const modifyGroup = await approvedGroupFor(share.id, "MODIFY", ctx.tx);
        const nested = modifyGroup ? await ctx.tx.nestedGroupMembership.findFirst({ where: { parentGroupId: modifyGroup.id } }) : null;
        if (!nested) continue;
        const employee = await pickEmployee(ctx, { adEnabled: true, groupMemberships: { some: { groupId: nested.childGroupId }, none: { groupId: deny.id } } });
        if (!employee) continue;
        const before = await effectiveShareAccess(employee.id, share.id, ctx.tx);
        if (before.level !== "MODIFY") continue;
        await ctx.tx.groupMembership.create({ data: { employeeId: employee.id, groupId: deny.id } });
        await audit(ctx, "SIMULATED_FAULT", "SecurityGroup", deny.id, `${employee.username} left in ${DENY_GROUP}`);
        const p = escalate(employee, "P3", "Medium", "Medium");
        return {
          data: { employeeId: employee.id, shareId: share.id, level: "MODIFY", denyGroupId: deny.id },
          ticket: {
            type: "INC",
            shortDescription: `${employee.displayName} gets "Access is denied" on ${share.uncPath}`,
            description: await shareRequestDescription(
              ctx.tx,
              employee,
              share,
              "MODIFY",
              "NONE",
              `${employee.displayName} converted from a contractor to a full-time ${employee.jobTitle} last month and should have the same Modify access as the rest of the department, but every attempt to open ${share.uncPath} returns "Access is denied". Their department group membership looks correct.`
            ),
            category: "File Services",
            subcategory: "Permissions",
            ...p,
            requestingEmployeeId: employee.id,
            source: ctx.rng.pick(SOURCES),
            employeeVoiceComment: `Everyone else on my team can open ${share.uncPath} but I get "Access is denied". I'm in the same department now.`,
            resolutionCheck: `share_access:${employee.id}:${share.id}:MODIFY`,
          },
        };
      }
      return null;
    },
  },
];

SCENARIOS.push(...EXPANDED_SCENARIOS, ...HARDWARE_SCENARIOS, ...SHARE_SCENARIOS);

/** Generated only by the incident and mistake engines, never at random. */
const INTERNAL_SCENARIOS: ScenarioDefinition[] = [...INCIDENT_SCENARIOS, ...SECONDARY_SCENARIOS];

export function getScenario(id: string | null | undefined): ScenarioDefinition | undefined {
  return SCENARIOS.find((s) => s.id === id) ?? INTERNAL_SCENARIOS.find((s) => s.id === id);
}

/** Best-effort mapping from a pre-registry ticket's check to its scenario definition
 * (used by the ticket-integrity migration). */
export function scenarioForCheck(resolutionCheck: string, subcategory?: string | null): ScenarioDefinition | undefined {
  const kinds = resolutionCheck.split("&&").map((p) => p.split(":")[0]);
  const k = kinds.join("+");
  const map: Record<string, string> = {
    account_unlocked: subcategory === "Disabled Account" ? "account_disabled_return" : "account_lockout",
    "account_unlocked+password_reset": "lockout_and_password_reset",
    password_reset: "password_reset",
    entra_signin_allowed: "entra_signin_blocked",
    device_online: "device_offline",
    "device_online+dns_correct": "network_multi_fault",
    dns_correct: "dns_misconfigured",
    service_running: "print_spooler_stopped",
    "service_running+device_compliant": "compliance_multi_fault",
    device_compliant: "device_noncompliant",
    asset_assigned: "hardware_replacement",
    printer_online: "printer_offline",
    domain_joined: "domain_trust_failure",
    local_user_enabled: "local_admin_disabled",
    firewall_rule_disabled: "firewall_block_rule",
    software_installed: "software_install",
    share_access: "share_access_read",
    bitlocker_key_rotated: "bitlocker_recovery_rotation",
    updates_installed: "windows_update_stalled",
    account_not_expired: "account_expired",
    "password_reset+sessions_revoked": "compromised_account",
    entra_device_enabled: "entra_device_disabled",
    onboarded: "new_hire_onboarding",
    system_files_healthy: "system_file_corruption",
    driver_ok: subcategory === "Webcam" ? "webcam_code10" : "display_driver_regression",
    usb_storage_enabled: "usb_storage_blocked",
    "service_running+service_not_disabled": "spooler_disabled",
    share_reachable: "fs_adapter_disconnected",
    share_writable: "fs_storage_full",
    folder_access: "fs_subfolder_denied",
    drive_mapped: "fs_stale_server_path",
    dns_record_correct: "fs_dns_record_stale",
    network_resource_online: "fs_server_offline",
  };
  return getScenario(map[k]);
}
