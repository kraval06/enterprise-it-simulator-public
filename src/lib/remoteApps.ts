/**
 * What a remote Windows computer has to launch: its built-in Windows tools plus the
 * shortcuts its *installed* software puts on the desktop, derived from the device's real
 * `SoftwareInstallation` rows (only SUCCEEDED installs). Pure, so the remote desktop, its
 * Start menu, the server's launch check and the tests all agree on one list.
 */
import { REMOTE_APPS, type BuiltinRemoteAppId, type RemoteAppId } from "@/lib/remoteWindowManager";

export interface SoftwareShortcut {
  /** Stable key: `app:<key>` is the remote window id. */
  key: string;
  title: string;
  iconKey: string;
  keywords: string;
  /** Cloud apps can't sign in or sync without the network. */
  needsNetwork?: boolean;
  /** DeviceIssue kinds that stop or degrade this app (see src/lib/deviceIssues.ts). */
  failsOn?: string[];
  degradedBy?: string[];
}

/** One installed product can put several shortcuts on the desktop (Microsoft 365 Apps). */
export const SOFTWARE_SHORTCUTS: Record<string, SoftwareShortcut[]> = {
  "Microsoft 365 Apps for Enterprise": [
    { key: "outlook", title: "Outlook", iconKey: "outlook", keywords: "mail email calendar exchange office", needsNetwork: true, failsOn: ["OUTLOOK_PROFILE", "OUTLOOK_ADDIN", "OFFICE_CORRUPT"], degradedBy: ["OUTLOOK_CREDENTIALS", "OUTLOOK_OST", "OFFICE_ACTIVATION"] },
    { key: "word", title: "Word", iconKey: "word", keywords: "documents office docx", failsOn: ["OFFICE_CORRUPT"], degradedBy: ["OFFICE_ACTIVATION"] },
    { key: "excel", title: "Excel", iconKey: "excel", keywords: "spreadsheets office xlsx", failsOn: ["OFFICE_CORRUPT"], degradedBy: ["OFFICE_ACTIVATION"] },
    { key: "teams", title: "Microsoft Teams", iconKey: "teams", keywords: "chat meetings calls", needsNetwork: true, failsOn: ["TEAMS_TOKEN"], degradedBy: ["TEAMS_CACHE", "TEAMS_CAMERA_PRIVACY"] },
  ],
  "Google Chrome": [{ key: "chrome", title: "Google Chrome", iconKey: "chrome", keywords: "browser web internet" }],
  Slack: [{ key: "slack", title: "Slack", iconKey: "slack", keywords: "chat messaging", needsNetwork: true }],
  "Zoom Workplace": [{ key: "zoom", title: "Zoom Workplace", iconKey: "zoom", keywords: "meetings video calls", needsNetwork: true, degradedBy: ["TEAMS_CAMERA_PRIVACY"] }],
  "Adobe Acrobat Reader DC": [{ key: "acrobat-reader", title: "Adobe Acrobat", iconKey: "acrobat-reader", keywords: "pdf reader documents" }],
  "Microsoft Power BI Desktop": [{ key: "power-bi", title: "Power BI Desktop", iconKey: "power-bi", keywords: "reports dashboards data" }],
  "Adobe Creative Cloud": [{ key: "creative-cloud", title: "Adobe Creative Cloud", iconKey: "creative-cloud", keywords: "photoshop illustrator design" }],
  "Microsoft Project Professional": [{ key: "project", title: "Project", iconKey: "project", keywords: "project plans gantt office" }],
};

/** Part of Windows 11 itself, so present on every Windows computer. */
export const WINDOWS_SHORTCUTS: SoftwareShortcut[] = [{ key: "onedrive", title: "OneDrive", iconKey: "onedrive", keywords: "files sync cloud storage", needsNetwork: true, failsOn: [], degradedBy: ["ONEDRIVE_SYNC"] }];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Shortcuts for one installed product; anything not in the table still gets one. */
export function shortcutsForInstall(appName: string): SoftwareShortcut[] {
  return SOFTWARE_SHORTCUTS[appName] ?? [{ key: `sw-${slug(appName)}`, title: appName, iconKey: "application", keywords: appName.toLowerCase() }];
}

export interface RemoteLaunchable {
  id: RemoteAppId;
  title: string;
  iconKey: string;
  keywords: string;
  kind: "tool" | "software";
  /** The SoftwareInstallation.appName it comes from (software only). */
  product?: string;
}

export interface DeviceInventory {
  operatingSystem: string;
  installedApps: { appName: string; status: string }[];
}

export const isWindows = (os: string) => /windows/i.test(os);

/** Everything this computer can launch, in desktop order: Windows tools, then its software (A–Z). */
export function remoteAppsForDevice(device: DeviceInventory): RemoteLaunchable[] {
  if (!isWindows(device.operatingSystem)) return [];
  const tools: RemoteLaunchable[] = REMOTE_APPS.map((a) => ({ id: a.id, title: a.title, iconKey: `remote:${a.id}`, keywords: a.keywords, kind: "tool" }));
  const installed = [...new Set(device.installedApps.filter((a) => a.status === "SUCCEEDED").map((a) => a.appName))];
  const software: RemoteLaunchable[] = [
    ...WINDOWS_SHORTCUTS.map((s) => ({ id: `app:${s.key}` as RemoteAppId, title: s.title, iconKey: s.iconKey, keywords: s.keywords, kind: "software" as const, product: "Windows" })),
    ...installed.flatMap((name) => shortcutsForInstall(name).map((s) => ({ id: `app:${s.key}` as RemoteAppId, title: s.title, iconKey: s.iconKey, keywords: `${s.keywords} ${name.toLowerCase()}`, kind: "software" as const, product: name }))),
  ];
  const seen = new Set<string>();
  return [...tools, ...software.sort((a, b) => a.title.localeCompare(b.title))].filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
}

/** The shortcut definition behind an `app:<key>` window id, with the product it belongs to. */
export function shortcutByKey(key: string, installedNames: string[]): { shortcut: SoftwareShortcut; product: string } | null {
  const builtin = WINDOWS_SHORTCUTS.find((s) => s.key === key);
  if (builtin) return { shortcut: builtin, product: "Windows" };
  for (const name of installedNames) {
    const s = shortcutsForInstall(name).find((x) => x.key === key);
    if (s) return { shortcut: s, product: name };
  }
  return null;
}

export const isBuiltinRemoteApp = (id: RemoteAppId): id is BuiltinRemoteAppId => !id.startsWith("app:");
