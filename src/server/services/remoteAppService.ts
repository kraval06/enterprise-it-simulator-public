import { prisma } from "@/lib/prisma";
import { ISSUE_KINDS } from "@/lib/deviceIssues";
import { remoteAppsForDevice, shortcutByKey } from "@/lib/remoteApps";
import { activeIssues } from "@/server/services/deviceIssueService";
import { outageState } from "@/server/services/infrastructureService";

/**
 * Remote desktop applications on one computer. The list comes from the device's real
 * software inventory (remoteAppsForDevice), and launching an installed app reports what
 * actually happens when it starts on that computer, from live state: whether it's
 * installed, the device's active software faults (DeviceIssue), its connectivity and
 * shared-service outages. It's read-only: starting an app never fixes or breaks anything.
 */
export async function listRemoteApps(deviceId: string) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, select: { operatingSystem: true, installedApps: { select: { appName: true, status: true } } } });
  return remoteAppsForDevice(device);
}

export type LaunchState = "RUNNING" | "DEGRADED" | "FAILED";

export interface LaunchResult {
  key: string;
  title: string;
  product: string;
  version: string | null;
  state: LaunchState;
  /** What the user sees: the error dialog, the banner, or the app's normal status line. */
  messages: string[];
  signedInAs: string | null;
}

export async function launchRemoteApp(deviceId: string, key: string): Promise<LaunchResult> {
  const device = await prisma.device.findUniqueOrThrow({
    where: { id: deviceId },
    select: { hostname: true, onlineStatus: true, operatingSystem: true, installedApps: true, assignedEmployee: { select: { email: true, displayName: true } } },
  });
  const installed = device.installedApps.filter((a) => a.status === "SUCCEEDED");
  const found = shortcutByKey(key, installed.map((a) => a.appName));
  if (!found) throw new Error(`That application isn't installed on ${device.hostname}.`);
  const { shortcut, product } = found;
  const version = product === "Windows" ? null : installed.find((a) => a.appName === product)?.version ?? null;
  const issues = (await activeIssues(deviceId)).map((i) => i.kind);
  const outage = await outageState();
  const online = device.onlineStatus === "ONLINE";
  const signedInAs = device.assignedEmployee?.email ?? null;

  const failures = issues.filter((k) => shortcut.failsOn?.includes(k)).map((k) => ISSUE_KINDS[k]?.event ?? k);
  const warnings = issues.filter((k) => shortcut.degradedBy?.includes(k)).map((k) => ISSUE_KINDS[k]?.event ?? k);
  if (shortcut.needsNetwork && !online) warnings.push(`${shortcut.title} can't connect: this computer has no working network connection.`);
  if (key === "outlook" && online && outage.exchangeDown) warnings.push("Disconnected: Outlook is trying to connect to Microsoft Exchange. New mail isn't arriving.");
  if (key === "outlook" && online && outage.dnsDown) warnings.push("Outlook can't find the mail server: name resolution is failing.");

  const state: LaunchState = failures.length ? "FAILED" : warnings.length ? "DEGRADED" : "RUNNING";
  const ok = `${shortcut.title} started normally${signedInAs && shortcut.needsNetwork ? ` and is signed in as ${signedInAs}` : ""}.`;
  return { key, title: shortcut.title, product, version, state, messages: failures.length ? failures : warnings.length ? warnings : [ok], signedInAs };
}
