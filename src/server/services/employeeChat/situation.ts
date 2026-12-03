import { prisma } from "@/lib/prisma";
import { accountStatus } from "@/server/services/accountPolicyService";
import { effectiveShareAccess } from "@/server/services/fileShareService";
import { CHECK_SEPARATOR, splitCheck, validateResolution } from "@/server/services/resolutionValidator";
import { getScenario } from "@/server/scenarios/definitions";
import { outageState } from "@/server/services/infrastructureService";
import { hash, personaFor, type Persona } from "./persona";
import type { Employee } from "@prisma/client";

/**
 * What the requester can actually observe right now, built from the ticket's scenario
 * data and the live database — never from the root cause. An employee sees error
 * dialogs, whether an app opens, whether a drive or printer works; they don't see AD
 * flags, group memberships or compliance policies. Every reply is phrased from this.
 */

export interface Observation {
  /** The condition kind this observation comes from. */
  kind: string;
  /** Works from the employee's point of view right now. */
  fixed: boolean;
  /** Whether the employee could notice the difference at all (e.g. a key rotation isn't visible). */
  observable: boolean;
  /** Exact visible error text, if there is one right now. */
  error: string | null;
  /** First-person description of what happens now. */
  now: string;
  /** What they'd say once it works (used only when fixed). */
  fixedLine: string;
  /** What "trying again" means for this problem. */
  retryAction: string;
  /** The application involved, if any. */
  app: string | null;
}

export interface ConversationLine {
  author: "TECHNICIAN" | "EMPLOYEE" | "SYSTEM";
  body: string;
  at: Date;
}

export interface Situation {
  ticketId: string;
  ticketNumber: string;
  scenarioId: string | null;
  /** INC (something broke) or REQ (asking for something). */
  type: string;
  status: string;
  employee: { id: string; firstName: string; displayName: string; jobTitle: string; officeLocation: string; phoneExtension: string; manager: string | null };
  persona: Persona;
  /** The device the ticket is about, else the employee's primary device. */
  device: { id: string; hostname: string; kind: "laptop" | "desktop" | "tablet" | "phone" | "server"; model: string | null; online: boolean; ipAddress: string | null; dnsServers: string; ethernet: boolean; wifi: boolean } | null;
  otherDeviceHostnames: string[];
  printer: { name: string; location: string } | null;
  share: { name: string; uncPath: string } | null;
  app: string | null;
  observations: Observation[];
  /** Everything the employee can observe works. */
  fixed: boolean;
  /** At least one problem is something the employee could notice. */
  observable: boolean;
  /** Plausible, stable time the problem started. */
  startedAt: Date;
  startedPhrase: string;
  affectsOthers: boolean;
  originalReport: string | null;
  /** Live sign-in experience: the visible error, or null if sign-in works. */
  signInError: string | null;
  cloudSignInError: string | null;
  reopenCount: number;
  /** The outage this ticket belongs to, as far as the employee has been told. */
  incident: { number: string; status: string; announced: string | null } | null;
  conversation: ConversationLine[];
}

const KIND: Record<string, NonNullable<Situation["device"]>["kind"]> = {
  WINDOWS_LAPTOP: "laptop",
  WINDOWS_DESKTOP: "desktop",
  WINDOWS_SERVER: "server",
  TABLET: "tablet",
  MOBILE: "phone",
};

export async function signInErrorFor(employee: Employee): Promise<string | null> {
  if ((await outageState()).authDown) return "There are currently no logon servers available to service the logon request.";
  if (!employee.adEnabled) return "Your account has been disabled. Please see your system administrator.";
  if (employee.adLockedOut) return "The referenced account is currently locked out and may not be logged on to.";
  const ad = await accountStatus(employee);
  if (ad.accountExpired) return "Your account has expired. Please contact your system administrator.";
  if (ad.passwordExpired) return "Your password has expired and must be changed.";
  return null;
}

function cloudSignInErrorFor(employee: Employee): string | null {
  if (!employee.entraEnabled) return "Your account has been locked. Contact your support person to unlock it, then try again.";
  if (employee.entraSignInBlocked) return "Your sign-in was blocked. You cannot access this right now.";
  return null;
}

function startedPhrase(started: Date, created: Date, report: string | null): string {
  const r = report?.toLowerCase() ?? "";
  if (/for weeks|been like that for weeks/.test(r)) return "a few weeks ago — I kept meaning to report it";
  if (/last week/.test(r)) return "sometime last week";
  if (/yesterday/.test(r)) return "yesterday";
  if (/since this morning/.test(r)) return "this morning, first thing";
  if (/came back from leave/.test(r)) return "this morning — it was my first day back";
  const time = started.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (started.toDateString() !== created.toDateString()) return `yesterday, late in the day`;
  const hour = started.getHours();
  return `${hour < 12 ? "this morning" : "this afternoon"}, around ${time}`;
}

interface Ctx {
  employee: Employee;
  data: Record<string, string>;
  scenarioId: string | null;
  device: Situation["device"];
}

/** One observation per check condition, from live state. */
async function observe(kind: string, args: string[], ok: boolean, ctx: Ctx): Promise<Observation> {
  const base = { kind, fixed: ok, observable: true, error: null as string | null, app: null as string | null };
  const dev = ctx.device;
  const devWord = dev ? `my ${dev.kind}` : "my computer";
  switch (kind) {
    case "account_unlocked":
    case "account_not_expired": {
      const emp = await prisma.employee.findUniqueOrThrow({ where: { id: args[0] } });
      const err = await signInErrorFor(emp);
      const blocking = err && !/password has expired/.test(err) ? err : null;
      return {
        ...base,
        fixed: ok && !blocking,
        error: blocking,
        now: blocking ? `when I sign in it says "${blocking}"` : "I get past the sign-in screen now",
        fixedLine: "I was able to sign in to my computer.",
        retryAction: "tried signing in again",
      };
    }
    case "password_reset": {
      const emp = await prisma.employee.findUniqueOrThrow({ where: { id: args[0] } });
      const compromised = ctx.scenarioId === "compromised_account";
      const lock = await signInErrorFor(emp);
      const err = compromised ? null : lock && /locked out|disabled/.test(lock) ? lock : "The user name or password is incorrect.";
      return {
        ...base,
        error: ok ? null : err,
        now: ok
          ? "the new password works"
          : compromised
            ? "nothing has changed on my end — I'm still using my old password, and I'm worried someone else has it"
            : `I still can't remember it, and every time I try it says "${err}"`,
        fixedLine: compromised ? "I signed in with the new password." : "I used the temporary password, it made me pick a new one, and I'm signed in.",
        retryAction: "tried signing in",
      };
    }
    case "sessions_revoked":
      return {
        ...base,
        now: ok ? "my phone and laptop both asked me to sign in again" : "nothing has asked me to sign in again — Outlook on my phone is still signed in as normal",
        fixedLine: "Everything made me sign in again, including Outlook on my phone.",
        retryAction: "checked Outlook on my phone",
        app: "Outlook",
      };
    case "entra_signin_allowed": {
      const emp = await prisma.employee.findUniqueOrThrow({ where: { id: args[0] } });
      const err = cloudSignInErrorFor(emp);
      return {
        ...base,
        fixed: ok && !err,
        error: err,
        app: "Outlook",
        now: err ? `Outlook asks me to sign in and then says "${err}"` : "Outlook signs in",
        fixedLine: "Outlook connected and my email is loading again.",
        retryAction: "opened Outlook again",
      };
    }
    case "device_online":
    case "dns_correct": {
      const d = await prisma.device.findUniqueOrThrow({ where: { id: args[0] } });
      const adapters = d.ethernetEnabled || d.wifiEnabled;
      const badDns = d.dnsServers !== "10.10.1.10,10.10.1.11";
      const error = !adapters ? "No internet" : badDns ? "Hmm, we can't reach this page." : null;
      return {
        ...base,
        fixed: ok && !error,
        error,
        app: "Edge",
        now: !adapters
          ? `the network icon on ${devWord} has a little globe with a "no" symbol and says "No internet", so nothing loads`
          : badDns
            ? `the Wi-Fi says connected, but the intranet and the shared drives won't open — Edge says "Hmm, we can't reach this page."`
            : "the internet, the intranet and the shared drives all load",
        fixedLine: "I'm back online — the intranet and the shared drives open again.",
        retryAction: "tried opening the intranet again",
      };
    }
    case "service_running":
    case "service_not_disabled": {
      const [deviceId, service] = args;
      const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName: service } } });
      const working = !!svc && svc.status === "Running" && svc.startType !== "Disabled";
      if (service === "Spooler") {
        const vanished = ctx.scenarioId === "spooler_disabled";
        const error = vanished ? null : "Printer not available";
        return {
          ...base,
          fixed: ok && working,
          error: working ? null : error,
          app: "Word",
          now: working
            ? "my printers are back and things print"
            : vanished
              ? "my printers have all disappeared from the list when I go to print, so I can't pick one"
              : `nothing comes out — Word says "Printer not available" and the jobs just disappear`,
          fixedLine: vanished ? "My printers are back in the list and my document printed." : "It printed! The page came out right away.",
          retryAction: "tried printing again",
        };
      }
      if (service === "WinDefend") {
        return {
          ...base,
          fixed: ok && working,
          error: working ? null : "Virus & threat protection is off. Your device may be vulnerable.",
          now: working ? "Windows Security looks normal — all green ticks" : `Windows Security has a red X that says "Virus & threat protection is off"`,
          fixedLine: "Windows Security shows all green ticks now.",
          retryAction: "opened Windows Security again",
        };
      }
      if (service === "wuauserv") {
        return {
          ...base,
          fixed: ok && working,
          error: working ? null : "There were problems installing updates. (0x80070422)",
          now: working ? "Windows Update can check for updates now" : `Windows Update says "There were problems installing updates" with 0x80070422`,
          fixedLine: "Windows Update can check for updates again.",
          retryAction: "clicked Check for updates again",
        };
      }
      return { ...base, observable: false, now: "I'm not sure — nothing looks obviously different to me", fixedLine: "Things seem normal.", retryAction: "had another look" };
    }
    case "printer_online": {
      const p = await prisma.printer.findUnique({ where: { id: args[0] } });
      const online = !!p && p.status === "Online" && p.spoolerRunning;
      return {
        ...base,
        fixed: ok && online,
        error: online ? null : "Offline",
        now: online ? `${p!.name} shows Ready and prints` : `${p?.name ?? "the printer"} still shows "Offline" and nothing prints — same for the people around me`,
        fixedLine: `${p?.name ?? "The printer"} is printing again — my pages just came out.`,
        retryAction: "sent a test page again",
      };
    }
    case "software_installed": {
      const app = await prisma.softwareCatalogApp.findUnique({ where: { id: args[1] } });
      const name = app?.name ?? "the app";
      const install = app ? await prisma.softwareInstallation.findFirst({ where: { deviceId: args[0], appName: app.name } }) : null;
      const status = install?.status;
      return {
        ...base,
        app: name,
        error: status === "FAILED" ? "Install failed" : null,
        now: ok
          ? `${name} is in my Start menu and it opens`
          : status === "FAILED"
            ? `Company Portal lists ${name} as "Install failed"`
            : status === "SUCCEEDED"
              ? `${name} shows up, but when I open it it says I'm not licensed to use it`
              : status === "PENDING" || status === "IN_PROGRESS"
                ? `Company Portal says ${name} is installing, but it isn't there yet`
                : `I don't see ${name} anywhere on ${devWord} yet`,
        fixedLine: `${name} is installed — I found it in the Start menu and it opens fine.`,
        retryAction: `checked the Start menu for ${name}`,
      };
    }
    case "share_access": {
      const [employeeId, shareId, level] = args;
      const share = await prisma.fileShare.findUnique({ where: { id: shareId } });
      const access = await effectiveShareAccess(employeeId, shareId);
      const path = share?.uncPath ?? "the shared drive";
      const canRead = access.level !== "NONE";
      const canWrite = access.level === "MODIFY" || access.level === "FULL_CONTROL";
      const enough = level === "READ" ? canRead : canWrite;
      const more = level === "READ" && canWrite;
      return {
        ...base,
        fixed: enough,
        error: !canRead ? `${path} is not accessible. You might not have permission to use this network resource. Access is denied.` : !enough ? "You need permission to perform this action" : null,
        now: !canRead
          ? `when I open ${path} it says "Access is denied"`
          : !enough
            ? `I can open ${path} and read the files, but when I save it says "You need permission to perform this action"`
            : more
              ? `I can open ${path} — I can even edit and delete files in there, which is more than I asked for`
              : level === "READ"
                ? `I can open ${path} and read the files`
                : `I can open ${path} and save my changes`,
        fixedLine: more
          ? `I can open ${path} — I can even edit and delete files in there, which is more than I asked for.`
          : level === "READ"
            ? `I can open ${path} and read everything I needed.`
            : `I can open ${path} and save files there now.`,
        retryAction: `tried opening ${path} again`,
      };
    }
    case "device_compliant": {
      const d = await prisma.device.findUniqueOrThrow({ where: { id: args[0] } });
      const compliant = d.complianceStatus === "COMPLIANT";
      return {
        ...base,
        fixed: ok && compliant,
        error: compliant ? null : "Your device doesn't meet your organization's requirements.",
        app: "Outlook",
        now: compliant
          ? "I haven't had any more warnings and Outlook works"
          : `Outlook keeps showing a banner that says my device doesn't meet the organization's requirements, and I got another email about it`,
        fixedLine: "No more warnings — Outlook is fine and the banner is gone.",
        retryAction: "opened Outlook again",
      };
    }
    case "asset_assigned":
      return {
        ...base,
        now: ok ? "I've got a working computer again" : `${devWord} still won't work and I'm stuck using my phone`,
        fixedLine: "I've got the replacement and it works — thank you!",
        retryAction: "checked whether the replacement is ready",
      };
    case "domain_joined":
      return {
        ...base,
        error: ok ? null : "The trust relationship between this workstation and the primary domain failed.",
        now: ok ? "it lets me sign in again" : `when I sign in it says "The trust relationship between this workstation and the primary domain failed."`,
        fixedLine: "It let me sign in normally this time.",
        retryAction: "tried signing in again",
      };
    case "local_user_enabled":
      return {
        ...base,
        error: ok ? null : "Your account has been disabled. Please see your system administrator.",
        now: ok ? "the crew says the local admin login works again" : `the crew says the local admin login gives "Your account has been disabled. Please see your system administrator."`,
        fixedLine: "The field crew says the local login works again.",
        retryAction: "asked the crew to try the local login again",
      };
    case "firewall_rule_disabled":
      return {
        ...base,
        app: "the billing system",
        error: ok ? null : "Unable to reach the billing server. The connection timed out.",
        now: ok ? "the billing system loads right away" : `the billing system spins and then says "Unable to reach the billing server. The connection timed out."`,
        fixedLine: "The billing system loads straight away now.",
        retryAction: "opened the billing system again",
      };
    case "bitlocker_key_rotated":
      return {
        ...base,
        observable: false,
        now: "the laptop starts up normally — I don't see anything different on my end",
        fixedLine: "Nothing looks different on my end — it starts up normally.",
        retryAction: "restarted it to check",
      };
    case "updates_installed":
      return {
        ...base,
        error: ok ? null : "There were problems installing updates.",
        now: ok ? "Windows Update says I'm up to date" : `Windows Update still says "There were problems installing updates"`,
        fixedLine: "Windows Update says I'm up to date now.",
        retryAction: "checked Windows Update again",
      };
    case "entra_device_enabled":
      return {
        ...base,
        app: "Dispatch",
        error: ok ? null : "Your device has been disabled. Contact your administrator.",
        now: ok ? "Dispatch lets me in" : `Dispatch says "Your device has been disabled. Contact your administrator."`,
        fixedLine: "Dispatch let me in — I can get to the morning schedule.",
        retryAction: "tried Dispatch again",
      };
    case "onboarded":
      return {
        ...base,
        now: ok ? `I can see ${args[0]} in the address book, so it looks like they're set up` : `I haven't seen anything for ${args[0]} yet — they're not in the address book`,
        fixedLine: `${args[0]} shows up in the address book now. Thank you!`,
        retryAction: `looked ${args[0]} up in the address book`,
      };
    case "system_files_healthy":
      return {
        ...base,
        now: ok ? "the Start menu opens and Settings stays open" : "the Start menu still blinks and disappears, and Settings closes as soon as I open it",
        fixedLine: "The Start menu opens and Settings stays open now.",
        retryAction: "clicked Start again",
      };
    case "driver_ok": {
      const drv = await prisma.deviceDriver.findUnique({ where: { id: args[0] } });
      const camera = drv?.deviceClass === "Camera";
      return {
        ...base,
        app: camera ? "Teams" : null,
        error: ok ? null : camera ? "We couldn't find a camera" : null,
        now: ok
          ? camera
            ? "Teams shows my video now"
            : "both monitors on the dock come on and the flickering has stopped"
          : camera
            ? `Teams says "We couldn't find a camera" and the Camera app says the same`
            : "my two monitors on the dock stay black, and the laptop screen keeps flickering",
        fixedLine: camera ? "My camera works in Teams again." : "Both monitors came on and the screen isn't flickering anymore.",
        retryAction: camera ? "opened the Camera app again" : "unplugged the dock and plugged it back in",
      };
    }
    case "usb_storage_enabled":
      return {
        ...base,
        now: ok ? "the SD card shows up as a drive in File Explorer" : "when I put the SD card in, nothing shows up in File Explorer at all",
        fixedLine: "The SD card shows up as a drive now.",
        retryAction: "put the SD card in again",
      };
    case "drive_mapped": {
      // What the user sees in This PC: the letter, its red X, or nothing.
      const [employeeId, l, shareId] = args;
      const share = await prisma.fileShare.findUnique({ where: { id: shareId } });
      const { drivesFor, primaryDeviceFor } = await import("@/server/services/driveMapService");
      const pc = await primaryDeviceFor(employeeId);
      const drive = (await drivesFor(employeeId, pc?.id ?? null)).find((d) => d.letter === `${l}:`);
      const name = share?.name ?? "shared";
      return {
        ...base,
        app: "File Explorer",
        error: ok ? null : (drive?.error ?? null),
        now: ok ? `the ${l}: drive is there and opens` : !drive ? `there's still no ${l}: drive in This PC` : `the ${l}: drive is there but when I open it it says "${drive.error ?? "it can't be reached"}"`,
        fixedLine: `My ${l}: drive is back and opens the ${name} files.`,
        retryAction: "looked in This PC",
      };
    }
    case "share_reachable":
    case "share_writable":
    case "folder_access":
    case "dns_record_correct":
    case "network_resource_online":
    case "infra_service_running": {
      // The user's view is just "the drive works or it doesn't" (and the message Windows shows).
      const shareId = kind === "share_reachable" ? args[1] : kind === "share_writable" ? args[0] : (ctx.data.shareId ?? null);
      const share = shareId ? await prisma.fileShare.findUnique({ where: { id: shareId } }) : null;
      const where = share ? `the ${share.name} drive` : "the shared drive";
      const err = kind === "share_writable" ? "There is not enough space on the disk." : kind === "folder_access" ? "Access is denied." : kind === "dns_record_correct" ? "The network name cannot be found." : "The network path was not found.";
      return {
        ...base,
        app: "File Explorer",
        error: ok ? null : err,
        now: ok ? `${where} is working for me now` : kind === "share_writable" ? `${where} still won't let me save — "${err}"` : `${where} still says "${err}"`,
        fixedLine: kind === "share_writable" ? "Saving works again." : `${where[0].toUpperCase()}${where.slice(1)} opens again.`,
        retryAction: kind === "share_writable" ? "tried saving the file again" : "tried opening the drive",
      };
    }
    case "access_request_fulfilled": {
      const r = await prisma.accessRequest.findUnique({ where: { id: args[0] }, include: { share: true } });
      return {
        ...base,
        app: "File Explorer",
        error: ok ? null : `${r?.share.uncPath ?? "The share"} is not accessible. Access is denied.`,
        now: ok ? `I can open ${r?.share.name ?? "the share"} now` : r && ["PENDING_APPROVAL", "PENDING_ADMIN_REVIEW"].includes(r.status) ? "I'm still waiting to hear whether it's approved" : "it still says access is denied",
        fixedLine: `I can get into ${r?.share.name ?? "the share"} now, thanks.`,
        retryAction: "tried opening the share",
      };
    }
    default:
      return { ...base, observable: false, now: "I'm not sure anything has changed", fixedLine: "It seems fine now.", retryAction: "had another look" };
  }
}

export async function buildSituation(ticketId: string): Promise<Situation> {
  const t = await prisma.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    include: {
      requestingEmployee: { include: { department: true, manager: { select: { displayName: true } }, devices: { where: { retired: false }, include: { asset: true }, orderBy: { hostname: "asc" } } } },
      affectedDevice: { include: { asset: true } },
      majorIncident: { select: { number: true, status: true, updates: { where: { kind: "COMMUNICATION" }, orderBy: { createdAt: "desc" }, take: 1, select: { body: true } } } },
      comments: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
  const e = t.requestingEmployee;
  const data = (t.scenarioDataJson ? JSON.parse(t.scenarioDataJson) : {}) as Record<string, string>;
  const dataDevice = data.deviceId ? await prisma.device.findUnique({ where: { id: data.deviceId }, include: { asset: true } }) : null;
  const d = t.affectedDevice ?? dataDevice ?? e.devices[0] ?? null;
  const device: Situation["device"] = d
    ? {
        id: d.id,
        hostname: d.hostname,
        kind: KIND[d.deviceType] ?? "laptop",
        model: d.asset ? `${d.asset.manufacturer} ${d.asset.model}` : null,
        online: d.onlineStatus === "ONLINE",
        ipAddress: d.ipAddress,
        dnsServers: d.dnsServers,
        ethernet: d.ethernetEnabled,
        wifi: d.wifiEnabled,
      }
    : null;

  const ctx: Ctx = { employee: e, data, scenarioId: t.scenarioId, device };
  const observations: Observation[] = [];
  const owned = getScenario(t.scenarioId);
  if (owned?.view && t.resolutionCheck) {
    const ok = (await validateResolution(t.resolutionCheck)).ok;
    const v = await owned.view(data);
    observations.push({ kind: owned.id, fixed: ok, observable: true, error: ok ? null : (v.error ?? null), now: v.now, fixedLine: v.fixedLine, retryAction: v.retryAction, app: v.app ?? null });
  } else if (t.resolutionCheck) {
    for (const part of t.resolutionCheck.split(CHECK_SEPARATOR)) {
      const [{ kind, args }] = splitCheck(part);
      const ok = (await validateResolution(part)).ok;
      observations.push(await observe(kind, args, ok, ctx));
    }
  }

  const printer = data.printerId ? await prisma.printer.findUnique({ where: { id: data.printerId } }) : null;
  const share = data.shareId ? await prisma.fileShare.findUnique({ where: { id: data.shareId } }) : null;
  const app = data.appId ? ((await prisma.softwareCatalogApp.findUnique({ where: { id: data.appId } }))?.name ?? null) : (observations.find((o) => o.app)?.app ?? null);
  const firstEmployeeComment = t.comments.find((c) => c.authorType === "EMPLOYEE")?.body ?? null;
  const offsetMin = 20 + (hash(t.id) % 160);
  const startedAt = new Date(t.createdAt.getTime() - offsetMin * 60_000);
  const visible = observations.filter((o) => o.observable);

  return {
    ticketId: t.id,
    ticketNumber: t.number,
    scenarioId: t.scenarioId,
    type: t.type,
    status: t.status,
    employee: { id: e.id, firstName: e.firstName, displayName: e.displayName, jobTitle: e.jobTitle, officeLocation: e.officeLocation, phoneExtension: e.phoneExtension, manager: e.manager?.displayName ?? null },
    persona: personaFor(e),
    device,
    otherDeviceHostnames: e.devices.map((x) => x.hostname).filter((h) => h !== device?.hostname),
    printer: printer ? { name: printer.name, location: printer.location } : null,
    share: share ? { name: share.name, uncPath: share.uncPath } : null,
    app,
    observations,
    fixed: observations.length > 0 && observations.every((o) => o.fixed),
    observable: visible.length > 0,
    startedAt,
    startedPhrase: startedPhrase(startedAt, t.createdAt, firstEmployeeComment),
    affectsOthers: t.scenarioId === "printer_offline" || !!t.majorIncidentId,
    originalReport: firstEmployeeComment,
    signInError: await signInErrorFor(e),
    cloudSignInError: cloudSignInErrorFor(e),
    reopenCount: t.reopenCount,
    incident: t.majorIncident ? { number: t.majorIncident.number, status: t.majorIncident.status, announced: t.majorIncident.updates[0]?.body ?? null } : null,
    conversation: t.comments.filter((c) => c.visibility === "CUSTOMER").map((c) => ({ author: c.authorType, body: c.body, at: c.createdAt })),
  };
}
