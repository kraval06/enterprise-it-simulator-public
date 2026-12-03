"use client";

import { useEffect, useState } from "react";
import { Loader2, RotateCcw, Power, Wrench, Trash2 } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface Printer {
  id: string;
  name: string;
  model: string;
  ipAddress: string;
  location: string;
  status: string;
  spoolerRunning: boolean;
  queuedJobs: number;
  driverName: string;
  sharedAs: string | null;
  consumablesStatus: string;
}

const STATUS_STYLES: Record<string, string> = {
  Online: "bg-emerald-100 text-emerald-700",
  Offline: "bg-slate-200 text-slate-600",
  Error: "bg-red-100 text-red-700",
  "Low Toner": "bg-amber-100 text-amber-700",
};

export default function PrinterManagementApp() {
  const [printers, setPrinters] = useState<Printer[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);

  async function load() {
    const res = await fetch("/api/printers");
    const data = await res.json();
    if (res.ok) setPrinters(data.printers);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  async function runAction(printerId: string, action: string, label: string) {
    setBusy(`${printerId}-${action}`);
    const res = await fetch(`/api/printers/${printerId}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      push("error", data.error ?? "Action failed");
      return;
    }
    push("success", `${data.printer.name}: ${label}.`);
    await load();
  }

  return (
    <div className="mrta-scroll h-full overflow-auto">
      <table className="w-full border-collapse text-xs">
        <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
          <tr>
            <th className="px-3 py-2 font-medium">Printer</th>
            <th className="px-3 py-2 font-medium">Location</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2 font-medium">Spooler</th>
            <th className="px-3 py-2 font-medium">Queue</th>
            <th className="px-3 py-2 font-medium">Consumables</th>
            <th className="px-3 py-2 font-medium">Actions</th>
          </tr>
        </thead>
        <tbody>
          {printers.map((p) => (
            <tr key={p.id} className="border-b border-slate-100">
              <td className="px-3 py-1.5">
                <p className="font-medium text-slate-800">{p.name}</p>
                <p className="text-slate-400">{p.model}</p>
              </td>
              <td className="px-3 py-1.5 text-slate-500">{p.location}</td>
              <td className="px-3 py-1.5">
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLES[p.status] ?? "bg-slate-100"}`}>{p.status}</span>
              </td>
              <td className="px-3 py-1.5">
                <span className={p.spoolerRunning ? "text-emerald-600" : "text-red-600"}>{p.spoolerRunning ? "Running" : "Stopped"}</span>
              </td>
              <td className="px-3 py-1.5">{p.queuedJobs > 0 ? <span className="font-medium text-amber-600">{p.queuedJobs} job(s)</span> : "0"}</td>
              <td className="px-3 py-1.5 text-slate-500">{p.consumablesStatus}</td>
              <td className="px-3 py-1.5">
                <div className="flex flex-wrap gap-1">
                  <ActionBtn icon={Trash2} label="Clear queue" busy={busy === `${p.id}-clear-queue`} onClick={() => runAction(p.id, "clear-queue", "queue cleared")} />
                  <ActionBtn icon={RotateCcw} label="Restart spooler" busy={busy === `${p.id}-restart-spooler`} onClick={() => runAction(p.id, "restart-spooler", "spooler restarted")} />
                  {p.status === "Offline" ? (
                    <ActionBtn icon={Power} label="Bring online" busy={busy === `${p.id}-set-online`} onClick={() => runAction(p.id, "set-online", "brought online")} tone="success" />
                  ) : (
                    <ActionBtn icon={Power} label="Take offline" busy={busy === `${p.id}-set-offline`} onClick={() => runAction(p.id, "set-offline", "taken offline")} tone="danger" />
                  )}
                  <ActionBtn icon={Wrench} label="Replace toner (on-site)" busy={busy === `${p.id}-replace-toner`} onClick={() => runAction(p.id, "replace-toner", "toner replaced")} />
                  <ActionBtn icon={Wrench} label="Replace fuser (on-site)" busy={busy === `${p.id}-replace-fuser`} onClick={() => runAction(p.id, "replace-fuser", "fuser replaced")} />
                  <ActionBtn icon={Wrench} label="Reinstall driver" busy={busy === `${p.id}-reinstall-driver`} onClick={() => runAction(p.id, "reinstall-driver", "driver reinstalled")} />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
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
  tone?: "default" | "danger" | "success";
}) {
  const tones: Record<string, string> = {
    default: "bg-slate-700 hover:bg-slate-800",
    danger: "bg-red-600 hover:bg-red-700",
    success: "bg-emerald-600 hover:bg-emerald-700",
  };
  return (
    <button onClick={onClick} disabled={busy} className={`flex items-center gap-1 rounded px-1.5 py-1 text-[10px] font-medium text-white disabled:opacity-60 ${tones[tone]}`}>
      {busy ? <Loader2 size={10} className="animate-spin" /> : <Icon size={10} />}
      {label}
    </button>
  );
}
