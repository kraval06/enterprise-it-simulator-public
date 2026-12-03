"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, Folder, FolderOpen, RefreshCw, Ban } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { confirmRisk } from "@/store/riskStore";
import { DEVICE_CATEGORIES } from "@/lib/driverCatalog";

interface DriverRow {
  id: string | null;
  instanceId: string;
  friendlyName: string;
  deviceClass: string;
  provider: string;
  version: string;
  driverDate: string | null;
  previousVersion: string | null;
  enabled: boolean;
  problemCode: number;
  status: string;
  note: string | null;
  canUpdate: boolean;
  manufacturer: string;
  hardwareId: string;
  pendingVersion: string | null;
  hardwareFailed: boolean;
  events: { timestamp: string; level: string; eventId: number; message: string }[];
}

interface DriverPackageRow {
  id: string;
  deviceName: string;
  provider: string;
  version: string;
  date: string | null;
  compatible: boolean;
  requiresRestart: boolean;
  known: string | null;
}

/** Device Manager: the computer's hardware by category, a Properties window, and the driver actions. */
export function DeviceManagerList({ deviceId, onChanged }: { deviceId: string; onChanged: () => void }) {
  const push = useToastStore((s) => s.push);
  const [rows, setRows] = useState<DriverRow[] | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [tab, setTab] = useState<"general" | "driver" | "details" | "events">("general");
  const [packages, setPackages] = useState<DriverPackageRow[] | null>(null);
  const [removeDriver, setRemoveDriver] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${deviceId}/drivers`).catch(() => null);
    if (res?.ok) setRows((await res.json()).drivers);
  }, [deviceId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);

  async function act(action: string, driverId?: string, extra: Record<string, unknown> = {}) {
    setBusy(true);
    const res = await fetch(`/api/devices/${deviceId}/drivers`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, driverId, removeDriver, ...extra }) }).catch(() => null);
    setBusy(false);
    setRemoveDriver(false);
    if (!res) return push("error", "The simulator server didn't respond.");
    const data = await res.json();
    push(res.ok ? "success" : "error", res.ok ? data.message : data.error);
    if (res.ok) setRows(data.drivers);
    else await load();
    onChanged();
  }
  async function browse(driverId: string) {
    const res = await fetch(`/api/devices/${deviceId}/drivers?packagesFor=${driverId}`).catch(() => null);
    if (res?.ok) setPackages((await res.json()).packages);
  }

  if (!rows) return <p className="text-xs text-slate-400">Loading devices…</p>;
  const known = new Set(DEVICE_CATEGORIES.map((c) => c.deviceClass));
  const categories = [...DEVICE_CATEGORIES, ...[...new Set(rows.map((r) => r.deviceClass))].filter((c) => !known.has(c)).map((c) => ({ deviceClass: c, label: c }))].filter((c) => rows.some((r) => r.deviceClass === c.deviceClass));
  const open = rows.find((r) => (r.id ?? r.instanceId) === openKey) ?? null;
  const toggle = (c: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(c)) next.delete(c);
      else next.add(c);
      return next;
    });
  return (
    <div data-testid="device-manager" className="relative text-xs">
      <div className="mb-2 flex items-center justify-between">
        <p className="font-medium text-slate-500">Devices</p>
        <button onClick={() => act("scan")} disabled={busy} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">
          <RefreshCw size={11} /> Scan for hardware changes
        </button>
      </div>
      <div role="tree" aria-label="Devices by category">
        {categories.map((c) => {
          const items = rows.filter((r) => r.deviceClass === c.deviceClass);
          const isOpen = !collapsed.has(c.deviceClass);
          return (
            <div key={c.deviceClass} role="treeitem" aria-expanded={isOpen} aria-selected={false} data-category={c.label}>
              <button onClick={() => toggle(c.deviceClass)} className="flex w-full items-center gap-1 rounded px-1 py-1 text-left font-medium text-slate-700 hover:bg-slate-50">
                <ChevronRight size={12} className={isOpen ? "rotate-90" : ""} /> {c.label}
                {items.some((r) => r.problemCode !== 0) && <AlertTriangle size={11} className="text-amber-600" />}
              </button>
              {isOpen &&
                items.map((r) => {
                  const key = r.id ?? r.instanceId;
                  return (
                    <button
                      key={key}
                      data-driver={r.friendlyName}
                      onClick={() => {
                        setOpenKey(key);
                        setTab("general");
                        setPackages(null);
                      }}
                      className={`ml-5 flex w-[calc(100%-1.25rem)] items-center gap-2 rounded px-2 py-1 text-left hover:bg-blue-50 ${openKey === key ? "bg-blue-50" : ""}`}
                    >
                      {r.problemCode === 0 ? <CheckCircle2 size={12} className="shrink-0 text-emerald-600" /> : r.problemCode === 22 ? <Ban size={12} className="shrink-0 text-slate-500" /> : <AlertTriangle size={12} className="shrink-0 text-amber-600" />}
                      <span className="flex-1 truncate">{r.friendlyName}</span>
                      {r.problemCode !== 0 && <span className="text-[11px] text-amber-700">Code {r.problemCode}</span>}
                      {r.pendingVersion && <span className="text-[11px] text-blue-700">Restart required</span>}
                    </button>
                  );
                })}
            </div>
          );
        })}
      </div>
      {open && (
        <div className="fixed inset-0 z-[9000] flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true" aria-label={`${open.friendlyName} Properties`} data-testid="device-properties">
          <div className="flex max-h-full w-full max-w-lg flex-col rounded-lg bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
              <p className="truncate font-semibold text-slate-800">{open.friendlyName} Properties</p>
              <button onClick={() => setOpenKey(null)} aria-label="Close properties" className="rounded px-2 py-0.5 hover:bg-slate-100">✕</button>
            </div>
            <div className="flex gap-1 border-b border-slate-200 px-2 pt-1">
              {(["general", "driver", "details", "events"] as const).map((t) => (
                <button key={t} onClick={() => setTab(t)} className={`rounded-t px-2 py-1 capitalize ${tab === t ? "border-b-2 border-blue-700 text-blue-700" : "text-slate-500"}`}>{t}</button>
              ))}
            </div>
            <div className="mrta-scroll min-h-0 flex-1 space-y-2 overflow-auto p-3">
              {tab === "general" && (
                <>
                  <dl className="grid grid-cols-[8rem_1fr] gap-x-2 gap-y-0.5 text-slate-600">
                    <dt className="text-slate-400">Device type</dt><dd>{categories.find((c) => c.deviceClass === open.deviceClass)?.label}</dd>
                    <dt className="text-slate-400">Manufacturer</dt><dd>{open.manufacturer}</dd>
                  </dl>
                  <p className={`rounded border p-2 ${open.problemCode ? "border-amber-200 bg-amber-50 text-amber-900" : "border-slate-200 text-slate-600"}`} data-testid="device-status">{open.status}</p>
                  {open.note && <p className="rounded bg-amber-50 p-2 text-amber-800">{open.note}</p>}
                  {open.pendingVersion && <p className="rounded bg-blue-50 p-2 text-blue-800">Driver {open.pendingVersion} is installed and takes effect after the computer restarts.</p>}
                </>
              )}
              {tab === "driver" && (
                <>
                  <dl className="grid grid-cols-[8rem_1fr] gap-x-2 gap-y-0.5 text-slate-600">
                    <dt className="text-slate-400">Driver provider</dt><dd>{open.provider}</dd>
                    <dt className="text-slate-400">Driver version</dt><dd className="font-mono">{open.version}</dd>
                    <dt className="text-slate-400">Driver date</dt><dd>{open.driverDate ? new Date(open.driverDate).toLocaleDateString() : "Not available"}</dd>
                    <dt className="text-slate-400">Previous version</dt><dd className="font-mono">{open.previousVersion ?? "None"}</dd>
                    <dt className="text-slate-400">Update available</dt><dd>{open.canUpdate ? "Yes" : "No"}</dd>
                  </dl>
                  {open.id ? (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button onClick={() => act("update", open.id!)} disabled={busy} className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">Update driver</button>
                        <button onClick={() => browse(open.id!)} disabled={busy} data-testid="browse-packages" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">Browse driver store</button>
                        <button onClick={() => act("rollback", open.id!)} disabled={busy || !open.previousVersion} title={open.previousVersion ? `Restore ${open.previousVersion}` : "No previous driver to restore"} className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">Roll Back Driver</button>
                        <button onClick={async () => { if (open.problemCode === 22 || (await confirmRisk("DEVICE_DRIVER_UNINSTALL", `Disable ${open.friendlyName}?`, [deviceId]))) act(open.problemCode === 22 ? "enable" : "disable", open.id!); }} disabled={busy} className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">{open.problemCode === 22 ? "Enable device" : "Disable device"}</button>
                        <button onClick={() => act("restart-device", open.id!)} disabled={busy} className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">Restart device</button>
                        <button onClick={async () => { if (await confirmRisk("DEVICE_DRIVER_UNINSTALL", `Uninstall ${open.friendlyName}?`, [deviceId])) act("uninstall", open.id!); }} disabled={busy} className="rounded border border-red-300 px-2 py-1 text-red-700 hover:bg-red-50 disabled:opacity-50">Uninstall device</button>
                        <label className="flex items-center gap-1 text-[11px] text-slate-500"><input type="checkbox" checked={removeDriver} onChange={(e) => setRemoveDriver(e.target.checked)} /> Attempt to remove the driver</label>
                      </div>
                      {packages && (
                        <div data-testid="driver-packages" className="rounded border border-slate-200">
                          {packages.length === 0 && <p className="p-2 text-slate-500">The driver store has nothing for this device.</p>}
                          {packages.map((p) => (
                            <div key={p.id} data-package={`${p.deviceName} ${p.version}`} className="flex items-center justify-between gap-2 border-t border-slate-100 px-2 py-1.5 first:border-t-0">
                              <div className="min-w-0">
                                <p className="font-medium text-slate-700">{p.deviceName} <span className="font-mono font-normal">{p.version}</span></p>
                                <p className="text-[11px] text-slate-500">{p.provider}{p.date ? ` · ${new Date(p.date).toLocaleDateString()}` : ""} · {p.compatible ? "Matches this hardware" : "For other hardware"}{p.version === open.version && p.deviceName === open.friendlyName ? " · Installed" : ""}{p.known ? ` · ${p.known}` : ""}{p.requiresRestart ? " · Restart required" : ""}</p>
                              </div>
                              <button onClick={() => act("install", open.id!, { packageId: p.id })} disabled={busy || (p.version === open.version && p.deviceName === open.friendlyName && !open.problemCode)} className="shrink-0 rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-50 disabled:opacity-50">Install</button>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="text-[11px] text-slate-400">This device&rsquo;s driver is a Windows service; its state follows the service&rsquo;s registry Start value.</p>
                  )}
                </>
              )}
              {tab === "details" && (
                <dl className="space-y-1.5 text-slate-600">
                  <dt className="text-slate-400">Hardware ID</dt><dd className="break-all font-mono text-[11px]">{open.hardwareId}</dd>
                  <dt className="text-slate-400">Device instance path</dt><dd className="break-all font-mono text-[11px]">{open.instanceId}</dd>
                  <dt className="text-slate-400">Problem code</dt><dd>{open.problemCode || "None"}</dd>
                </dl>
              )}
              {tab === "events" && (
                <>
                  {open.events.length === 0 && <p className="text-slate-500">No recent events for this device.</p>}
                  {open.events.map((e, i) => (
                    <div key={i} className="rounded border border-slate-100 px-2 py-1.5">
                      <p className="text-[11px] text-slate-400">{new Date(e.timestamp).toLocaleString()} · {e.level} · Event {e.eventId}</p>
                      <p className="text-slate-700">{e.message}</p>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface RegValue {
  name: string;
  type: string;
  data: string;
  source: string;
  readOnly: string | null;
}

const TYPES = ["REG_SZ", "REG_EXPAND_SZ", "REG_MULTI_SZ", "REG_DWORD", "REG_QWORD"];

/** Registry Editor (HKLM): key tree navigation, value list, edit/new/delete. */
export function RegistryEditorTab({ deviceId, onChanged }: { deviceId: string; onChanged: () => void }) {
  const push = useToastStore((s) => s.push);
  const [path, setPath] = useState("HKLM");
  const [address, setAddress] = useState("HKLM");
  const [key, setKey] = useState<{ path: string; subkeys: string[]; values: RegValue[] } | null>(null);
  const [edit, setEdit] = useState<{ name: string; type: string; data: string; isNew: boolean } | null>(null);
  const go = useCallback(
    async (p: string) => {
      const res = await fetch(`/api/devices/${deviceId}/registry?path=${encodeURIComponent(p)}`).catch(() => null);
      if (!res) return;
      const data = await res.json();
      if (!res.ok) return push("error", data.error);
      setKey(data);
      setPath(data.path);
      setAddress(data.path);
      setEdit(null);
    },
    [deviceId, push]
  );
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load the root on mount
    go("HKLM");
  }, [go]);

  async function save() {
    if (!edit) return;
    const res = await fetch(`/api/devices/${deviceId}/registry`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, name: edit.name, type: edit.type, data: edit.data }) });
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    push("success", `${edit.name} saved.`);
    setKey(data);
    setEdit(null);
    onChanged();
  }

  async function remove(name: string) {
    const res = await fetch(`/api/devices/${deviceId}/registry`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, name }) });
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    push("success", `${name} deleted.`);
    setKey(data);
    onChanged();
  }

  const crumbs = path.split("\\");
  return (
    <div data-testid="registry-editor" className="space-y-2 text-xs">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          go(address);
        }}
        className="flex gap-2"
      >
        <input value={address} onChange={(e) => setAddress(e.target.value)} aria-label="Registry path" className="flex-1 rounded border border-slate-300 px-2 py-1 font-mono" />
        <button className="rounded border border-slate-300 px-3 py-1 hover:bg-slate-50">Go</button>
      </form>
      <div className="flex flex-wrap items-center gap-0.5 text-slate-500">
        {crumbs.map((c, i) => (
          <span key={i} className="flex items-center gap-0.5">
            {i > 0 && <ChevronRight size={10} />}
            <button onClick={() => go(crumbs.slice(0, i + 1).join("\\"))} className="hover:text-blue-700 hover:underline">
              {c === "HKLM" ? "HKEY_LOCAL_MACHINE" : c}
            </button>
          </span>
        ))}
      </div>
      {key && (
        <div className="grid grid-cols-[minmax(10rem,14rem)_1fr] gap-3">
          <div className="rounded border border-slate-200 p-1">
            {key.subkeys.length === 0 && <p className="p-2 text-slate-400">No subkeys</p>}
            {key.subkeys.map((k) => (
              <button key={k} onClick={() => go(`${path}\\${k}`)} className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-blue-50" data-subkey={k}>
                <Folder size={12} className="shrink-0 text-amber-500" /> <span className="truncate">{k}</span>
              </button>
            ))}
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <p className="flex items-center gap-1 font-medium text-slate-600">
                <FolderOpen size={12} className="text-amber-500" /> {crumbs[crumbs.length - 1]}
              </p>
              <button onClick={() => setEdit({ name: "", type: "REG_SZ", data: "", isNew: true })} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-50">
                New value
              </button>
            </div>
            <table className="w-full">
              <thead className="text-left text-slate-500">
                <tr className="border-b border-slate-200">
                  <th className="py-1 font-medium">Name</th>
                  <th className="font-medium">Type</th>
                  <th className="font-medium">Data</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {key.values.length === 0 && (
                  <tr>
                    <td colSpan={4} className="py-2 text-slate-400">
                      (value not set)
                    </td>
                  </tr>
                )}
                {key.values.map((v) => (
                  <tr key={v.name} className="border-b border-slate-50" data-value={v.name}>
                    <td className="py-1 font-mono">{v.name}</td>
                    <td className="text-slate-500">{v.type}</td>
                    <td className="font-mono">
                      {v.type === "REG_DWORD" ? `0x${Number(v.data).toString(16).padStart(8, "0")} (${v.data})` : v.data}
                      {v.source === "modified" && <span className="ml-1 text-[10px] text-blue-600">modified</span>}
                    </td>
                    <td className="text-right">
                      {v.readOnly ? (
                        <span title={v.readOnly} className="text-[10px] text-slate-400">
                          managed by Windows
                        </span>
                      ) : (
                        <span className="flex justify-end gap-1">
                          <button onClick={() => setEdit({ name: v.name, type: v.type, data: v.data, isNew: false })} className="rounded px-1.5 py-0.5 text-blue-700 hover:bg-blue-50">
                            Modify
                          </button>
                          {v.source !== "live" && (
                            <button onClick={() => remove(v.name)} className="rounded px-1.5 py-0.5 text-red-700 hover:bg-red-50">
                              Delete
                            </button>
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {edit && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  save();
                }}
                className="mt-2 grid grid-cols-[1fr_8rem_1fr_auto] items-end gap-2 rounded border border-blue-200 bg-blue-50 p-2"
                data-testid="registry-edit"
              >
                <label>
                  Value name
                  <input value={edit.name} readOnly={!edit.isNew} onChange={(e) => setEdit({ ...edit, name: e.target.value })} className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono" />
                </label>
                <label>
                  Type
                  <select value={edit.type} disabled={!edit.isNew} onChange={(e) => setEdit({ ...edit, type: e.target.value })} className="w-full rounded border border-slate-300 bg-white px-1 py-1">
                    {TYPES.map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Value data{edit.type === "REG_DWORD" || edit.type === "REG_QWORD" ? " (decimal or 0x hex)" : ""}
                  <input value={edit.data} onChange={(e) => setEdit({ ...edit, data: e.target.value })} aria-label="Value data" className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono" />
                </label>
                <span className="flex gap-1">
                  <button type="button" onClick={() => setEdit(null)} className="rounded border border-slate-300 bg-white px-2 py-1">
                    Cancel
                  </button>
                  <button className="rounded bg-blue-700 px-2 py-1 font-medium text-white">OK</button>
                </span>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
