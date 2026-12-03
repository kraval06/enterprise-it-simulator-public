"use client";

import AssetLifecyclePanel from "./AssetLifecyclePanel";
import { confirmRisk } from "@/store/riskStore";
import { useEffect, useState } from "react";
import { ArrowLeft, Loader2, LogOut, LogIn, Repeat, Archive, Wrench, CheckCircle2 } from "lucide-react";
import type { AssetDetail as AssetDetailType } from "./types";
import { useToastStore } from "@/store/toastStore";
import EmployeePicker from "./EmployeePicker";

export default function AssetDetail({
  assetId,
  onBack,
  onChanged,
}: {
  assetId: string;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [asset, setAsset] = useState<AssetDetailType | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [mode, setMode] = useState<"none" | "check-out" | "transfer" | "repair">("none");
  const [pickedEmployee, setPickedEmployee] = useState<{ id: string; name: string } | null>(null);
  const [repairNotes, setRepairNotes] = useState("");
  const push = useToastStore((s) => s.push);

  async function load() {
    const res = await fetch(`/api/assets/${assetId}`);
    const data = await res.json();
    if (res.ok) setAsset(data.asset);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetId]);

  async function runAction(action: string, body: Record<string, unknown> = {}) {
    setBusy(action);
    const res = await fetch(`/api/assets/${assetId}/actions`, {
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
    push("success", `Asset ${data.asset.assetTag} updated: ${action.replaceAll("-", " ")}.`);
    setMode("none");
    setPickedEmployee(null);
    setRepairNotes("");
    await load();
    onChanged();
  }

  if (!asset) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 className="animate-spin" size={20} />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} className="rounded p-1 hover:bg-slate-200">
          <ArrowLeft size={16} />
        </button>
        <div>
          <p className="font-mono text-sm font-semibold text-slate-800">{asset.assetTag}</p>
          <p className="text-[11px] text-slate-500">
            {asset.manufacturer} {asset.model} · {asset.category.replaceAll("_", " ")} · {asset.status.replaceAll("_", " ")}
          </p>
        </div>
        <div className="ml-auto flex gap-2">
          {asset.status !== "RETIRED" && !asset.assignedEmployee && (
            <ActionBtn icon={LogOut} label="Check Out" busy={busy === "check-out"} onClick={() => setMode("check-out")} />
          )}
          {asset.assignedEmployee && (
            <>
              <ActionBtn icon={LogIn} label="Check In" busy={busy === "check-in"} onClick={() => runAction("check-in")} />
              <ActionBtn icon={Repeat} label="Transfer" busy={busy === "transfer"} onClick={() => setMode("transfer")} />
            </>
          )}
          {asset.status === "IN_REPAIR" ? (
            <ActionBtn icon={CheckCircle2} label="Repair Complete" busy={busy === "repair-complete"} onClick={() => runAction("repair-complete")} tone="success" />
          ) : (
            asset.status !== "RETIRED" && (
              <ActionBtn icon={Wrench} label="Send for Repair" busy={busy === "repair"} onClick={() => setMode("repair")} tone="warning" />
            )
          )}
          {asset.status !== "RETIRED" && (
            <ActionBtn icon={Archive} label="Retire" busy={busy === "retire"} onClick={async () => { if (await confirmRisk("ASSET_RETIRE", `Retire ${asset.assetTag}?`, [asset.id])) runAction("retire"); }} tone="danger" />
          )}
        </div>
      </div>

      {mode === "check-out" && (
        <InlinePanel title="Check out to employee" onCancel={() => setMode("none")}>
          <EmployeePicker onSelect={(id, name) => setPickedEmployee({ id, name })} />
          <button
            disabled={!pickedEmployee || busy === "check-out"}
            onClick={() => pickedEmployee && runAction("check-out", { employeeId: pickedEmployee.id })}
            className="mt-2 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          >
            Confirm check-out{pickedEmployee ? ` to ${pickedEmployee.name}` : ""}
          </button>
        </InlinePanel>
      )}
      {mode === "transfer" && (
        <InlinePanel title="Transfer to a different employee" onCancel={() => setMode("none")}>
          <EmployeePicker onSelect={(id, name) => setPickedEmployee({ id, name })} />
          <button
            disabled={!pickedEmployee || busy === "transfer"}
            onClick={() => pickedEmployee && runAction("transfer", { employeeId: pickedEmployee.id })}
            className="mt-2 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          >
            Confirm transfer{pickedEmployee ? ` to ${pickedEmployee.name}` : ""}
          </button>
        </InlinePanel>
      )}
      {mode === "repair" && (
        <InlinePanel title="Send to repair — describe the fault" onCancel={() => setMode("none")}>
          <textarea
            value={repairNotes}
            onChange={(e) => setRepairNotes(e.target.value)}
            placeholder="e.g. Motherboard failure, will not POST. Dispatched to vendor RMA."
            className="w-full rounded border border-slate-300 p-2 text-xs outline-none focus:border-blue-600"
            rows={3}
          />
          <button
            disabled={!repairNotes.trim() || busy === "repair"}
            onClick={() => runAction("repair", { notes: repairNotes })}
            className="mt-2 rounded bg-amber-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          >
            Confirm repair dispatch
          </button>
        </InlinePanel>
      )}

      <div className="mrta-scroll flex-1 overflow-auto p-4 text-sm">
        <div className="mb-4 grid grid-cols-3 gap-4">
          <Field label="Serial number" value={asset.serialNumber} mono />
          <Field label="Location" value={asset.location} />
          <Field label="Assigned to" value={asset.assignedEmployee?.displayName ?? "Unassigned"} />
          <Field label="Purchase date" value={new Date(asset.purchaseDate).toLocaleDateString()} />
          <Field label="Warranty expiration" value={new Date(asset.warrantyExpiration).toLocaleDateString()} />
          <Field label="Linked device" value={asset.device?.hostname ?? "None"} />
          {asset.notes && <Field label="Notes" value={asset.notes} />}
        </div>

        {asset.relatedTickets.length > 0 && (
          <div className="mb-4">
            <p className="mb-1 text-xs font-medium text-slate-500">Related tickets</p>
            {asset.relatedTickets.map((t) => (
              <div key={t.id} className="flex justify-between rounded border border-slate-100 px-2 py-1 text-xs">
                <span className="font-mono text-slate-500">{t.number}</span>
                <span className="flex-1 px-2">{t.shortDescription}</span>
                <span>{t.status.replaceAll("_", " ")}</span>
              </div>
            ))}
          </div>
        )}

        <AssetLifecyclePanel assetId={asset.id} />

        <div>
          <p className="mb-1 text-xs font-medium text-slate-500">Maintenance history</p>
          {asset.maintenanceHistory.length === 0 && <p className="text-xs text-slate-400">No maintenance events recorded.</p>}
          <div className="space-y-1">
            {asset.maintenanceHistory.map((m) => (
              <div key={m.id} className="rounded border border-slate-100 bg-white p-2 text-xs">
                <p className="mb-0.5 font-medium text-slate-700">
                  {m.eventType} <span className="text-slate-400">· {new Date(m.createdAt).toLocaleString()} · by {m.performedBy}</span>
                </p>
                <p className="text-slate-600">{m.notes}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function InlinePanel({ title, onCancel, children }: { title: string; onCancel: () => void; children: React.ReactNode }) {
  return (
    <div className="border-b border-slate-200 bg-blue-50 px-4 py-3">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-xs font-semibold text-slate-700">{title}</p>
        <button onClick={onCancel} className="text-xs text-slate-500 hover:text-slate-700">
          Cancel
        </button>
      </div>
      {children}
    </div>
  );
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <p className="text-[11px] font-medium text-slate-500">{label}</p>
      <p className={`text-sm text-slate-800 ${mono ? "font-mono text-xs" : ""}`}>{value}</p>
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
  icon: typeof LogOut;
  label: string;
  onClick: () => void;
  busy?: boolean;
  tone?: "default" | "danger" | "success" | "warning";
}) {
  const tones: Record<string, string> = {
    default: "bg-slate-700 hover:bg-slate-800",
    danger: "bg-red-600 hover:bg-red-700",
    success: "bg-emerald-600 hover:bg-emerald-700",
    warning: "bg-amber-600 hover:bg-amber-700",
  };
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className={`flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-60 ${tones[tone]}`}
    >
      {busy ? <Loader2 size={12} className="animate-spin" /> : <Icon size={12} />}
      {label}
    </button>
  );
}
