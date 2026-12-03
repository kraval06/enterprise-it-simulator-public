"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertOctagon, Wrench } from "lucide-react";
import { COMPONENT_LABEL } from "@/lib/hardwareProfiles";
import { useToastStore } from "@/store/toastStore";

interface Linked {
  incident: { id: string; number: string; title: string; status: string } | null;
  workOrders: { id: string; number: string; status: string }[];
}

/** The ticket's links to its major incident and work orders, and where a work order starts. */
export default function TicketOperationsBar({ ticketId, majorIncidentId, deviceId, description, onOpenIncident, onOpenWorkOrder }: { ticketId: string; majorIncidentId: string | null; deviceId: string | null; description: string; onOpenIncident: (id: string) => void; onOpenWorkOrder: (id: string) => void }) {
  const push = useToastStore((s) => s.push);
  const [linked, setLinked] = useState<Linked>({ incident: null, workOrders: [] });
  const [creating, setCreating] = useState(false);
  const [components, setComponents] = useState<{ kind: string; label: string }[]>([]);
  const [kind, setKind] = useState("");
  const [repairType, setRepairType] = useState<"REPLACE" | "SERVICE">("REPLACE");
  const load = useCallback(async () => {
    const [i, w] = await Promise.all([majorIncidentId ? fetch(`/api/major-incidents/${majorIncidentId}`).catch(() => null) : null, fetch(`/api/repairs?ticketId=${ticketId}`).catch(() => null)]);
    const incident = i?.ok ? (await i.json()).incident : null;
    const workOrders = w?.ok ? (await w.json()).workOrders : [];
    setLinked({ incident, workOrders });
  }, [ticketId, majorIncidentId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);

  async function openCreate() {
    setCreating(true);
    if (!deviceId || components.length) return;
    const res = await fetch(`/api/devices/${deviceId}/hardware`).catch(() => null);
    if (res?.ok) {
      const { hardware } = await res.json();
      setComponents(hardware.components.map((c: { kind: string }) => ({ kind: c.kind, label: COMPONENT_LABEL[c.kind as keyof typeof COMPONENT_LABEL] ?? c.kind })));
    }
  }
  async function create() {
    const res = await fetch("/api/repairs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId, ticketId, componentKind: kind, repairType, faultDescription: description }) });
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    setCreating(false);
    push("success", `Created ${data.workOrder.number}.`);
    onOpenWorkOrder(data.workOrder.id);
  }

  return (
    <div className="space-y-1.5 text-xs" data-testid="ticket-operations">
      {linked.incident && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-red-200 bg-red-50 px-3 py-2 text-red-800" data-testid="ticket-incident-banner">
          <AlertOctagon size={13} />
          <span>Part of major incident</span>
          <button onClick={() => onOpenIncident(linked.incident!.id)} className="font-mono font-semibold underline">{linked.incident.number}</button>
          <span>{linked.incident.title} ({linked.incident.status.toLowerCase()})</span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {linked.workOrders.map((w) => (
          <button key={w.id} onClick={() => onOpenWorkOrder(w.id)} className="flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 hover:bg-slate-50">
            <Wrench size={11} /> <span className="font-mono">{w.number}</span> {w.status.replaceAll("_", " ").toLowerCase()}
          </button>
        ))}
        {deviceId && !creating && <button onClick={openCreate} data-testid="create-work-order" className="flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 hover:bg-slate-50"><Wrench size={11} /> Create work order</button>}
        {creating && (
          <>
            <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Component" className="h-7 rounded border border-slate-300 px-1">
              <option value="">Component…</option>
              {components.map((c) => <option key={c.kind} value={c.kind}>{c.label}</option>)}
            </select>
            <select value={repairType} onChange={(e) => setRepairType(e.target.value as "REPLACE" | "SERVICE")} aria-label="Repair type" className="h-7 rounded border border-slate-300 px-1">
              <option value="REPLACE">Replace with a part</option>
              <option value="SERVICE">Service (no part)</option>
            </select>
            <button onClick={create} disabled={!kind} className="rounded bg-blue-700 px-2 py-1 font-medium text-white hover:bg-blue-800 disabled:opacity-50">Create</button>
            <button onClick={() => setCreating(false)} className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50">Cancel</button>
          </>
        )}
      </div>
    </div>
  );
}
