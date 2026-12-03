"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, AlertTriangle, XCircle, Loader2, RotateCw, Shield, Flame, Lock, Download } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { RemoteDesktopCard } from "@/components/apps/settings/devicePages";
import type { PageProps } from "@/components/apps/settings/types";
import { corpSsid, org } from "@/lib/org";

const CORPORATE_DNS = "10.10.1.10,10.10.1.11";

// ── Shared building blocks ─────────────────────────────────────────────────────

export function Card({ title, subtitle, children, right }: { title: string; subtitle?: string; children?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="mb-2 rounded-md border border-slate-200 bg-white px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">{title}</h2>
          {subtitle && <p className="text-xs text-slate-500">{subtitle}</p>}
        </div>
        {right}
      </div>
      {children && <div className="mt-3">{children}</div>}
    </section>
  );
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`flex items-center gap-2 text-xs disabled:opacity-50 ${on ? "text-slate-800" : "text-slate-500"}`}
    >
      {on ? "On" : "Off"}
      <span className={`relative h-5 w-10 rounded-full border transition ${on ? "border-blue-700 bg-blue-700" : "border-slate-500 bg-white"}`}>
        <span className={`absolute top-0.5 h-3.5 w-3.5 rounded-full transition-all ${on ? "left-5 bg-white" : "left-1 bg-slate-600"}`} />
      </span>
    </button>
  );
}

export function Btn({ children, onClick, disabled, primary, busy }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean; busy?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled || busy}
      className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs disabled:opacity-50 ${primary ? "bg-blue-700 text-white hover:bg-blue-800" : "border border-slate-300 bg-white hover:bg-slate-50"}`}
    >
      {busy && <Loader2 size={12} className="animate-spin" />}
      {children}
    </button>
  );
}

export function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <>
      <dt className="text-slate-500">{k}</dt>
      <dd className="break-words">{v}</dd>
    </>
  );
}

/** One request helper for every page: JSON in/out, error toast, success toast, reload. */
export function useAction(reload?: () => Promise<void>) {
  const push = useToastStore((s) => s.push);
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(
    async (key: string, url: string, init: { method: string; body?: unknown }, success?: string | ((data: Record<string, unknown>) => string)) => {
      setBusy(key);
      try {
        const res = await fetch(url, { method: init.method, headers: { "Content-Type": "application/json" }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          push("error", data.error ?? "That didn't work.");
          return null;
        }
        if (success) push("success", typeof success === "function" ? success(data) : success);
        await reload?.();
        return data as Record<string, unknown>;
      } finally {
        setBusy(null);
      }
    },
    [push, reload]
  );
  return { busy, run };
}

const svc = (d: PageProps["device"], name: string) => d.services.find((s) => s.serviceName === name);

// ── System ─────────────────────────────────────────────────────────────────────

export function SystemPage({ device, reload }: PageProps) {
  const { busy, run } = useAction(reload);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(device.hostname);
  const valid = /^[A-Za-z0-9-]{1,15}$/.test(name) && !/^\d+$/.test(name);
  return (
    <>
      <Card title={device.hostname} subtitle={`${device.asset ? `${device.asset.manufacturer} ${device.asset.model}` : device.deviceType.replace("WINDOWS_", "Windows ").toLowerCase()} · ${device.operatingSystem} ${device.osVersion}`} right={<Btn onClick={() => setRenaming((v) => !v)}>Rename this PC</Btn>}>
        {renaming && (
          <div className="flex flex-wrap items-center gap-2">
            <input value={name} onChange={(e) => setName(e.target.value.toUpperCase())} aria-label="New computer name" className="h-8 w-56 rounded border border-slate-300 px-2 font-mono text-xs" />
            <Btn
              primary
              busy={busy === "rename"}
              disabled={!valid || name === device.hostname}
              onClick={async () => {
                if (await run("rename", `/api/devices/${device.id}/actions`, { method: "POST", body: { action: "rename", hostname: name } }, `Renamed to ${name}.`)) setRenaming(false);
              }}
            >
              Rename
            </Btn>
            {!valid && <span className="text-xs text-red-600">1–15 letters, numbers or hyphens; not all numbers.</span>}
          </div>
        )}
      </Card>
      <Card title="Device specifications">
        <dl className="grid grid-cols-[160px_1fr] gap-y-1 text-xs">
          <Row k="Device name" v={device.hostname} />
          <Row k="Processor" v={device.cpu} />
          <Row k="Installed RAM" v={`${device.ramGB} GB`} />
          <Row k="Storage" v={`${device.storageGB} GB SSD`} />
          <Row k="Serial number" v={device.asset?.serialNumber ?? "—"} />
          <Row k="Asset tag" v={device.asset?.assetTag ?? "—"} />
          <Row k="Device ID" v={<span className="font-mono">{device.id}</span>} />
        </dl>
      </Card>
      <Card title="Windows specifications">
        <dl className="grid grid-cols-[160px_1fr] gap-y-1 text-xs">
          <Row k="Edition" v={device.operatingSystem} />
          <Row k="Version" v={device.osVersion} />
          <Row k="Domain" v={device.domainJoined ? org().adDomain : "WORKGROUP (not domain-joined)"} />
          <Row k="Organizational unit" v={device.organizationalUnit?.path ?? "—"} />
          <Row k="Primary user" v={device.assignedEmployee ? `${device.assignedEmployee.displayName} (${device.assignedEmployee.employeeNumber})` : "Unassigned"} />
          <Row k="Managed by" v={device.intuneEnrolled ? `Microsoft Intune — ${device.complianceStatus.toLowerCase()}` : "Not enrolled"} />
        </dl>
      </Card>
      <RemoteDesktopCard device={device} reload={reload} />
      <Card
        title="Power"
        subtitle={device.onlineStatus === "ONLINE" ? "Restarting finishes pending update installs and applies a rename." : "The device is offline."}
        right={
          <Btn busy={busy === "restart"} onClick={() => run("restart", `/api/devices/${device.id}/actions`, { method: "POST", body: { action: "restart" } }, `${device.hostname} restarted.`)}>
            <RotateCw size={12} /> Restart now
          </Btn>
        }
      />
    </>
  );
}

// ── Network & internet ─────────────────────────────────────────────────────────

export function NetworkPage({ device, reload }: PageProps) {
  const { busy, run } = useAction(reload);
  const [ipMode, setIpMode] = useState<"dhcp" | "static">(device.staticIp ? "static" : "dhcp");
  const [ip, setIp] = useState(device.ipAddress ?? "");
  const [dnsMode, setDnsMode] = useState<"auto" | "manual">(device.dnsServers === CORPORATE_DNS ? "auto" : "manual");
  const [dns, setDns] = useState(device.dnsServers.replaceAll(",", ", "));
  const online = device.onlineStatus === "ONLINE";
  const dnsOk = device.dnsServers === CORPORATE_DNS;
  const patch = (key: string, body: Record<string, unknown>, msg: string) => run(key, `/api/devices/${device.id}/network`, { method: "PATCH", body }, msg);

  return (
    <>
      <Card
        title={online ? (dnsOk ? "Connected" : "Connected — can't resolve corporate names") : "Not connected"}
        subtitle={online ? `${device.ethernetEnabled ? "Ethernet" : "Wi-Fi"} · ${org().adDomain} · ${device.ipAddress ?? "no address"}` : "No network adapter is enabled."}
        right={online ? dnsOk ? <CheckCircle2 className="text-emerald-600" size={20} /> : <AlertTriangle className="text-amber-500" size={20} /> : <XCircle className="text-red-600" size={20} />}
      />
      <Card title="Ethernet" subtitle={device.ethernetEnabled ? "Enabled" : "Disabled"} right={<Toggle label="Ethernet" on={device.ethernetEnabled} disabled={busy === "eth"} onChange={(v) => patch("eth", { ethernetEnabled: v }, `Ethernet ${v ? "enabled" : "disabled"}.`)} />} />
      <Card title="Wi-Fi" subtitle={device.wifiEnabled ? `${corpSsid()} (WPA2-Enterprise)` : "Disabled"} right={<Toggle label="Wi-Fi" on={device.wifiEnabled} disabled={busy === "wifi"} onChange={(v) => patch("wifi", { wifiEnabled: v }, `Wi-Fi ${v ? "enabled" : "disabled"}.`)} />} />
      <Card title="IP assignment" subtitle={device.staticIp ? `Manual — ${device.ipAddress}` : `Automatic (DHCP) — ${device.ipAddress ?? "no lease"}`}>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select value={ipMode} onChange={(e) => setIpMode(e.target.value as "dhcp" | "static")} aria-label="IP assignment" className="h-8 rounded border border-slate-300 px-2">
            <option value="dhcp">Automatic (DHCP)</option>
            <option value="static">Manual</option>
          </select>
          {ipMode === "static" && <input value={ip} onChange={(e) => setIp(e.target.value)} aria-label="IPv4 address" placeholder="10.20.x.x" className="h-8 w-40 rounded border border-slate-300 px-2 font-mono" />}
          <Btn primary busy={busy === "ip"} onClick={() => patch("ip", ipMode === "static" ? { ipMode, ipAddress: ip } : { ipMode }, ipMode === "static" ? `Static IP set to ${ip}.` : "IP assignment set to automatic (DHCP).")}>
            Save
          </Btn>
        </div>
      </Card>
      <Card title="DNS server assignment" subtitle={dnsOk ? "Automatic (DHCP) — corporate DNS" : `Manual — ${device.dnsServers.replaceAll(",", ", ")}`}>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select value={dnsMode} onChange={(e) => setDnsMode(e.target.value as "auto" | "manual")} aria-label="DNS server assignment" className="h-8 rounded border border-slate-300 px-2">
            <option value="auto">Automatic (DHCP)</option>
            <option value="manual">Manual</option>
          </select>
          {dnsMode === "manual" && <input value={dns} onChange={(e) => setDns(e.target.value)} aria-label="DNS servers" className="h-8 w-56 rounded border border-slate-300 px-2 font-mono" />}
          <Btn
            primary
            busy={busy === "dns"}
            onClick={() => {
              const value = dnsMode === "auto" ? CORPORATE_DNS : dns.split(/[\s,]+/).filter(Boolean).join(",");
              patch("dns", { dnsServers: value }, `DNS servers set to ${value.replaceAll(",", ", ")}.`);
            }}
          >
            Save
          </Btn>
        </div>
      </Card>
      <Card title="Hardware and connection properties">
        <dl className="grid grid-cols-[160px_1fr] gap-y-1 text-xs">
          <Row k="IPv4 address" v={device.ipAddress ?? "—"} />
          <Row k="DNS servers" v={device.dnsServers.replaceAll(",", ", ")} />
          <Row k="Physical address (MAC)" v={device.macAddress ?? "—"} />
          <Row k="DNS suffix" v={org().adDomain} />
        </dl>
      </Card>
    </>
  );
}

// ── Apps ───────────────────────────────────────────────────────────────────────

export function AppsPage({ device, reload }: PageProps) {
  const { busy, run } = useAction(reload);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"name" | "date">("name");
  const [catalog, setCatalog] = useState<{ id: string; name: string; publisher: string; version: string; availableInIntune: boolean }[]>([]);
  const [pick, setPick] = useState("");
  useEffect(() => {
    fetch("/api/software-catalog")
      .then((r) => r.json())
      .then((d) => setCatalog((d.apps ?? []).filter((a: { availableInIntune: boolean }) => a.availableInIntune)));
  }, []);
  const apps = device.installedApps
    .filter((a) => a.appName.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => (sort === "name" ? a.appName.localeCompare(b.appName) : (b.installedAt ?? "").localeCompare(a.installedAt ?? "")));
  const installed = new Set(device.installedApps.filter((a) => a.status === "SUCCEEDED").map((a) => a.appName));
  return (
    <>
      <Card title="Company Portal" subtitle={`Install approved ${org().shortName} software. License and approval-group requirements are enforced for the device's primary user.`}>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="App to install" className="h-8 max-w-xs rounded border border-slate-300 px-2">
            <option value="">Choose an app…</option>
            {catalog
              .filter((a) => !installed.has(a.name))
              .map((a) => (
                <option key={a.id} value={a.name}>
                  {a.name} ({a.publisher})
                </option>
              ))}
          </select>
          <Btn
            primary
            disabled={!pick}
            busy={busy === "install"}
            onClick={async () => {
              const data = await run("install", `/api/devices/${device.id}/software`, { method: "POST", body: { appName: pick } }, (d) => ((d.installation as { status?: string })?.status === "FAILED" ? `${pick} failed to install — see the app list for the error.` : `${pick} installed.`));
              if (data) setPick("");
            }}
          >
            <Download size={12} /> Install
          </Btn>
        </div>
      </Card>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search apps" aria-label="Search apps" className="h-8 w-56 rounded border border-slate-300 bg-white px-2" />
        <select value={sort} onChange={(e) => setSort(e.target.value as "name" | "date")} aria-label="Sort apps" className="h-8 rounded border border-slate-300 bg-white px-2">
          <option value="name">Sort by name</option>
          <option value="date">Sort by install date</option>
        </select>
        <span className="text-slate-500">{apps.length} app(s)</span>
      </div>
      {apps.map((a) => (
        <Card
          key={a.id}
          title={a.appName}
          subtitle={`${a.version} · ${a.status === "FAILED" ? `Installation failed${a.errorMessage ? `: ${a.errorMessage}` : ""}` : a.installedAt ? `Installed ${new Date(a.installedAt).toLocaleDateString()}` : a.status.toLowerCase()}`}
          right={
            <Btn busy={busy === a.id} onClick={() => run(a.id, `/api/devices/${device.id}/software/${a.id}`, { method: "DELETE" }, `${a.appName} uninstalled.`)}>
              {a.status === "FAILED" ? "Remove" : "Uninstall"}
            </Btn>
          }
        />
      ))}
    </>
  );
}

// ── Accounts ───────────────────────────────────────────────────────────────────

export function AccountsPage({ device, reload }: PageProps) {
  const { busy, run } = useAction(reload);
  const user = device.assignedEmployee;
  return (
    <>
      <Card title="Primary user" subtitle={user ? `${user.displayName} · ${user.username} · ${user.jobTitle}` : `${device.hostname} has no primary user assigned.`} />
      <Card title="Sign-in options" subtitle={user ? "This PC signs in with the user's domain account, so its password is reset in Active Directory, not here." : "Only local accounts can sign in until a primary user is assigned."}>
        <dl className="grid grid-cols-[160px_1fr] gap-y-1 text-xs">
          {user && <Row k="Domain account" v={user.adLockedOut ? "Locked out" : user.adEnabled ? "Enabled" : "Disabled"} />}
          {user && <Row k="Multi-factor sign-in" v={user.entraMfaRegistered ? "Registered" : "Not registered"} />}
          <Row k="Last sign-in on this PC" v={device.lastLogon ? new Date(device.lastLogon).toLocaleString() : "Not recorded"} />
        </dl>
      </Card>
      <Card
        title="Access work or school"
        subtitle={device.domainJoined ? `${device.hostname} is joined to ${org().adDomain}` : `${device.hostname} is not joined to the domain — domain users can't sign in and Group Policy doesn't apply.`}
        right={
          device.domainJoined ? (
            <Btn busy={busy === "domain"} onClick={() => run("domain", `/api/devices/${device.id}/actions`, { method: "POST", body: { action: "remove-domain" } }, `Disconnected from ${org().adDomain}.`)}>
              Disconnect
            </Btn>
          ) : (
            <Btn primary busy={busy === "domain"} onClick={() => run("domain", `/api/devices/${device.id}/actions`, { method: "POST", body: { action: "join-domain" } }, `Joined ${org().adDomain}.`)}>
              Join domain
            </Btn>
          )
        }
      >
        <p className="text-xs text-slate-500">Mobile device management: {device.intuneEnrolled ? "enrolled in Microsoft Intune" : "not enrolled"} · compliance {device.complianceStatus.toLowerCase()}</p>
      </Card>
      <h2 className="mb-2 mt-4 text-sm font-semibold">Other users</h2>
      {device.localUsers.map((u) => (
        <Card
          key={u.id}
          title={`${u.username}${u.fullName ? ` — ${u.fullName}` : ""}`}
          subtitle={`Local account · ${u.isLocalAdmin ? "Administrator" : "Standard user"}`}
          right={
            <div className="flex items-center gap-3">
              <Btn busy={busy === `adm-${u.id}`} onClick={() => run(`adm-${u.id}`, `/api/devices/${device.id}/local-users`, { method: "PATCH", body: { username: u.username, isLocalAdmin: !u.isLocalAdmin } }, `${u.username} is now ${u.isLocalAdmin ? "a standard user" : "an administrator"}.`)}>
                {u.isLocalAdmin ? "Make standard user" : "Make administrator"}
              </Btn>
              <Toggle label={`${u.username} enabled`} on={u.enabled} disabled={busy === `en-${u.id}`} onChange={(v) => run(`en-${u.id}`, `/api/devices/${device.id}/local-users`, { method: "PATCH", body: { username: u.username, enabled: v } }, `${u.username} ${v ? "enabled" : "disabled"}.`)} />
            </div>
          }
        />
      ))}
    </>
  );
}

// ── Privacy & security > Windows Security ─────────────────────────────────────

export function SecurityPage({ device, reload }: PageProps) {
  const { busy, run } = useAction(reload);
  const defender = svc(device, "WinDefend");
  const firewall = svc(device, "MpsSvc");
  const setService = (name: string, on: boolean, label: string) => run(name, `/api/devices/${device.id}/services/${name}`, { method: "PATCH", body: { status: on ? "Running" : "Stopped" } }, `${label} turned ${on ? "on" : "off"}. Sync the device in Intune to update its compliance.`);
  return (
    <>
      <p className="mb-3 text-xs text-slate-500">Windows Security. Turning protection off makes the device noncompliant at its next Intune check-in.</p>
      <Card title="Virus & threat protection" subtitle={`Microsoft Defender Antivirus (WinDefend) — ${defender?.status ?? "not installed"}`} right={<div className="flex items-center gap-3"><Shield size={16} className={defender?.status === "Running" ? "text-emerald-600" : "text-red-600"} />{defender && <Toggle label="Real-time protection" on={defender.status === "Running"} disabled={busy === "WinDefend"} onChange={(v) => setService("WinDefend", v, "Real-time protection")} />}</div>} />
      <Card title="Firewall & network protection" subtitle={`Windows Defender Firewall (MpsSvc) — ${firewall?.status ?? "not installed"}`} right={<div className="flex items-center gap-3"><Flame size={16} className={firewall?.status === "Running" ? "text-emerald-600" : "text-red-600"} />{firewall && <Toggle label="Windows Defender Firewall" on={firewall.status === "Running"} disabled={busy === "MpsSvc"} onChange={(v) => setService("MpsSvc", v, "Windows Defender Firewall")} />}</div>}>
        <table className="w-full text-xs">
          <thead className="text-left text-slate-500">
            <tr>
              <th className="py-1 font-medium">Rule</th>
              <th className="py-1 font-medium">Direction</th>
              <th className="py-1 font-medium">Action</th>
              <th className="py-1 font-medium">Port</th>
              <th className="py-1 text-right font-medium">Enabled</th>
            </tr>
          </thead>
          <tbody>
            {device.firewallRules.map((r) => (
              <tr key={r.id} className="border-t border-slate-100">
                <td className="py-1.5 pr-2">{r.name}</td>
                <td>{r.direction}</td>
                <td className={r.action === "Block" ? "text-red-700" : ""}>{r.action}</td>
                <td className="font-mono">{r.protocol} {r.localPort ?? "Any"}</td>
                <td className="py-1 text-right">
                  <div className="flex justify-end">
                    <Toggle label={`Rule ${r.name}`} on={r.enabled} disabled={busy === r.id} onChange={(v) => run(r.id, `/api/devices/${device.id}/firewall-rules/${r.id}`, { method: "PATCH", body: { enabled: v } }, `Rule "${r.name}" ${v ? "enabled" : "disabled"}.`)} />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card
        title="Device encryption (BitLocker)"
        subtitle={device.encryptionEnabled ? "On — the recovery key is escrowed to Intune." : "Off — the drive is not encrypted."}
        right={
          <div className="flex items-center gap-3">
            <Lock size={16} className={device.encryptionEnabled ? "text-emerald-600" : "text-red-600"} />
            {!device.encryptionEnabled && (
              <Btn primary busy={busy === "bitlocker"} onClick={() => run("bitlocker", `/api/devices/${device.id}/actions`, { method: "POST", body: { action: "enable-bitlocker" } }, "BitLocker turned on.")}>
                Turn on
              </Btn>
            )}
          </div>
        }
      />
    </>
  );
}

// ── Windows Update ─────────────────────────────────────────────────────────────

interface UpdateRow {
  kb: string;
  title: string;
  classification: string;
  optional?: boolean;
  requiresRestart: boolean;
  sizeMB: number;
  status: "Available" | "PendingRestart" | "Installed" | "Failed";
  installedAt: string | null;
}
interface UpdateState {
  osVersion: string;
  lastUpdateCheck: string | null;
  pausedUntil: string | null;
  serviceRunning: boolean;
  online: boolean;
  upToDate: boolean;
  restartRequired: boolean;
  available: UpdateRow[];
  history: UpdateRow[];
}

export function WindowsUpdatePage({ device, reload }: PageProps) {
  const [state, setState] = useState<UpdateState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pauseDays, setPauseDays] = useState("7");
  const [showHistory, setShowHistory] = useState(false);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${device.id}/updates`);
    if (res.ok) setState((await res.json()).updates);
  }, [device.id]);
  const after = useCallback(async () => {
    await load();
    await reload();
  }, [load, reload]);
  const { busy: restarting, run } = useAction(after);
  const push = useToastStore((s) => s.push);
  const [acting, setActing] = useState<string | null>(null);
  const busy = acting ?? restarting;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount / device change
    load();
  }, [load]);

  /** Scan/install/pause errors stay on the page (like Windows), not just in a toast. */
  async function act(key: string, body: Record<string, unknown>, success: string) {
    setError(null);
    setActing(key);
    try {
      const res = await fetch(`/api/devices/${device.id}/updates`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "Windows Update failed.");
        await load();
        return;
      }
      setState(data.updates);
      push("success", success);
      await reload();
    } finally {
      setActing(null);
    }
  }

  if (!state) return <p className="text-sm text-slate-500">Loading…</p>;
  const required = state.available.filter((u) => !u.optional && u.status !== "PendingRestart");
  const optional = state.available.filter((u) => u.optional && u.status !== "PendingRestart");
  const headline = error
    ? "There were problems installing updates"
    : state.pausedUntil
      ? `Updates paused until ${new Date(state.pausedUntil).toLocaleDateString()}`
      : state.restartRequired
        ? "Restart required"
        : required.length
          ? "Updates available"
          : state.upToDate
            ? "You're up to date"
            : "Check for updates to see what's available";

  return (
    <>
      <Card
        title={headline}
        subtitle={`Windows 11 ${state.osVersion} · Last checked: ${state.lastUpdateCheck ? new Date(state.lastUpdateCheck).toLocaleString() : "never"}`}
        right={
          <div className="flex flex-wrap justify-end gap-2">
            {state.restartRequired && (
              <Btn primary busy={busy === "restart"} onClick={() => run("restart", `/api/devices/${device.id}/actions`, { method: "POST", body: { action: "restart" } }, `${device.hostname} restarted — updates finished installing.`)}>
                Restart now
              </Btn>
            )}
            {required.length > 0 && !state.pausedUntil && (
              <Btn primary busy={busy === "install"} onClick={() => act("install", { action: "install" }, "Updates installed.")}>
                Install all
              </Btn>
            )}
            <Btn busy={busy === "check"} disabled={!!state.pausedUntil} onClick={() => act("check", { action: "check" }, "Checked for updates.")}>
              Check for updates
            </Btn>
          </div>
        }
      >
        {error && (
          <p className="flex items-start gap-1.5 rounded bg-red-50 p-2 text-xs text-red-800" role="alert">
            <XCircle size={13} className="mt-0.5 shrink-0" /> {error}
          </p>
        )}
        {!error && state.upToDate && !state.restartRequired && <p className="flex items-center gap-1.5 text-xs text-emerald-700"><CheckCircle2 size={13} /> Every required update is installed.</p>}
      </Card>
      {[...state.available.filter((u) => u.status === "PendingRestart"), ...required].map((u) => (
        <Card key={u.kb} title={u.title} subtitle={`${u.classification} · ${u.sizeMB >= 1000 ? `${(u.sizeMB / 1000).toFixed(1)} GB` : `${u.sizeMB} MB`}`} right={<span className="text-xs text-slate-600">{u.status === "PendingRestart" ? "Pending restart" : u.status === "Failed" ? "Install error" : "Pending install"}</span>} />
      ))}
      {optional.length > 0 && (
        <>
          <h2 className="mb-2 mt-4 text-sm font-semibold">Optional updates</h2>
          {optional.map((u) => (
            <Card
              key={u.kb}
              title={u.title}
              subtitle={`${u.classification} · ${u.sizeMB >= 1000 ? `${(u.sizeMB / 1000).toFixed(1)} GB` : `${u.sizeMB} MB`}`}
              right={
                <Btn busy={busy === u.kb} disabled={!!state.pausedUntil} onClick={() => act(u.kb, { action: "install", kbs: [u.kb] }, `${u.kb} installed${u.requiresRestart ? " — restart to finish" : ""}.`)}>
                  Download &amp; install
                </Btn>
              }
            />
          ))}
        </>
      )}
      <h2 className="mb-2 mt-4 text-sm font-semibold">More options</h2>
      <Card
        title="Pause updates"
        subtitle={state.pausedUntil ? `Paused until ${new Date(state.pausedUntil).toLocaleDateString()}` : "Temporarily stop scans and installs on this device."}
        right={
          state.pausedUntil ? (
            <Btn busy={busy === "resume"} onClick={() => act("resume", { action: "resume" }, "Updates resumed.")}>
              Resume updates
            </Btn>
          ) : (
            <div className="flex gap-2">
              <select value={pauseDays} onChange={(e) => setPauseDays(e.target.value)} aria-label="Pause duration" className="h-8 rounded border border-slate-300 px-2 text-xs">
                {[7, 14, 21, 28, 35].map((d) => (
                  <option key={d} value={d}>
                    Pause for {d / 7} week{d > 7 ? "s" : ""}
                  </option>
                ))}
              </select>
              <Btn busy={busy === "pause"} onClick={() => act("pause", { action: "pause", days: Number(pauseDays) }, "Updates paused.")}>
                Pause
              </Btn>
            </div>
          )
        }
      />
      <Card title="Update history" subtitle={`${state.history.length} installed update(s)`} right={<Btn onClick={() => setShowHistory((v) => !v)}>{showHistory ? "Hide" : "Show"}</Btn>}>
        {showHistory && (
          <ul className="space-y-1 text-xs" data-testid="update-history">
            {state.history.map((u) => (
              <li key={u.kb} className="flex justify-between gap-3 border-t border-slate-100 pt-1">
                <span>{u.title}</span>
                <span className="shrink-0 text-slate-500">Installed {u.installedAt ? new Date(u.installedAt).toLocaleDateString() : ""}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
