"use client";

import { useCallback, useEffect, useState } from "react";
import { Lock, LockOpen } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import FileExplorer from "@/components/shared/FileExplorer";

/** Task Manager: processes derived from the device's running services and installed apps. */
export function TaskManagerTab({ deviceId, onChanged }: { deviceId: string; onChanged: () => void }) {
  const push = useToastStore((s) => s.push);
  const [procs, setProcs] = useState<{ pid: number; name: string; description: string; kind: string; service: string | null; memoryMB: number; critical: boolean }[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${deviceId}/processes`);
    if (res.ok) setProcs((await res.json()).processes);
  }, [deviceId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);
  if (!procs) return <p className="text-xs text-slate-400">Loading…</p>;
  if (!procs.length) return <p className="text-xs text-slate-500">The device is offline — Task Manager can&rsquo;t connect.</p>;
  const sel = procs.find((p) => p.pid === selected);
  const total = procs.reduce((n, p) => n + p.memoryMB, 0);
  return (
    <div data-testid="task-manager">
      <div className="mb-2 flex items-center justify-between text-xs">
        <span className="text-slate-500">
          {procs.length} processes · {(total / 1024).toFixed(1)} GB in use
        </span>
        <button
          disabled={!sel || sel.critical || busy}
          title={sel?.critical ? "Critical system process — can't be ended" : undefined}
          onClick={async () => {
            setBusy(true);
            const res = await fetch(`/api/devices/${deviceId}/processes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pid: sel!.pid }) });
            const data = await res.json();
            setBusy(false);
            push(res.ok ? "success" : "error", res.ok ? data.message : data.error);
            setSelected(null);
            await load();
            onChanged();
          }}
          className="rounded border border-slate-300 px-3 py-1 disabled:opacity-50 hover:bg-slate-50"
        >
          End task
        </button>
      </div>
      {sel?.service && <p className="mb-2 rounded bg-amber-50 p-2 text-xs text-amber-800">{sel.name} hosts the {sel.service} service — ending it stops that service.</p>}
      <table className="w-full text-xs">
        <thead className="text-left text-slate-500">
          <tr className="border-b border-slate-200">
            <th className="py-1 font-medium">Name</th>
            <th className="font-medium">PID</th>
            <th className="font-medium">Type</th>
            <th className="font-medium">Description</th>
            <th className="text-right font-medium">Memory</th>
          </tr>
        </thead>
        <tbody>
          {procs.map((p) => (
            <tr key={`${p.pid}-${p.name}`} onClick={() => setSelected(p.pid)} className={`cursor-pointer border-b border-slate-50 ${selected === p.pid ? "bg-blue-50" : "hover:bg-slate-50"}`} data-process={p.name}>
              <td className="py-1 font-mono">{p.name}</td>
              <td className="tabular-nums">{p.pid}</td>
              <td>{p.kind}</td>
              <td className="text-slate-600">{p.description}</td>
              <td className="text-right tabular-nums">{p.memoryMB} MB</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Disk Management: disk 0 and its volumes (size, free space, BitLocker from the device). */
export function DiskManagementTab({ deviceId, onChanged }: { deviceId: string; onChanged: () => void }) {
  const push = useToastStore((s) => s.push);
  const [data, setData] = useState<{ disk: { number: number; sizeGB: number; partitionStyle: string; model: string }; volumes: { letter: string | null; label: string; fileSystem: string; sizeGB: number; freeGB: number | null; status: string; bitlocker: string }[] } | null>(null);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${deviceId}/volumes`);
    if (res.ok) setData(await res.json());
  }, [deviceId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);
  if (!data) return <p className="text-xs text-slate-400">Loading…</p>;
  return (
    <div data-testid="disk-management" className="space-y-3 text-xs">
      <table className="w-full">
        <thead className="text-left text-slate-500">
          <tr className="border-b border-slate-200">
            <th className="py-1 font-medium">Volume</th>
            <th className="font-medium">File system</th>
            <th className="font-medium">Status</th>
            <th className="text-right font-medium">Capacity</th>
            <th className="text-right font-medium">Free</th>
            <th className="pl-3 font-medium">BitLocker</th>
          </tr>
        </thead>
        <tbody>
          {data.volumes.map((v) => (
            <tr key={v.label} className="border-b border-slate-50">
              <td className="py-1.5">{v.letter ? `${v.label} (${v.letter})` : v.label}</td>
              <td>{v.fileSystem}</td>
              <td className="text-slate-600">{v.status}</td>
              <td className="text-right tabular-nums">{v.sizeGB} GB</td>
              <td className="text-right tabular-nums">{v.freeGB === null ? "—" : `${v.freeGB} GB (${Math.round((v.freeGB / v.sizeGB) * 100)}%)`}</td>
              <td className="pl-3">
                {v.bitlocker === "n/a" ? (
                  "—"
                ) : v.bitlocker === "On" ? (
                  <span className="inline-flex items-center gap-1 text-emerald-700"><Lock size={11} /> On</span>
                ) : (
                  <span className="inline-flex items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-red-700"><LockOpen size={11} /> Off</span>
                    <button
                      onClick={async () => {
                        const res = await fetch(`/api/devices/${deviceId}/actions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "enable-bitlocker" }) });
                        const d = await res.json();
                        push(res.ok ? "success" : "error", res.ok ? "BitLocker turned on for C:." : d.error);
                        await load();
                        onChanged();
                      }}
                      className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-50"
                    >
                      Turn on BitLocker
                    </button>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="rounded border border-slate-200 p-2">
        <p className="mb-1 font-medium">
          Disk {data.disk.number} · Basic · {data.disk.sizeGB} GB · {data.disk.partitionStyle} · {data.disk.model}
        </p>
        <div className="flex h-8 overflow-hidden rounded border border-slate-300">
          {data.volumes.map((v) => (
            <div key={v.label} style={{ flexGrow: Math.max(v.sizeGB, data.disk.sizeGB * 0.04) }} className={`flex items-center justify-center border-r border-white px-1 text-[10px] ${v.letter ? "bg-blue-100 text-blue-900" : "bg-slate-200 text-slate-600"}`}>
              {v.letter ?? v.label.split(" ")[0]}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** File Explorer as the device's primary user: GPO-mapped drives and file-server shares. */
/** File Explorer on the remote computer, as its signed-in user (src/components/shared/FileExplorer). */
export function FileExplorerTab({ deviceId }: { deviceId: string }) {
  return <FileExplorer base={`/api/devices/${deviceId}/files`} technician />;
}
