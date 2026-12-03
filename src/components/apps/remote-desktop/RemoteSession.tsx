"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { MonitorX, Loader2, Wifi, Cable, CheckCircle2, XCircle, Power, TriangleAlert, Unplug } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { TaskManagerTab, DiskManagementTab, FileExplorerTab } from "@/components/apps/remote-desktop/WorkstationTools";
import { DeviceManagerList, RegistryEditorTab } from "@/components/apps/remote-desktop/DeviceTools";
import RemoteDesktopShell from "@/components/apps/remote-desktop/RemoteDesktopShell";
import SystemToolsApp from "@/components/apps/remote-desktop/SystemToolsApp";
import HardwareDiagnosticsApp from "@/components/apps/remote-desktop/HardwareDiagnosticsApp";
import { confirmRisk } from "@/store/riskStore";
import SettingsApp from "@/components/apps/settings/SettingsApp";
import { INITIAL_REMOTE_DESKTOP, remoteDesktopReducer, type RemoteAppId } from "@/lib/remoteWindowManager";
import { remoteAppsForDevice } from "@/lib/remoteApps";
import InstalledAppWindow from "@/components/apps/remote-desktop/InstalledAppWindow";
import type { RemoteAccessResult, RemoteSessionMode } from "@/server/services/remoteAccessService";
import { srv } from "@/lib/org";

interface SessionDevice {
  id: string;
  hostname: string;
  assignedEmployee: { id: string; displayName: string } | null;
  ipAddress: string | null;
  macAddress: string | null;
  dnsServers: string;
  ethernetEnabled: boolean;
  ethernetCableConnected?: boolean;
  wifiEnabled: boolean;
  onlineStatus: string;
  cpu: string;
  ramGB: number;
  storageGB: number;
  operatingSystem: string;
  osVersion: string;
  installedApps: { appName: string; status: string; version: string }[];
  services: { id: string; serviceName: string; displayName: string; status: string; startType: string }[];
  eventLogs: { id: string; timestamp: string; level: string; source: string; eventId: number; message: string }[];
  firewallRules: { id: string; name: string; direction: string; action: string; protocol: string; localPort: string | null; enabled: boolean }[];
}

const CORPORATE_DNS = "10.10.1.10,10.10.1.11";

const CHECK_INTERVAL_MS = 10_000;

export default function RemoteSession({
  deviceId,
  mode,
  warnings,
  onDisconnect,
  onSessionChange,
}: {
  deviceId: string;
  mode: RemoteSessionMode;
  warnings: string[];
  onDisconnect: () => void;
  onSessionChange: (mode: RemoteSessionMode, warnings: string[]) => void;
}) {
  const [device, setDevice] = useState<SessionDevice | null>(null);
  const [desktop, dispatch] = useReducer(remoteDesktopReducer, INITIAL_REMOTE_DESKTOP);
  const [revision, setRevision] = useState(0);
  const [lost, setLost] = useState<RemoteAccessResult | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [dnsInput, setDnsInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const push = useToastStore((s) => s.push);
  // Shortcuts, Start menu and search all come from this computer's own inventory.
  const apps = useMemo(() => (device ? remoteAppsForDevice(device) : []), [device]);

  // Read the latest values from the timer and after changes, without restarting the timer.
  const latest = useRef({ mode, warnings, onSessionChange });
  useEffect(() => {
    latest.current = { mode, warnings, onSessionChange };
  });

  /** Can this session still reach the computer? A change in the session can end it. */
  const checkConnection = useCallback(async () => {
    try {
      const res = await fetch(`/api/devices/${deviceId}/remote-session?mode=${latest.current.mode}`);
      if (!res.ok) return;
      const result: RemoteAccessResult = await res.json();
      setLost(result.ok ? null : result);
      if (result.ok && result.warnings.join() !== latest.current.warnings.join()) latest.current.onSessionChange(latest.current.mode, result.warnings);
    } catch {
      // The simulator server didn't answer. That says nothing about the remote computer.
    }
  }, [deviceId]);

  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${deviceId}`);
    const data = await res.json();
    if (res.ok) {
      setDevice(data.device);
      setDnsInput(data.device.dnsServers);
      setRevision((r) => r + 1);
    }
    await checkConnection();
  }, [deviceId, checkConnection]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
    const timer = setInterval(checkConnection, CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load, checkConnection]);

  async function reconnect(nextMode: RemoteSessionMode) {
    setReconnecting(true);
    const res = await fetch(`/api/devices/${deviceId}/remote-session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "connect", mode: nextMode }) });
    setReconnecting(false);
    if (!res.ok) {
      push("error", "Couldn't reach the simulator to reconnect.");
      return;
    }
    const result: RemoteAccessResult = await res.json();
    if (result.ok) {
      latest.current.mode = nextMode;
      onSessionChange(nextMode, result.warnings);
      setLost(null);
      await load();
    } else setLost(result);
  }

  async function toggleAdapter(field: "ethernetEnabled" | "wifiEnabled", value: boolean) {
    if (!value && !(await confirmRisk("DEVICE_NETWORK_ADAPTER", `Disable the ${field === "ethernetEnabled" ? "Ethernet" : "Wi-Fi"} adapter on ${device?.hostname}?`, [deviceId]))) return;
    setBusy(field);
    const res = await fetch(`/api/devices/${deviceId}/network`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: value }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Failed to update adapter");
      return;
    }
    push("success", `${field === "ethernetEnabled" ? "Ethernet" : "Wi-Fi"} adapter ${value ? "enabled" : "disabled"}.`);
    setTestResult(null);
    await load();
  }

  async function reconnectCable() {
    setBusy("cable");
    const res = await fetch(`/api/devices/${deviceId}/onsite`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reconnect-cable" }) });
    const data = await res.json();
    setBusy(null);
    push(res.ok ? "success" : "error", data.message ?? data.error);
    await load();
  }

  async function saveDns() {
    if (!(await confirmRisk("DEVICE_DNS_CHANGE", `Change the DNS servers on ${device?.hostname}?`, [deviceId]))) return;
    setBusy("dns");
    const res = await fetch(`/api/devices/${deviceId}/network`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dnsServers: dnsInput }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Failed to update DNS");
      return;
    }
    push("success", "DNS servers updated.");
    setTestResult(null);
    await load();
  }

  function testConnection() {
    if (!device) return;
    if (!device.ethernetEnabled && !device.wifiEnabled) {
      setTestResult({ ok: false, message: "Test-NetConnection failed: no network adapter is enabled." });
      return;
    }
    if (device.dnsServers !== CORPORATE_DNS) {
      setTestResult({ ok: false, message: `nslookup ${srv("FS01")} failed: DNS servers (${device.dnsServers}) cannot resolve internal hostnames.` });
      return;
    }
    setTestResult({ ok: true, message: `Test-NetConnection ${srv("DC01")} -Port 389: TcpTestSucceeded. Domain connectivity is healthy.` });
  }

  async function setServiceStartType(serviceName: string, startType: string) {
    setBusy(serviceName);
    const res = await fetch(`/api/devices/${deviceId}/services/${serviceName}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ startType }) });
    const data = await res.json();
    setBusy(null);
    push(res.ok ? "success" : "error", res.ok ? `${data.service.displayName} startup type set to ${startType}.` : data.error ?? "Failed to change startup type");
    await load();
  }

  async function setServiceStatus(serviceName: string, status: "Running" | "Stopped") {
    if (status === "Stopped" && !(await confirmRisk("DEVICE_SERVICE_STOP", `Stop ${serviceName} on ${device?.hostname}?`, [deviceId]))) return;
    setBusy(serviceName);
    const res = await fetch(`/api/devices/${deviceId}/services/${serviceName}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Failed to update service");
      return;
    }
    push("success", `${data.service.displayName} is now ${status}.`);
    await load();
  }

  async function setFirewallRuleEnabled(ruleId: string, ruleName: string, enabled: boolean) {
    setBusy(ruleId);
    const res = await fetch(`/api/devices/${deviceId}/firewall-rules/${ruleId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Failed to update firewall rule");
      return;
    }
    push("success", `${ruleName} ${enabled ? "enabled" : "disabled"}.`);
    await load();
  }

  if (!device) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 className="animate-spin" size={20} />
      </div>
    );
  }

  function renderApp(id: RemoteAppId) {
    if (!device) return null;
    if (id.startsWith("app:")) {
      const key = id.slice(4);
      return <InstalledAppWindow deviceId={deviceId} appKey={key} iconKey={apps.find((a) => a.id === id)?.iconKey ?? "application"} revision={revision} />;
    }
    switch (id) {
      case "settings":
        return <SettingsApp deviceId={deviceId} revision={revision} onChanged={load} />;
      case "network":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-network">
            <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4 text-xs">
              <Field label="IPv4 address" value={device.ipAddress ?? "—"} />
              <Field label="MAC address" value={device.macAddress ?? "—"} />
              <Field label="Overall status" value={device.onlineStatus} valueClass={device.onlineStatus === "ONLINE" ? "text-emerald-600" : "text-red-600"} />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-600">DNS servers (comma-separated)</label>
              <div className="flex gap-2">
                <input value={dnsInput} onChange={(e) => setDnsInput(e.target.value)} className="flex-1 rounded border border-slate-300 px-2 py-1.5 text-xs font-mono" />
                <button onClick={saveDns} disabled={busy === "dns"} className="rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60">
                  {busy === "dns" ? <Loader2 size={12} className="animate-spin" /> : "Apply"}
                </button>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">Corporate standard: {CORPORATE_DNS}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={testConnection} className="rounded bg-slate-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800">
                Run Test-NetConnection
              </button>
              {device.ethernetCableConnected === false && (
                <>
                  <span className="text-xs font-medium text-red-700">Ethernet: Media disconnected</span>
                  <button onClick={reconnectCable} disabled={busy === "cable"} data-testid="reconnect-cable" className="rounded border border-slate-300 px-2 py-1.5 text-xs hover:bg-slate-50 disabled:opacity-50">Reconnect cable (on-site)</button>
                </>
              )}
            </div>
            {testResult && (
              <div className={`flex items-start gap-2 rounded border px-3 py-2 text-xs ${testResult.ok ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-red-200 bg-red-50 text-red-700"}`}>
                {testResult.ok ? <CheckCircle2 size={14} className="mt-0.5 shrink-0" /> : <XCircle size={14} className="mt-0.5 shrink-0" />}
                <span className="font-mono">{testResult.message}</span>
              </div>
            )}
          </div>
          </div>
        );
      case "devicemanager":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-devicemanager">
            <div className="space-y-4">
            <div className="grid grid-cols-3 gap-4 text-xs">
              <Field label="CPU" value={device.cpu} />
              <Field label="RAM" value={`${device.ramGB} GB`} />
              <Field label="Storage" value={`${device.storageGB} GB`} />
              <Field label="OS" value={`${device.operatingSystem} ${device.osVersion}`} />
            </div>
            <p className="text-xs font-medium text-slate-500">Network adapters</p>
            <AdapterRow icon={Cable} label="Ethernet" enabled={device.ethernetEnabled} busy={busy === "ethernetEnabled"} onToggle={(v) => toggleAdapter("ethernetEnabled", v)} />
            <AdapterRow icon={Wifi} label="Wi-Fi" enabled={device.wifiEnabled} busy={busy === "wifiEnabled"} onToggle={(v) => toggleAdapter("wifiEnabled", v)} />
            <DeviceManagerList deviceId={deviceId} onChanged={load} />
          </div>
          </div>
        );
      case "services":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-services">
            <div className="space-y-1">
            {device.services.map((s) => (
              <div key={s.id} className="flex items-center justify-between rounded border border-slate-100 px-3 py-2 text-xs">
                <div>
                  <p className="font-medium text-slate-800">{s.displayName}</p>
                  <p className="flex items-center gap-1 text-slate-400">
                    {s.serviceName} ·
                    <label className="flex items-center gap-1">
                      Startup:
                      <select
                        value={s.startType}
                        disabled={busy === s.serviceName}
                        onChange={(e) => setServiceStartType(s.serviceName, e.target.value)}
                        aria-label={`${s.displayName} startup type`}
                        className="rounded border border-slate-200 bg-white px-1 py-0.5 text-[11px] text-slate-700"
                      >
                        <option>Automatic</option>
                        <option>Manual</option>
                        <option>Disabled</option>
                      </select>
                    </label>
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span className={s.status === "Running" ? "text-emerald-600" : "text-red-600"}>{s.status}</span>
                  {s.status === "Running" ? (
                    <button
                      onClick={() => setServiceStatus(s.serviceName, "Stopped")}
                      disabled={busy === s.serviceName}
                      className="rounded bg-slate-700 px-2 py-1 text-[11px] font-medium text-white disabled:opacity-60"
                    >
                      Stop
                    </button>
                  ) : (
                    <button
                      onClick={() => setServiceStatus(s.serviceName, "Running")}
                      disabled={busy === s.serviceName}
                      className="rounded bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white disabled:opacity-60"
                    >
                      Start
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          </div>
        );
      case "firewall":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-firewall">
            <div className="space-y-1">
            {device.firewallRules.length === 0 && <p className="text-xs text-slate-400">No firewall rules recorded.</p>}
            {device.firewallRules.map((r) => (
              <div key={r.id} className="flex items-center justify-between rounded border border-slate-100 px-3 py-2 text-xs">
                <div>
                  <p className="font-medium text-slate-800">{r.name}</p>
                  <p className="text-slate-400">
                    {r.direction} · {r.action} · {r.protocol} · Port {r.localPort ?? "Any"}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span className={r.enabled ? "text-emerald-600" : "text-red-600"}>{r.enabled ? "Enabled" : "Disabled"}</span>
                  <button
                    onClick={() => setFirewallRuleEnabled(r.id, r.name, !r.enabled)}
                    disabled={busy === r.id}
                    className={`rounded px-2 py-1 text-[11px] font-medium text-white disabled:opacity-60 ${r.enabled ? "bg-red-600" : "bg-emerald-600"}`}
                  >
                    {r.enabled ? "Disable" : "Enable"}
                  </button>
                </div>
              </div>
            ))}
          </div>
          </div>
        );
      case "taskmanager":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-taskmanager">
            <TaskManagerTab deviceId={deviceId} onChanged={load} />
          </div>
        );
      case "disks":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-disks">
            <DiskManagementTab deviceId={deviceId} onChanged={load} />
          </div>
        );
      case "explorer":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-explorer">
            <FileExplorerTab deviceId={deviceId} />
          </div>
        );
      case "systemtools":
        return <SystemToolsApp deviceId={deviceId} onChanged={load} />;
      case "hardware":
        return <HardwareDiagnosticsApp deviceId={deviceId} />;
      case "registry":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-registry">
            <RegistryEditorTab deviceId={deviceId} onChanged={load} />
          </div>
        );
      case "eventviewer":
        return (
          <div className="mrta-scroll h-full overflow-auto p-4 text-sm" data-testid="remote-app-eventviewer">
            <div className="space-y-1">
            {device.eventLogs.length === 0 && <p className="text-xs text-slate-400">No event log entries recorded.</p>}
            {device.eventLogs.map((e) => (
              <div key={e.id} className="rounded border border-slate-100 px-2 py-1.5 text-xs">
                <p className="flex gap-2">
                  <span className={e.level === "Error" || e.level === "Critical" ? "font-medium text-red-600" : "text-slate-500"}>{e.level}</span>
                  <span className="text-slate-400">
                    {new Date(e.timestamp).toLocaleString()} · {e.source} (Event ID {e.eventId})
                  </span>
                </p>
                <p className="text-slate-700">{e.message}</p>
              </div>
            ))}
          </div>
          </div>
        );
    }
  }

  return (
    <div className="relative flex h-full flex-col">
      <div className="flex items-center gap-3 border-b-2 border-blue-600 bg-blue-900 px-4 py-2.5 text-white">
        <Power size={14} className="text-emerald-400" />
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold" data-testid="remote-session-host">
            {mode === "oob" ? "Out-of-band console" : "Remote session"}: {device.hostname}
          </p>
          <p className="truncate text-[11px] text-blue-200">
            {device.assignedEmployee?.displayName ?? "Unassigned"}&rsquo;s workstation — this is NOT your admin desktop
          </p>
        </div>
        <button onClick={onDisconnect} data-testid="remote-disconnect" className="ml-auto flex shrink-0 items-center gap-1.5 rounded bg-red-600 px-2.5 py-1.5 text-xs font-medium hover:bg-red-700">
          <MonitorX size={13} /> Disconnect
        </button>
      </div>
      {warnings.map((w) => (
        <p key={w} data-testid="remote-warning" className="flex items-center gap-1.5 border-b border-amber-200 bg-amber-50 px-4 py-1 text-xs text-amber-800">
          <TriangleAlert size={12} className="shrink-0" /> {w}
        </p>
      ))}

      <RemoteDesktopShell state={desktop} dispatch={dispatch} hostname={device.hostname} deviceId={deviceId} apps={apps} renderApp={renderApp} />

      {lost && (
        <div className="absolute inset-0 z-[100000] flex items-center justify-center bg-black/50 p-4">
          <div role="alertdialog" aria-label="Connection lost" data-testid="remote-connection-lost" className="w-full max-w-md rounded-lg bg-white p-5 shadow-2xl">
            <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Unplug size={18} className="text-red-600" /> Connection to {device.hostname} lost
            </h2>
            <p className="text-xs text-slate-600">{lost.message}</p>
            <p className="mt-2 text-xs text-slate-500">Your open windows are kept if you reconnect.</p>
            <div className="mt-4 flex flex-wrap justify-end gap-2 text-xs">
              <button onClick={onDisconnect} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50">
                Close session
              </button>
              <button disabled={reconnecting} onClick={() => reconnect(mode)} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50 disabled:opacity-50">
                Reconnect
              </button>
              {lost.outOfBandAvailable && (
                <button disabled={reconnecting} data-testid="remote-lost-oob" onClick={() => reconnect("oob")} className="rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50">
                  Open out-of-band console
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({ label, value, valueClass }: { label: string; value: string; valueClass?: string }) {
  return (
    <div>
      <p className="text-[11px] font-medium text-slate-500">{label}</p>
      <p className={`font-mono text-slate-800 ${valueClass ?? ""}`}>{value}</p>
    </div>
  );
}

function AdapterRow({
  icon: Icon,
  label,
  enabled,
  busy,
  onToggle,
}: {
  icon: typeof Wifi;
  label: string;
  enabled: boolean;
  busy: boolean;
  onToggle: (value: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between rounded border border-slate-100 px-3 py-2 text-xs">
      <span className="flex items-center gap-2">
        <Icon size={13} className={enabled ? "text-emerald-600" : "text-slate-400"} />
        {label}
      </span>
      <div className="flex items-center gap-2">
        <span className={enabled ? "text-emerald-600" : "text-red-600"}>{enabled ? "Enabled" : "Disabled"}</span>
        <button
          onClick={() => onToggle(!enabled)}
          disabled={busy}
          className={`rounded px-2 py-1 text-[11px] font-medium text-white disabled:opacity-60 ${enabled ? "bg-red-600" : "bg-emerald-600"}`}
        >
          {enabled ? "Disable" : "Enable"}
        </button>
      </div>
    </div>
  );
}
