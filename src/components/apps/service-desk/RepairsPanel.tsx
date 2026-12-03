"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, CheckCircle2, Loader2, Package, Plus, Stethoscope, Wrench, XCircle } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface WorkOrderRow {
  id: string;
  number: string;
  status: string;
  componentKind: string;
  repairType: string;
  faultDescription: string;
  diagnosticFindings: string | null;
  assignedTechnician: string;
  createdAt: string;
  completedAt: string | null;
  cost: number;
  verificationPassed: boolean | null;
  misdiagnosed: boolean;
  deviceId: string;
  ticketId: string | null;
  device: { id: string; hostname: string };
  asset: { id: string; assetTag: string; serialNumber: string; model: string } | null;
  employee: { id: string; displayName: string } | null;
  ticket?: { id: string; number: string } | null;
  latestDiagnostics?: { passed: boolean; createdAt: string; lines: { kind: string; label: string; name: string; verdict: string; reading: string }[] } | null;
}
interface PartRow {
  id: string;
  partNumber: string;
  description: string;
  quantity: number;
  available: number;
  location: string;
  condition: string;
  unitCost: number;
  fits: boolean;
  fitReason: string | null;
}

const STATUS_STYLE: Record<string, string> = {
  AWAITING_DIAGNOSIS: "bg-slate-200 text-slate-700",
  AWAITING_PARTS: "bg-amber-100 text-amber-800",
  READY_FOR_REPAIR: "bg-blue-100 text-blue-700",
  IN_REPAIR: "bg-indigo-100 text-indigo-700",
  TESTING: "bg-purple-100 text-purple-700",
  COMPLETED: "bg-emerald-100 text-emerald-700",
  CANCELLED: "bg-slate-100 text-slate-500",
};
const label = (s: string) => s.replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());

export default function RepairsPanel({ selectedId, onSelect, onOpenTicket }: { selectedId: string | null; onSelect: (id: string | null) => void; onOpenTicket: (id: string) => void }) {
  const [rows, setRows] = useState<WorkOrderRow[] | null>(null);
  const load = useCallback(async () => {
    const res = await fetch("/api/repairs").catch(() => null);
    if (res?.ok) setRows((await res.json()).workOrders);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount and when returning from a work order
    load();
  }, [load, selectedId]);

  if (selectedId) return <WorkOrderView id={selectedId} onBack={() => onSelect(null)} onOpenTicket={onOpenTicket} />;
  if (!rows) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  return (
    <div className="mrta-scroll h-full overflow-auto p-4" data-testid="repairs">
      <h2 className="mb-1 text-sm font-semibold text-slate-800">Repair work orders</h2>
      <p className="mb-3 text-xs text-slate-500">Create a work order from a ticket with hardware trouble. Physical repairs happen on site, never over Remote Desktop.</p>
      {rows.length === 0 && <p className="rounded border border-dashed border-slate-300 p-6 text-center text-xs text-slate-500">No work orders in this session.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-xs">
            <thead className="bg-slate-50 text-left text-[11px] text-slate-500">
              <tr>{["Work order", "Status", "Computer", "Asset", "Employee", "Component", "Technician", "Opened"].map((h) => <th key={h} className="px-2 py-1.5 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} onClick={() => onSelect(r.id)} data-workorder={r.number} className="cursor-pointer border-t border-slate-100 hover:bg-blue-50">
                  <td className="px-2 py-2 font-mono font-semibold text-slate-800">{r.number}</td>
                  <td className="px-2 py-2"><span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLE[r.status] ?? ""}`}>{label(r.status)}</span></td>
                  <td className="px-2 py-2 font-mono text-slate-600">{r.device.hostname}</td>
                  <td className="px-2 py-2 text-slate-500">{r.asset?.assetTag ?? "None"}</td>
                  <td className="px-2 py-2 text-slate-500">{r.employee?.displayName ?? "Unassigned"}</td>
                  <td className="px-2 py-2 text-slate-500">{label(r.componentKind)}</td>
                  <td className="px-2 py-2 text-slate-500">{r.assignedTechnician}</td>
                  <td className="px-2 py-2 text-slate-500">{new Date(r.createdAt).toLocaleTimeString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function WorkOrderView({ id, onBack, onOpenTicket }: { id: string; onBack: () => void; onOpenTicket: (id: string) => void }) {
  const push = useToastStore((s) => s.push);
  const [wo, setWo] = useState<WorkOrderRow | null>(null);
  const [parts, setParts] = useState<PartRow[]>([]);
  const [findings, setFindings] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const res = await fetch(`/api/repairs/${id}`).catch(() => null);
    if (res?.ok) {
      const data = await res.json();
      setWo(data.workOrder);
      setParts(data.parts);
    }
  }, [id]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);

  async function act(body: Record<string, unknown>) {
    setBusy(true);
    const res = await fetch(`/api/repairs/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    if (!res) return push("error", "The simulator server didn't respond.");
    const data = await res.json();
    if (!res.ok) {
      push("error", data.error);
      await load();
      return;
    }
    setWo(data.workOrder);
    setParts(data.parts);
    push(data.passed === false ? "error" : "success", data.message);
  }
  async function order(partId: string) {
    const res = await fetch("/api/parts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ partId }) });
    const data = await res.json();
    push(res.ok ? "success" : "error", data.message ?? data.error);
    await load();
  }

  if (!wo) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  const finished = wo.status === "COMPLETED" || wo.status === "CANCELLED";
  const needsDiagnosis = wo.status === "AWAITING_DIAGNOSIS";
  const needsPart = wo.repairType === "REPLACE" && wo.status === "AWAITING_PARTS";
  return (
    <div className="flex h-full flex-col" data-testid="workorder-detail">
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} aria-label="Back to work orders" className="rounded p-1 hover:bg-slate-200"><ArrowLeft size={16} /></button>
        <div>
          <p className="font-mono text-sm font-semibold text-slate-800">{wo.number} <span data-testid="workorder-status" className={`ml-1 rounded px-1.5 py-0.5 font-sans text-[10px] font-medium ${STATUS_STYLE[wo.status] ?? ""}`}>{label(wo.status)}</span></p>
          <p className="text-[11px] text-slate-500">{wo.device.hostname} · {label(wo.componentKind)} · {wo.repairType === "SERVICE" ? "Service" : "Replacement"}</p>
        </div>
        {!finished && <button onClick={() => act({ action: "cancel" })} disabled={busy} className="ml-auto rounded border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50">Cancel work order</button>}
      </div>
      <div className="mrta-scroll flex-1 space-y-4 overflow-auto p-4 text-xs">
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Fact k="Employee" v={wo.employee?.displayName ?? "Unassigned"} />
          <Fact k="Asset tag" v={wo.asset?.assetTag ?? "None"} />
          <Fact k="Serial" v={wo.asset?.serialNumber ?? "None"} />
          <Fact k="Model" v={wo.asset?.model ?? "Unknown"} />
          <Fact k="Technician" v={wo.assignedTechnician} />
          <Fact k="Opened" v={new Date(wo.createdAt).toLocaleString()} />
          <Fact k="Completed" v={wo.completedAt ? new Date(wo.completedAt).toLocaleString() : "Not yet"} />
          <Fact k="Cost" v={`$${wo.cost.toFixed(2)}`} />
        </dl>
        {wo.ticket && <p>Ticket: <button onClick={() => onOpenTicket(wo.ticket!.id)} className="font-mono text-blue-700 hover:underline">{wo.ticket.number}</button></p>}
        <p className="text-slate-700"><span className="text-slate-400">Reported fault: </span>{wo.faultDescription}</p>
        {wo.verificationPassed !== null && (
          <p className={`flex items-start gap-1.5 rounded border px-3 py-2 ${wo.verificationPassed ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-red-200 bg-red-50 text-red-800"}`} data-testid="workorder-verification">
            {wo.verificationPassed ? <CheckCircle2 size={13} className="mt-0.5 shrink-0" /> : <XCircle size={13} className="mt-0.5 shrink-0" />}
            {wo.verificationPassed ? "Post-repair diagnostics passed." : "Post-repair diagnostics failed: the fault is still there. Review the results and diagnose again."}
          </p>
        )}
        <section className="rounded border border-slate-200 p-3">
          <h3 className="mb-2 font-semibold text-slate-700">1. Diagnosis</h3>
          {!finished && <button onClick={() => act({ action: "diagnostics" })} disabled={busy} className="mb-2 flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50"><Stethoscope size={12} /> Run hardware diagnostics</button>}
          {wo.latestDiagnostics ? <DiagnosticsTable lines={wo.latestDiagnostics.lines} /> : <p className="text-slate-500">No diagnostics have been run on this computer.</p>}
          {wo.diagnosticFindings ? (
            <p className="mt-2 text-slate-700"><span className="text-slate-400">Findings: </span>{wo.diagnosticFindings}</p>
          ) : needsDiagnosis ? (
            <div className="mt-2 flex gap-2">
              <input value={findings} onChange={(e) => setFindings(e.target.value)} aria-label="Diagnostic findings" placeholder="What did you find?" className="h-8 flex-1 rounded border border-slate-300 px-2" />
              <button onClick={() => act({ action: "diagnose", findings })} disabled={busy || !findings.trim()} className="rounded bg-blue-700 px-2.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50">Record diagnosis</button>
            </div>
          ) : null}
        </section>
        {wo.repairType === "REPLACE" && (
          <section className="rounded border border-slate-200 p-3">
            <h3 className="mb-2 font-semibold text-slate-700">2. Part</h3>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px]">
                <thead className="text-left text-[11px] text-slate-400"><tr>{["Part", "Description", "Available", "Location", "Cost", "Fit", ""].map((h) => <th key={h} className="px-1.5 py-1 font-medium">{h}</th>)}</tr></thead>
                <tbody>
                  {parts.map((p) => (
                    <tr key={p.id} data-part={p.partNumber} className="border-t border-slate-100">
                      <td className="px-1.5 py-1 font-mono">{p.partNumber}</td>
                      <td className="px-1.5 py-1">{p.description}</td>
                      <td className="px-1.5 py-1">{p.available}</td>
                      <td className="px-1.5 py-1 text-slate-500">{p.location}</td>
                      <td className="px-1.5 py-1 text-slate-500">${p.unitCost.toFixed(2)}</td>
                      <td className={`px-1.5 py-1 ${p.fits ? "text-emerald-700" : "text-red-700"}`}>{p.fits ? "Compatible" : p.fitReason ?? "Incompatible"}</td>
                      <td className="px-1.5 py-1 text-right">
                        {needsPart && p.available > 0 && <button onClick={() => act({ action: "reserve", partId: p.id })} disabled={busy} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-50 disabled:opacity-50">Reserve</button>}
                        {needsPart && p.available === 0 && p.fits && <button onClick={() => order(p.id)} className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-50">Order</button>}
                      </td>
                    </tr>
                  ))}
                  {parts.length === 0 && <tr><td colSpan={7} className="px-1.5 py-2 text-slate-500">No parts of this kind are stocked.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        )}
        <section className="rounded border border-slate-200 p-3">
          <h3 className="mb-2 font-semibold text-slate-700">{wo.repairType === "REPLACE" ? "3." : "2."} On-site repair and verification</h3>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => act({ action: "repair" })} disabled={busy || wo.status !== "READY_FOR_REPAIR"} data-testid="workorder-repair" className="flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-40"><Wrench size={12} /> Perform on-site repair</button>
            <button onClick={() => act({ action: "verify" })} disabled={busy || wo.status !== "TESTING"} data-testid="workorder-verify" className="flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1.5 font-medium text-white hover:bg-emerald-700 disabled:opacity-40"><Stethoscope size={12} /> Run post-repair verification</button>
          </div>
        </section>
      </div>
    </div>
  );
}

export function DiagnosticsTable({ lines }: { lines: { kind: string; label: string; name: string; verdict: string; reading: string }[] }) {
  const style: Record<string, string> = { PASS: "text-emerald-700", WARNING: "text-amber-700", FAIL: "text-red-700" };
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] text-xs" data-testid="diagnostic-results">
        <tbody>
          {lines.map((l) => (
            <tr key={l.kind} className="border-t border-slate-100">
              <td className="px-1.5 py-1 font-medium text-slate-700">{l.label}</td>
              <td className="px-1.5 py-1 text-slate-500">{l.name}</td>
              <td className={`px-1.5 py-1 font-semibold ${style[l.verdict] ?? ""}`}>{l.verdict}</td>
              <td className="px-1.5 py-1 text-slate-600">{l.reading}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Fact({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <dt className="text-[11px] text-slate-400">{k}</dt>
      <dd className="text-slate-700">{v}</dd>
    </div>
  );
}

/** Spare parts inventory. */
export function PartsPanel() {
  const push = useToastStore((s) => s.push);
  const [parts, setParts] = useState<(PartRow & { kind: string; compatibleModels: string; reserved: number; reservationStatus: string; onOrderQty: number; expectedAt: string | null })[] | null>(null);
  const [q, setQ] = useState("");
  const load = useCallback(async () => {
    const res = await fetch("/api/parts").catch(() => null);
    if (res?.ok) setParts((await res.json()).parts);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load and refresh while open
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);
  async function order(partId: string) {
    const res = await fetch("/api/parts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ partId }) });
    const data = await res.json();
    push(res.ok ? "success" : "error", data.message ?? data.error);
    if (res.ok) setParts(data.parts);
  }
  if (!parts) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  const shown = parts.filter((p) => `${p.partNumber} ${p.description} ${p.compatibleModels} ${p.kind}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="mrta-scroll h-full overflow-auto p-4" data-testid="parts">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800"><Package size={14} /> Spare parts</h2>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search parts" aria-label="Search parts" className="h-7 rounded border border-slate-300 px-2 text-xs" />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-xs">
          <thead className="bg-slate-50 text-left text-[11px] text-slate-500">
            <tr>{["Part number", "Description", "Compatible models", "Qty", "Reservation", "Location", "Condition", "Unit cost", ""].map((h) => <th key={h} className="px-2 py-1.5 font-medium">{h}</th>)}</tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id} data-part={p.partNumber} className="border-t border-slate-100">
                <td className="px-2 py-1.5 font-mono text-slate-700">{p.partNumber}</td>
                <td className="px-2 py-1.5 text-slate-700">{p.description}</td>
                <td className="px-2 py-1.5 text-slate-500">{p.compatibleModels === "*" ? "Any with this spec" : p.compatibleModels}</td>
                <td className={`px-2 py-1.5 font-medium ${p.available === 0 ? "text-red-700" : "text-slate-700"}`} data-testid="part-qty">{p.quantity}</td>
                <td className="px-2 py-1.5 text-slate-500">{p.reservationStatus}</td>
                <td className="px-2 py-1.5 text-slate-500">{p.location}</td>
                <td className="px-2 py-1.5 text-slate-500">{p.condition}</td>
                <td className="px-2 py-1.5 text-slate-500">${p.unitCost.toFixed(2)}</td>
                <td className="px-2 py-1.5 text-right">
                  {p.onOrderQty > 0 ? <span className="text-slate-500">{p.onOrderQty} on order</span> : <button onClick={() => order(p.id)} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-50"><Plus size={10} /> Order</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
