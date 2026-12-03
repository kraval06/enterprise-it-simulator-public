/**
 * The window manager inside one Remote Desktop session. A pure reducer, separate from the
 * technician's own desktop store (windowStore): each remote computer has its own Start
 * menu, taskbar and open windows, and nothing here touches the main desktop.
 */
export type BuiltinRemoteAppId =
  | "settings"
  | "explorer"
  | "taskmanager"
  | "network"
  | "devicemanager"
  | "services"
  | "firewall"
  | "eventviewer"
  | "disks"
  | "registry"
  | "systemtools"
  | "hardware";

/** A built-in Windows tool, or an installed application's shortcut (`app:<shortcut key>`, see remoteApps.ts). */
export type RemoteAppId = BuiltinRemoteAppId | `app:${string}`;

/** The Windows tools every remote Windows computer has. Installed software comes from the device: see remoteApps.ts. */
export const REMOTE_APPS: { id: BuiltinRemoteAppId; title: string; keywords: string }[] = [
  { id: "settings", title: "Settings", keywords: "settings system display storage bluetooth printers network apps accounts windows update" },
  { id: "explorer", title: "File Explorer", keywords: "files folders shares drives" },
  { id: "taskmanager", title: "Task Manager", keywords: "processes end task performance" },
  { id: "network", title: "Network Connections", keywords: "adapter ip dns test-netconnection" },
  { id: "devicemanager", title: "Device Manager", keywords: "drivers hardware adapters devmgmt.msc devmgmt pnp code" },
  { id: "systemtools", title: "System Tools", keywords: "problems reliability maintenance repair outlook teams onedrive office cleanup cleanmgr w32tm power cache profile" },
  { id: "hardware", title: "Hardware Diagnostics", keywords: "battery smart ssd memory ram test fan temperature keyboard dock charger diagnostics" },
  { id: "services", title: "Services", keywords: "start stop startup type service" },
  { id: "firewall", title: "Windows Defender Firewall", keywords: "rules ports block allow" },
  { id: "eventviewer", title: "Event Viewer", keywords: "logs errors events" },
  { id: "disks", title: "Disk Management", keywords: "volumes partitions storage" },
  { id: "registry", title: "Registry Editor", keywords: "regedit hklm keys values" },
];

export interface RemoteWindow {
  appId: RemoteAppId;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  maximized: boolean;
  z: number;
}

export interface RemoteDesktopState {
  windows: RemoteWindow[];
  nextZ: number;
  startOpen: boolean;
}

export const INITIAL_REMOTE_DESKTOP: RemoteDesktopState = { windows: [], nextZ: 1, startOpen: false };

export type RemoteDesktopAction =
  | { type: "open"; appId: RemoteAppId }
  | { type: "close"; appId: RemoteAppId }
  | { type: "focus"; appId: RemoteAppId }
  | { type: "minimize"; appId: RemoteAppId }
  | { type: "toggleMaximize"; appId: RemoteAppId }
  | { type: "move"; appId: RemoteAppId; x: number; y: number }
  | { type: "resize"; appId: RemoteAppId; width: number; height: number }
  | { type: "setStart"; open: boolean };

const raise = (s: RemoteDesktopState, appId: RemoteAppId): RemoteDesktopState => ({
  windows: s.windows.map((w) => (w.appId === appId ? { ...w, minimized: false, z: s.nextZ } : w)),
  nextZ: s.nextZ + 1,
  startOpen: false,
});

export function remoteDesktopReducer(s: RemoteDesktopState, a: RemoteDesktopAction): RemoteDesktopState {
  switch (a.type) {
    case "open": {
      // Single instance, like the main desktop: re-opening brings the same window back.
      if (s.windows.some((w) => w.appId === a.appId)) return raise(s, a.appId);
      const offset = s.windows.length % 5;
      const win: RemoteWindow = { appId: a.appId, x: 40 + offset * 24, y: 24 + offset * 24, width: 820, height: 520, minimized: false, maximized: true, z: s.nextZ };
      return { windows: [...s.windows, win], nextZ: s.nextZ + 1, startOpen: false };
    }
    case "close":
      return { ...s, windows: s.windows.filter((w) => w.appId !== a.appId) };
    case "focus":
      return raise(s, a.appId);
    case "minimize":
      return { ...s, windows: s.windows.map((w) => (w.appId === a.appId ? { ...w, minimized: true } : w)) };
    case "toggleMaximize":
      return { ...s, windows: s.windows.map((w) => (w.appId === a.appId ? { ...w, maximized: !w.maximized } : w)) };
    case "move":
      return { ...s, windows: s.windows.map((w) => (w.appId === a.appId ? { ...w, x: a.x, y: a.y } : w)) };
    case "resize":
      return { ...s, windows: s.windows.map((w) => (w.appId === a.appId ? { ...w, width: Math.max(360, a.width), height: Math.max(240, a.height) } : w)) };
    case "setStart":
      return { ...s, startOpen: a.open };
  }
}

/** The window in front, or null when every window is closed or minimized. */
export function activeRemoteWindow(s: RemoteDesktopState): RemoteWindow | null {
  return s.windows.filter((w) => !w.minimized).reduce<RemoteWindow | null>((top, w) => (!top || w.z > top.z ? w : top), null);
}
