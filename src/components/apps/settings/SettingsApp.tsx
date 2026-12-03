"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Monitor, MonitorCog, HardDrive, Wrench, Bluetooth, Wifi, AppWindow, UserRound, ShieldCheck, RefreshCw, Search } from "lucide-react";
import { SystemPage, NetworkPage, AppsPage, AccountsPage, SecurityPage, WindowsUpdatePage } from "@/components/apps/settings/pages";
import { DevicesPage, DisplayPage, StoragePage, TroubleshootPage } from "@/components/apps/settings/devicePages";
import type { SettingsDevice } from "@/components/apps/settings/types";

export type PageId = "system" | "display" | "storage" | "troubleshoot" | "devices" | "network" | "apps" | "accounts" | "security" | "update";

const PAGES: { id: PageId; label: string; icon: typeof Monitor }[] = [
  { id: "system", label: "System", icon: Monitor },
  { id: "display", label: "Display", icon: MonitorCog },
  { id: "storage", label: "Storage", icon: HardDrive },
  { id: "troubleshoot", label: "Troubleshoot", icon: Wrench },
  { id: "devices", label: "Bluetooth & devices", icon: Bluetooth },
  { id: "network", label: "Network & internet", icon: Wifi },
  { id: "apps", label: "Apps", icon: AppWindow },
  { id: "accounts", label: "Accounts", icon: UserRound },
  { id: "security", label: "Privacy & security", icon: ShieldCheck },
  { id: "update", label: "Windows Update", icon: RefreshCw },
];

/** "Find a setting": every searchable setting and the page that holds it. */
const SETTING_INDEX: { label: string; page: PageId; keywords: string }[] = [
  { label: "About this PC", page: "system", keywords: "about device specifications cpu ram memory processor serial model edition version" },
  { label: "Rename this PC", page: "system", keywords: "rename computer name hostname" },
  { label: "Remote Desktop", page: "system", keywords: "remote desktop rdp connections" },
  { label: "Restart", page: "system", keywords: "power restart reboot" },
  { label: "Display resolution and scale", page: "display", keywords: "display resolution scale monitor night light" },
  { label: "Storage", page: "storage", keywords: "storage disk drive volume free space" },
  { label: "Network troubleshooter", page: "troubleshoot", keywords: "troubleshoot network diagnose fix" },
  { label: "Windows services", page: "troubleshoot", keywords: "services start stop dhcp dns spooler" },
  { label: "Bluetooth", page: "devices", keywords: "bluetooth pair wireless" },
  { label: "Connected devices", page: "devices", keywords: "mouse keyboard headset dock monitor usb peripherals" },
  { label: "Printers & scanners", page: "devices", keywords: "printer scanner print queue spooler troubleshooter default" },
  { label: "Ethernet", page: "network", keywords: "ethernet adapter cable wired" },
  { label: "Wi-Fi", page: "network", keywords: "wifi wireless adapter" },
  { label: "IP assignment", page: "network", keywords: "ip address static dhcp manual automatic" },
  { label: "DNS server assignment", page: "network", keywords: "dns server name resolution" },
  { label: "Installed apps", page: "apps", keywords: "apps programs uninstall software installed" },
  { label: "Company Portal", page: "apps", keywords: "install app company portal deploy software catalog" },
  { label: "Primary user", page: "accounts", keywords: "account profile user info" },
  { label: "Sign-in options", page: "accounts", keywords: "password sign-in options mfa locked" },
  { label: "Access work or school", page: "accounts", keywords: "domain join leave work school intune enrollment" },
  { label: "Other users", page: "accounts", keywords: "local users accounts administrator enable disable" },
  { label: "Virus & threat protection", page: "security", keywords: "defender antivirus virus threat" },
  { label: "Firewall & network protection", page: "security", keywords: "firewall rules network protection" },
  { label: "Device encryption", page: "security", keywords: "bitlocker encryption" },
  { label: "Windows Update", page: "update", keywords: "update patch check install kb restart" },
  { label: "Pause updates", page: "update", keywords: "pause resume updates" },
  { label: "Update history", page: "update", keywords: "update history hotfix installed kb" },
];

/**
 * Windows Settings on one remote computer. There is one implementation, and its data is
 * scoped to `deviceId`. Every control calls the same backend services as Intune and
 * PowerShell, so a change here is the device's real state everywhere (and is what ticket
 * validators check).
 *
 * `revision` bumps when anything else in the remote session changes the device.
 * `onChanged` tells the session this window changed it.
 */
export default function SettingsApp({ deviceId, revision, onChanged }: { deviceId: string; revision: number; onChanged: () => Promise<void> }) {
  const [device, setDevice] = useState<SettingsDevice | null>(null);
  const [page, setPage] = useState<PageId>("system");
  const [query, setQuery] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchDevice = useCallback(async () => {
    const res = await fetch(`/api/devices/${deviceId}`);
    const data = await res.json();
    if (res.ok) {
      setDevice(data.device);
      setLoadError(null);
    } else setLoadError(data.error ?? "Couldn't load the device.");
  }, [deviceId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open and after device changes
    fetchDevice();
  }, [fetchDevice, revision]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return SETTING_INDEX.filter((s) => `${s.label} ${s.keywords}`.toLowerCase().includes(q));
  }, [query]);

  if (!device) return <div className="p-6 text-sm text-slate-500">{loadError ?? "Loading…"}</div>;

  const user = device.assignedEmployee;
  const pageProps = { device, reload: onChanged, revision };

  return (
    <div className="flex h-full bg-[#f3f3f3] text-slate-800" data-testid="settings-app">
      <nav className="mrta-scroll flex w-60 shrink-0 flex-col gap-1 overflow-y-auto p-3">
        <div className="mb-2 flex items-center gap-3 rounded-lg p-2">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-blue-700 text-sm font-semibold text-white">
            {(user?.displayName ?? device.hostname)
              .split(" ")
              .map((p) => p[0])
              .join("")
              .slice(0, 2)}
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{user?.displayName ?? "No primary user"}</p>
            <p className="truncate text-xs text-slate-500" data-testid="settings-hostname">
              {device.hostname}
            </p>
          </div>
        </div>
        <div className="relative mb-2">
          <div className="flex h-8 items-center gap-2 rounded border border-slate-300 bg-white px-2">
            <Search size={13} className="text-slate-400" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a setting" aria-label="Find a setting" className="w-full bg-transparent text-xs outline-none" />
          </div>
          {query.trim() && (
            <div className="absolute z-20 mt-1 w-full rounded border border-slate-200 bg-white py-1 shadow-lg" role="listbox">
              {results.length ? (
                results.map((r) => (
                  <button
                    key={r.label}
                    role="option"
                    aria-selected={false}
                    onClick={() => {
                      setPage(r.page);
                      setQuery("");
                    }}
                    className="block w-full px-3 py-1.5 text-left text-xs hover:bg-blue-50"
                  >
                    {r.label}
                    <span className="block text-[10px] text-slate-400">{PAGES.find((p) => p.id === r.page)!.label}</span>
                  </button>
                ))
              ) : (
                <p className="px-3 py-2 text-xs text-slate-400">No results for &ldquo;{query}&rdquo;</p>
              )}
            </div>
          )}
        </div>
        {PAGES.map((p) => (
          <button
            key={p.id}
            onClick={() => setPage(p.id)}
            aria-current={page === p.id ? "page" : undefined}
            className={`flex items-center gap-3 rounded px-3 py-2 text-left text-sm ${page === p.id ? "bg-white font-medium shadow-sm" : "hover:bg-white/70"}`}
          >
            <p.icon size={16} className={page === p.id ? "text-blue-700" : "text-slate-500"} />
            {p.label}
          </button>
        ))}
      </nav>
      <main className="mrta-scroll min-w-0 flex-1 overflow-y-auto px-6 py-5">
        <h1 className="mb-4 text-2xl font-semibold">{PAGES.find((p) => p.id === page)!.label}</h1>
        {page === "system" && <SystemPage {...pageProps} />}
        {page === "display" && <DisplayPage {...pageProps} />}
        {page === "storage" && <StoragePage {...pageProps} />}
        {page === "troubleshoot" && <TroubleshootPage {...pageProps} />}
        {page === "devices" && <DevicesPage {...pageProps} />}
        {page === "network" && <NetworkPage key={`${device.staticIp}|${device.ipAddress}|${device.dnsServers}`} {...pageProps} />}
        {page === "apps" && <AppsPage {...pageProps} />}
        {page === "accounts" && <AccountsPage {...pageProps} />}
        {page === "security" && <SecurityPage {...pageProps} />}
        {page === "update" && <WindowsUpdatePage {...pageProps} />}
      </main>
    </div>
  );
}
