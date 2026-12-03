"use client";

import DeviceHardwareSummary from "./DeviceHardwareSummary";
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  Loader2,
  RefreshCw,
  Power,
  Pencil,
  Archive,
  Trash2,
  Eraser,
  KeyRound,
  ShieldCheck,
  ShieldAlert,
  Eye,
  EyeOff,
  PackagePlus,
  PackageX,
  Link2,
  Unlink2,
  Laptop,
} from "lucide-react";
import type { DeviceDetail as DeviceDetailType, PolicyCheck } from "./types";
import { useToastStore } from "@/store/toastStore";
import { useWindowStore } from "@/store/windowStore";
import { useRemoteDesktopStore } from "@/store/remoteDesktopStore";
import { launchApp } from "@/components/desktop/appRegistry";
import { remoteDesktopSupport } from "@/lib/remoteSupport";

/** A row of the organization's software catalog (/api/software-catalog). */
interface CatalogApp {
  id: string;
  name: string;
  publisher: string;
  version: string;
  availableInIntune: boolean;
  requiredLicenseSku: string | null;
  requiredGroupName: string | null;
}

function requirementLabel(a: CatalogApp) {
  if (!a.availableInIntune) return "not packaged for Intune";
  if (a.requiredLicenseSku) return `needs ${a.requiredLicenseSku} license`;
  if (a.requiredGroupName) return `needs ${a.requiredGroupName} approval`;
  return null;
}

export default function DeviceDetail({ deviceId, onBack, onChanged }: { deviceId: string; onBack: () => void; onChanged: () => void }) {
  const [device, setDevice] = useState<DeviceDetailType | null>(null);
  const [checks, setChecks] = useState<PolicyCheck[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newHostname, setNewHostname] = useState("");
  const [deploying, setDeploying] = useState(false);
  const [deployBusy, setDeployBusy] = useState(false);
  const [catalog, setCatalog] = useState<CatalogApp[]>([]);
  const [selectedCatalogApp, setSelectedCatalogApp] = useState<string>("");
  const [uninstallBusy, setUninstallBusy] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);
  // Coming back to this window shows anything changed meanwhile (e.g. in a remote session).
  const inFront = useWindowStore((s) => s.windows.filter((w) => !w.minimized).reduce<{ appId: string; zIndex: number } | null>((top, w) => (!top || w.zIndex > top.zIndex ? w : top), null)?.appId === "intune");

  function openRemoteDesktop() {
    if (!device) return;
    useRemoteDesktopStore.getState().requestConnection(device.id, device.hostname);
    launchApp("remote-desktop");
  }

  async function load() {
    const res = await fetch(`/api/devices/${deviceId}`);
    const data = await res.json();
    if (res.ok) setDevice(data.device);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  useEffect(() => {
    if (!inFront) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refresh when the window returns to the front
    load();
    onChanged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inFront]);

  useEffect(() => {
    fetch("/api/software-catalog")
      .then((r) => r.json())
      .then((data: { apps: CatalogApp[] }) => {
        setCatalog(data.apps);
        setSelectedCatalogApp((cur) => cur || data.apps.find((a) => a.availableInIntune)?.name || "");
      })
      .catch(() => undefined);
  }, []);

  async function runAction(action: string, body: Record<string, unknown> = {}) {
    setBusy(action);
    const res = await fetch(`/api/devices/${deviceId}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...body }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Action failed");
      return;
    }
    if (action === "sync") {
      setChecks(data.checks);
      push(data.device.complianceStatus === "COMPLIANT" ? "success" : "error", `Sync complete — device is ${data.device.complianceStatus.replaceAll("_", " ")}.`);
    } else if (action === "reset-passcode") {
      push("success", `New passcode generated: ${data.newPasscode} (shown once — not stored).`);
    } else {
      push("success", `${action.replaceAll("-", " ")} completed for ${device?.hostname}.`);
    }
    setRenaming(false);
    await load();
    onChanged();
  }

  async function deployNow() {
    const catalogEntry = catalog.find((a) => a.name === selectedCatalogApp);
    if (!catalogEntry) return;
    setDeployBusy(true);
    const res = await fetch(`/api/devices/${deviceId}/software`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appName: catalogEntry.name }),
    });
    const data = await res.json();
    setDeployBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "Deployment failed");
      return;
    }
    if (data.installation.status === "FAILED") {
      push("error", `${catalogEntry.name} deployment failed: ${data.installation.errorMessage ?? "see the device's installed apps"}`);
    } else {
      push("success", `${catalogEntry.name} deployed to ${device?.hostname}.`);
      setDeploying(false);
    }
    await load();
  }

  async function uninstallNow(installationId: string, appName: string) {
    if (!confirm(`Uninstall ${appName} from ${device?.hostname}?`)) return;
    setUninstallBusy(installationId);
    const res = await fetch(`/api/devices/${deviceId}/software/${installationId}`, { method: "DELETE" });
    const data = await res.json();
    setUninstallBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Uninstall failed");
      return;
    }
    push("success", `${appName} uninstalled from ${device?.hostname}.`);
    await load();
  }

  async function deleteDevice() {
    if (!device || !confirm(`Permanently delete ${device.hostname} from Intune/AD? This cannot be undone.`)) return;
    setBusy("delete");
    const res = await fetch(`/api/devices/${deviceId}`, { method: "DELETE" });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Delete failed");
      return;
    }
    push("success", `${device.hostname} deleted.`);
    onChanged();
    onBack();
  }

  if (!device) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 className="animate-spin" size={20} />
      </div>
    );
  }

  const remoteSupport = remoteDesktopSupport(device);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} className="rounded p-1 hover:bg-slate-200">
          <ArrowLeft size={16} />
        </button>
        <div>
          <p className="font-mono text-sm font-semibold text-slate-800">{device.hostname}</p>
          <p className="text-[11px] text-slate-500">
            {device.assignedEmployee?.displayName ?? "Unassigned"} · {device.operatingSystem} {device.osVersion} ·{" "}
            {device.retired ? "Retired" : device.complianceStatus.replaceAll("_", " ")}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap justify-end gap-1.5">
          <button
            onClick={openRemoteDesktop}
            disabled={!remoteSupport.supported}
            title={remoteSupport.reason ?? `Connect to ${device.hostname} with Remote Desktop`}
            data-testid="intune-remote-desktop"
            className="flex items-center gap-1.5 rounded bg-blue-700 px-2 py-1.5 text-[11px] font-medium text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Laptop size={11} /> Remote Desktop
          </button>
          {!device.remoteDesktopEnabled && remoteSupport.supported && <ActionBtn icon={Laptop} label="Enable Remote Desktop" busy={busy === "enable-remote-desktop"} onClick={() => runAction("enable-remote-desktop")} tone="success" />}
          {!device.intuneEnrolled && <ActionBtn icon={RefreshCw} label="Enroll" busy={busy === "enroll"} onClick={() => runAction("enroll")} />}
          <ActionBtn icon={RefreshCw} label="Sync" busy={busy === "sync"} onClick={() => runAction("sync")} />
          <ActionBtn icon={Power} label="Restart" busy={busy === "restart"} onClick={() => runAction("restart")} />
          <ActionBtn icon={Pencil} label="Rename" busy={busy === "rename"} onClick={() => setRenaming((r) => !r)} />
          <ActionBtn icon={KeyRound} label="Reset Passcode" busy={busy === "reset-passcode"} onClick={() => runAction("reset-passcode")} />
          {!device.encryptionEnabled && (
            <ActionBtn icon={ShieldCheck} label="Enable BitLocker" busy={busy === "enable-bitlocker"} onClick={() => runAction("enable-bitlocker")} tone="success" />
          )}
          <ActionBtn icon={ShieldCheck} label="Rotate BitLocker Key" busy={busy === "rotate-bitlocker"} onClick={() => runAction("rotate-bitlocker")} />
          {device.domainJoined ? (
            <ActionBtn
              icon={Unlink2}
              label="Remove from Domain"
              busy={busy === "remove-domain"}
              onClick={() => confirm(`Remove ${device.hostname} from the domain? Domain accounts will no longer be able to authenticate on this device until it's rejoined.`) && runAction("remove-domain")}
              tone="warning"
            />
          ) : (
            <ActionBtn icon={Link2} label="Join Domain" busy={busy === "join-domain"} onClick={() => runAction("join-domain")} />
          )}
          <ActionBtn icon={Eraser} label="Wipe" busy={busy === "wipe"} onClick={() => confirm(`Wipe ${device.hostname}? This removes all installed apps and resets device state.`) && runAction("wipe")} tone="warning" />
          <ActionBtn icon={Archive} label="Retire" busy={busy === "retire"} onClick={() => confirm(`Retire ${device.hostname}?`) && runAction("retire")} tone="danger" />
          <ActionBtn icon={Trash2} label="Delete" busy={busy === "delete"} onClick={deleteDevice} tone="danger" />
        </div>
      </div>

      {remoteSupport.reason && <p className="border-b border-slate-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800">{remoteSupport.reason}</p>}

      {renaming && (
        <div className="flex items-center gap-2 border-b border-slate-200 bg-blue-50 px-4 py-2">
          <span className="text-xs font-medium text-slate-700">New hostname:</span>
          <input
            value={newHostname}
            onChange={(e) => setNewHostname(e.target.value)}
            placeholder={device.hostname}
            className="flex-1 rounded border border-slate-300 px-2 py-1 text-xs"
          />
          <button
            onClick={() => newHostname.trim() && runAction("rename", { hostname: newHostname.trim() })}
            disabled={!newHostname.trim() || busy === "rename"}
            className="rounded bg-blue-700 px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50"
          >
            Confirm
          </button>
          <button onClick={() => setRenaming(false)} className="text-xs text-slate-500">
            Cancel
          </button>
        </div>
      )}

      <div className="mrta-scroll flex-1 overflow-auto p-4 text-sm">
        {checks && (
          <div className="mb-4">
            <p className="mb-1 text-xs font-medium text-slate-500">Policy compliance — last sync</p>
            <div className="space-y-1">
              {checks.map((c, i) => (
                <div
                  key={i}
                  className={`flex items-start gap-2 rounded border px-2 py-1.5 text-xs ${
                    c.compliant ? "border-emerald-200 bg-emerald-50" : "border-red-200 bg-red-50"
                  }`}
                >
                  {c.compliant ? <ShieldCheck size={13} className="mt-0.5 shrink-0 text-emerald-600" /> : <ShieldAlert size={13} className="mt-0.5 shrink-0 text-red-600" />}
                  <div>
                    <p className="font-medium text-slate-700">
                      {c.policyName} <span className="text-slate-400">({c.policyType.replaceAll("_", " ")})</span>
                    </p>
                    <p className="text-slate-600">{c.reason}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="mb-4 grid grid-cols-3 gap-4">
          <Field label="CPU" value={device.cpu} />
          <Field label="RAM" value={`${device.ramGB} GB`} />
          <Field label="Storage" value={`${device.storageGB} GB`} />
          <Field label="IP address" value={device.ipAddress ?? "—"} mono />
          <Field label="MAC address" value={device.macAddress ?? "—"} mono />
          <Field label="DNS servers" value={device.dnsServers} mono />
          <Field label="Enrollment date" value={device.enrollmentDate ? new Date(device.enrollmentDate).toLocaleDateString() : "—"} />
          <Field label="Last update check" value={device.lastUpdateCheck ? new Date(device.lastUpdateCheck).toLocaleDateString() : "Never"} />
          <Field label="Domain joined" value={device.domainJoined ? "Yes" : "No"} />
          <Field label="Encryption" value={device.encryptionEnabled ? "Enabled" : "Disabled"} valueClass={device.encryptionEnabled ? "text-emerald-600" : "text-red-600"} />
          <div>
            <p className="text-[11px] font-medium text-slate-500">BitLocker recovery key</p>
            <div className="flex items-center gap-2">
              <p className="font-mono text-xs text-slate-800">{showKey ? device.bitlockerRecoveryKey ?? "—" : "••••-••••-••••-••••"}</p>
              <button onClick={() => setShowKey((s) => !s)} className="text-slate-400 hover:text-slate-700">
                {showKey ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            </div>
          </div>
        </div>

        <DeviceHardwareSummary deviceId={deviceId} primaryUserId={device.assignedEmployee?.id ?? null} onSetPrimaryUser={(employeeId) => runAction("set-primary-user", { employeeId })} />

        <div className="mb-4">
          <p className="mb-1 text-xs font-medium text-slate-500">Windows services</p>
          <div className="grid grid-cols-2 gap-1">
            {device.services.map((s) => (
              <div key={s.id} className="flex justify-between rounded border border-slate-100 px-2 py-1 text-xs">
                <span>{s.displayName}</span>
                <span className={s.status === "Running" ? "text-emerald-600" : "text-red-600"}>{s.status}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="mb-4">
          <div className="mb-1 flex items-center justify-between">
            <p className="text-xs font-medium text-slate-500">Installed applications</p>
            <button
              onClick={() => setDeploying((d) => !d)}
              className="flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:text-blue-900"
            >
              <PackagePlus size={12} /> Deploy app
            </button>
          </div>

          {deploying && (
            <div className="mb-2 flex items-center gap-2 rounded border border-blue-200 bg-blue-50 px-2 py-1.5">
              <select
                value={selectedCatalogApp}
                onChange={(e) => setSelectedCatalogApp(e.target.value)}
                className="flex-1 rounded border border-slate-300 bg-white px-1.5 py-1 text-xs"
              >
                {catalog.map((a) => (
                  <option key={a.id} value={a.name} disabled={!a.availableInIntune}>
                    {a.name} ({a.version}){requirementLabel(a) ? ` — ${requirementLabel(a)}` : ""}
                  </option>
                ))}
              </select>
              <button
                onClick={deployNow}
                disabled={deployBusy || !selectedCatalogApp}
                className="flex items-center gap-1 rounded bg-blue-700 px-2 py-1 text-[11px] font-medium text-white disabled:opacity-60"
              >
                {deployBusy ? <Loader2 size={11} className="animate-spin" /> : null}
                Deploy
              </button>
              <button onClick={() => setDeploying(false)} className="text-[11px] text-slate-500">
                Cancel
              </button>
            </div>
          )}

          {device.installedApps.length === 0 && !deploying && (
            <p className="text-xs text-slate-400">No applications deployed via Intune to this device yet.</p>
          )}
          {device.installedApps.map((a) => (
            <div key={a.id} className="flex items-center justify-between rounded border border-slate-100 px-2 py-1 text-xs">
              <span>
                {a.appName} {a.version}
                {a.status === "FAILED" && a.errorMessage && <span className="ml-1.5 text-[10px] text-red-500">— {a.errorMessage}</span>}
              </span>
              <div className="flex items-center gap-2">
                <span className={a.status === "SUCCEEDED" ? "text-emerald-600" : a.status === "FAILED" ? "text-red-600" : "text-slate-500"}>
                  {a.status.replaceAll("_", " ")}
                </span>
                <button
                  onClick={() => uninstallNow(a.id, a.appName)}
                  disabled={uninstallBusy === a.id}
                  className="flex items-center gap-1 text-slate-400 hover:text-red-600 disabled:opacity-60"
                  aria-label={`Uninstall ${a.appName}`}
                >
                  {uninstallBusy === a.id ? <Loader2 size={11} className="animate-spin" /> : <PackageX size={11} />}
                </button>
              </div>
            </div>
          ))}
        </div>

        {device.eventLogs.length > 0 && (
          <div>
            <p className="mb-1 text-xs font-medium text-slate-500">Recent event log entries</p>
            {device.eventLogs.slice(0, 10).map((e) => (
              <div key={e.id} className="rounded border border-slate-100 px-2 py-1 text-xs">
                <span className={e.level === "Error" || e.level === "Critical" ? "text-red-600" : "text-slate-500"}>{e.level}</span>{" "}
                <span className="text-slate-400">· {e.source} ({e.eventId}) ·</span> {e.message}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Field({ label, value, mono, valueClass }: { label: string; value: string; mono?: boolean; valueClass?: string }) {
  return (
    <div>
      <p className="text-[11px] font-medium text-slate-500">{label}</p>
      <p className={`text-sm text-slate-800 ${mono ? "font-mono text-xs" : ""} ${valueClass ?? ""}`}>{value}</p>
    </div>
  );
}

function ActionBtn({
  icon: Icon,
  label,
  onClick,
  busy,
  tone = "default",
}: {
  icon: typeof Power;
  label: string;
  onClick: () => void;
  busy?: boolean;
  tone?: "default" | "danger" | "warning" | "success";
}) {
  const tones: Record<string, string> = {
    default: "bg-slate-700 hover:bg-slate-800",
    success: "bg-emerald-600 hover:bg-emerald-700",
    danger: "bg-red-600 hover:bg-red-700",
    warning: "bg-amber-600 hover:bg-amber-700",
  };
  return (
    <button onClick={onClick} disabled={busy} className={`flex items-center gap-1.5 rounded px-2 py-1.5 text-[11px] font-medium text-white disabled:opacity-60 ${tones[tone]}`}>
      {busy ? <Loader2 size={11} className="animate-spin" /> : <Icon size={11} />}
      {label}
    </button>
  );
}
