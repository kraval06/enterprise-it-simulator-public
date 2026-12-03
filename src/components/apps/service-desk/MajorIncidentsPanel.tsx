"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertOctagon, ArrowLeft, CheckCircle2, Circle, Loader2, Megaphone, Pencil, RefreshCw, Search, UserCheck } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface IncidentRow {
  id: string;
  number: string;
  title: string;
  severity: string;
  status: string;
  startedAt: string;
  durationMs: number;
  departments: string[];
  services: string[];
  affectedEmployees: number;
  affectedDevices: number;
  ticketCount: number;
  ownerName: string | null;
  rootCause: string | null;
  recurrences: number;
}
interface IncidentDetail extends Omit<IncidentRow, "ticketCount"> {
  identifiedCause: string | null;
  restored: boolean;
  updates: { id: string; kind: string; body: string; authorName: string; recipients: number; createdAt: string }[];
  tickets: { id: string; number: string; status: string; shortDescription: string; checkPassing: boolean; requestingEmployee: { id: string; displayName: string } }[];
  progress: { total: number; open: number; resolved: number; independent: number };
  closure: { restored: boolean; rootCauseDocumented: boolean; canResolve: boolean; missing: string[] };
  allowedTransitions: string[];
}
interface InfraResource {
  id: string;
  name: string;
  type: string;
  status: string;
  services: { name: string; displayName: string }[];
}

const STATUS_STYLE: Record<string, string> = {
  INVESTIGATING: "bg-red-100 text-red-700",
  IDENTIFIED: "bg-orange-100 text-orange-700",
  MITIGATING: "bg-amber-100 text-amber-800",
  MONITORING: "bg-blue-100 text-blue-700",
  RESOLVED: "bg-emerald-100 text-emerald-700",
  CLOSED: "bg-slate-200 text-slate-600",
};
const STATUS_LABEL = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();
const SEV_STYLE: Record<string, string> = { SEV1: "bg-red-600 text-white", SEV2: "bg-orange-500 text-white", SEV3: "bg-amber-400 text-slate-900" };

export function formatDuration(ms: number) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export default function MajorIncidentsPanel({ selectedId, onSelect, onOpenTicket }: { selectedId: string | null; onSelect: (id: string | null) => void; onOpenTicket: (ticketId: string) => void }) {
  const [rows, setRows] = useState<IncidentRow[] | null>(null);
  const [scope, setScope] = useState<"session" | "all">("session");
  const load = useCallback(async () => {
    const res = await fetch(`/api/major-incidents${scope === "all" ? "?scope=all" : ""}`).catch(() => null);
    if (res?.ok) setRows((await res.json()).incidents);
  }, [scope]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load and refresh while open
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);

  if (selectedId) return <IncidentView id={selectedId} onBack={() => onSelect(null)} onOpenTicket={onOpenTicket} />;
  if (!rows) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  return (
    <div className="mrta-scroll h-full overflow-auto p-4" data-testid="major-incidents">
      <div className="mb-3 flex items-center gap-3">
        <h2 className="text-sm font-semibold text-slate-800">Major incidents</h2>
        <select value={scope} onChange={(e) => setScope(e.target.value as "session" | "all")} aria-label="Incident scope" className="h-7 rounded border border-slate-300 px-2 text-xs">
          <option value="session">This session</option>
          <option value="all">All sessions</option>
        </select>
        <button onClick={load} className="ml-auto flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50"><RefreshCw size={11} /> Refresh</button>
      </div>
      {rows.length === 0 && <p className="rounded border border-dashed border-slate-300 p-6 text-center text-xs text-slate-500">No major incidents. When something shared fails and several people report it, it appears here.</p>}
      <div className="overflow-x-auto">
        {rows.length > 0 && (
          <table className="w-full min-w-[820px] text-xs">
            <thead className="bg-slate-50 text-left text-[11px] text-slate-500">
              <tr>{["Incident", "Severity", "Status", "Title", "Started", "Duration", "Affected", "Tickets", "Owner"].map((h) => <th key={h} className="px-2 py-1.5 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} onClick={() => onSelect(r.id)} data-incident={r.number} className="cursor-pointer border-t border-slate-100 hover:bg-blue-50">
                  <td className="px-2 py-2 font-mono font-semibold text-slate-800">{r.number}</td>
                  <td className="px-2 py-2"><span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${SEV_STYLE[r.severity] ?? ""}`}>{r.severity}</span></td>
                  <td className="px-2 py-2"><span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLE[r.status] ?? ""}`}>{STATUS_LABEL(r.status)}</span></td>
                  <td className="px-2 py-2 text-slate-700">{r.title}</td>
                  <td className="px-2 py-2 text-slate-500">{new Date(r.startedAt).toLocaleTimeString()}</td>
                  <td className="px-2 py-2 text-slate-500">{formatDuration(r.durationMs)}</td>
                  <td className="px-2 py-2 text-slate-500">{r.affectedEmployees} people, {r.affectedDevices} devices</td>
                  <td className="px-2 py-2 text-slate-500">{r.ticketCount}</td>
                  <td className="px-2 py-2 text-slate-500">{r.ownerName ?? "Unowned"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function IncidentView({ id, onBack, onOpenTicket }: { id: string; onBack: () => void; onOpenTicket: (ticketId: string) => void }) {
  const push = useToastStore((s) => s.push);
  const [inc, setInc] = useState<IncidentDetail | null>(null);
  const [resources, setResources] = useState<InfraResource[]>([]);
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [resourceId, setResourceId] = useState("");
  const [component, setComponent] = useState("");
  const [explanation, setExplanation] = useState("");
  const [editingCause, setEditingCause] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(`/api/major-incidents/${id}`).catch(() => null);
    if (res?.ok) setInc((await res.json()).incident);
  }, [id]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load and refresh while open
    load();
    fetch("/api/infrastructure").then((r) => (r.ok ? r.json() : null)).then((d) => d && setResources(d.resources)).catch(() => undefined);
    const t = setInterval(load, 8_000);
    return () => clearInterval(t);
  }, [load]);

  async function act(body: Record<string, unknown>, after?: () => void) {
    setBusy(true);
    const res = await fetch(`/api/major-incidents/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    if (!res) return push("error", "The simulator server didn't respond.");
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    setInc(data.incident);
    push(data.correct === false ? "error" : "success", data.message);
    after?.();
  }

  if (!inc) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  const open = !["RESOLVED", "CLOSED"].includes(inc.status);
  const picked = resources.find((r) => r.id === resourceId);
  const components = picked ? [...picked.services.map((s) => ({ v: s.name, l: `${s.displayName} (${s.name})` })), { v: "Certificate", l: "Certificate" }, { v: "Uplink", l: "Uplink / physical link" }] : [];
  return (
    <div className="flex h-full flex-col" data-testid="incident-detail">
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} aria-label="Back to incidents" className="rounded p-1 hover:bg-slate-200"><ArrowLeft size={16} /></button>
        <AlertOctagon size={16} className="text-red-600" />
        <div className="min-w-0">
          <p className="font-mono text-sm font-semibold text-slate-800">{inc.number} <span className={`ml-1 rounded px-1.5 py-0.5 font-sans text-[10px] font-semibold ${SEV_STYLE[inc.severity] ?? ""}`}>{inc.severity}</span> <span data-testid="incident-status" className={`rounded px-1.5 py-0.5 font-sans text-[10px] font-medium ${STATUS_STYLE[inc.status] ?? ""}`}>{STATUS_LABEL(inc.status)}</span></p>
          <p className="truncate text-[11px] text-slate-500">{inc.title}</p>
        </div>
        <div className="ml-auto flex flex-wrap gap-1.5">
          {inc.status !== "CLOSED" && <button onClick={() => act({ action: "own" })} disabled={busy} className="flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50"><UserCheck size={12} /> Take ownership</button>}
          {inc.allowedTransitions.includes("MITIGATING") && inc.rootCause && inc.status !== "MONITORING" && <button onClick={() => act({ action: "status", status: "MITIGATING" })} disabled={busy} className="rounded border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50">Start mitigating</button>}
          {inc.allowedTransitions.includes("MONITORING") && inc.restored && <button onClick={() => act({ action: "status", status: "MONITORING" })} disabled={busy} className="rounded border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50">Move to monitoring</button>}
          {open && <button onClick={() => act({ action: "status", status: "RESOLVED" })} disabled={busy} data-testid="incident-resolve" className="rounded bg-emerald-600 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50">Resolve incident</button>}
          {inc.status === "RESOLVED" && <button onClick={() => act({ action: "status", status: "CLOSED" })} disabled={busy} className="rounded bg-slate-700 px-2 py-1 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50">Close incident</button>}
        </div>
      </div>
      <div className="mrta-scroll flex-1 overflow-auto p-4">
        <div className="mb-4 grid grid-cols-2 gap-3 text-xs md:grid-cols-4">
          <Fact k="Started" v={new Date(inc.startedAt).toLocaleString()} />
          <Fact k="Duration" v={formatDuration(inc.durationMs)} />
          <Fact k="Owner" v={inc.ownerName ?? "Unowned"} />
          <Fact k="Resolution progress" v={`${inc.progress.resolved} of ${inc.progress.total} tickets resolved`} />
          <Fact k="Employees affected" v={String(inc.affectedEmployees)} />
          <Fact k="Devices affected" v={String(inc.affectedDevices)} />
          <Fact k="Departments" v={inc.departments.join(", ") || "None recorded"} />
          <Fact k="Services" v={inc.services.join(", ") || "None recorded"} />
        </div>
        {open && (
          <section className="mb-4 rounded border border-slate-200 p-3 text-xs" data-testid="incident-closure">
            <h3 className="mb-1.5 font-semibold text-slate-700">Before it can be resolved</h3>
            <ul className="space-y-1">
              <Req ok={inc.closure.restored} label={inc.closure.restored ? "Shared service restored: the service checks pass" : "Shared service restored: the service checks still fail"} />
              <Req ok={inc.closure.rootCauseDocumented} label={inc.closure.rootCauseDocumented ? "Root cause documented" : "Root cause documented: record it below (allowed at every stage)"} />
            </ul>
            <p className="mt-1.5 text-[11px] text-slate-500">
              Related tickets don&apos;t block resolution: each resolves on its own when its check passes.
              {inc.progress.independent > 0 && ` ${inc.progress.independent} still open with their own separate fault on the user's computer; fix those from the ticket.`}
            </p>
          </section>
        )}
        {inc.recurrences > 0 && <p className="mb-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">This service came back and failed again {inc.recurrences} time(s). The underlying problem may still be there.</p>}
        <div className="grid gap-4 lg:grid-cols-2">
          <section className="rounded border border-slate-200 p-3">
            <h3 className="mb-2 text-xs font-semibold text-slate-700">Root cause</h3>
            {inc.rootCause && !editingCause ? (
              <div className="space-y-1.5 text-xs">
                <p className="text-slate-700" data-testid="incident-root-cause">{inc.rootCause}</p>
                {inc.identifiedCause && <p className="text-[11px] text-slate-500">Recorded finding: {inc.identifiedCause}</p>}
                <button onClick={() => setEditingCause(true)} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-50"><Pencil size={11} /> Edit root cause</button>
              </div>
            ) : (
              <div className="space-y-2 text-xs">
                <p className="text-slate-500">
                  {inc.rootCause
                    ? "Update the recorded finding. The change is kept in the timeline and audit log."
                    : inc.restored
                      ? "The service is back, but the root cause isn't documented yet. Record which server and component failed; this works at any stage."
                      : "Not identified yet. Use Network Administration and PowerShell to work out which server and service are at fault, then record it here."}
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <select value={resourceId} onChange={(e) => { setResourceId(e.target.value); setComponent(""); }} aria-label="Failed resource" className="h-8 rounded border border-slate-300 px-2">
                    <option value="">Choose the resource…</option>
                    {resources.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                  <select value={component} onChange={(e) => setComponent(e.target.value)} disabled={!picked} aria-label="Failed component" className="h-8 rounded border border-slate-300 px-2 disabled:bg-slate-50">
                    <option value="">Choose the component…</option>
                    {components.map((c) => <option key={c.v} value={c.v}>{c.l}</option>)}
                  </select>
                </div>
                <input value={explanation} onChange={(e) => setExplanation(e.target.value)} placeholder="What's your evidence?" aria-label="Evidence" className="h-8 w-full rounded border border-slate-300 px-2" />
                <div className="flex gap-1.5">
                  <button onClick={() => act({ action: "identify", resourceId, component, explanation }, () => { setExplanation(""); setEditingCause(false); })} disabled={busy || !resourceId || !component} data-testid="incident-record-cause" className="flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50"><Search size={12} /> {inc.rootCause ? "Save root cause" : "Record root cause"}</button>
                  {editingCause && <button onClick={() => setEditingCause(false)} className="rounded border border-slate-300 px-2.5 py-1.5 hover:bg-slate-50">Cancel</button>}
                </div>
              </div>
            )}
          </section>
          <section className="rounded border border-slate-200 p-3">
            <h3 className="mb-2 flex items-center gap-1 text-xs font-semibold text-slate-700"><Megaphone size={12} /> Publish an update to affected employees</h3>
            <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={2} aria-label="Status update" placeholder="What employees should know" className="w-full rounded border border-slate-300 p-2 text-xs" />
            <button onClick={() => act({ action: "communicate", body: message }, () => setMessage(""))} disabled={busy || !message.trim()} className="mt-1 rounded bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50">Publish</button>
          </section>
        </div>
        <section className="mt-4">
          <h3 className="mb-1 text-xs font-semibold text-slate-700">Related tickets</h3>
          <div className="overflow-x-auto rounded border border-slate-200">
            <table className="w-full min-w-[560px] text-xs">
              <tbody>
                {inc.tickets.map((t) => (
                  <tr key={t.id} className="border-t border-slate-100 first:border-t-0">
                    <td className="px-2 py-1.5"><button onClick={() => onOpenTicket(t.id)} className="font-mono text-blue-700 hover:underline">{t.number}</button></td>
                    <td className="px-2 py-1.5 text-slate-700">{t.shortDescription}</td>
                    <td className="px-2 py-1.5 text-slate-500">{t.requestingEmployee.displayName}</td>
                    <td className="px-2 py-1.5 text-slate-500">{t.status.replaceAll("_", " ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <section className="mt-4">
          <h3 className="mb-1 text-xs font-semibold text-slate-700">Investigation notes and timeline</h3>
          <div className="mb-2 flex gap-2">
            <input value={note} onChange={(e) => setNote(e.target.value)} aria-label="Investigation note" placeholder="Add a note" className="h-8 flex-1 rounded border border-slate-300 px-2 text-xs" />
            <button onClick={() => act({ action: "note", body: note }, () => setNote(""))} disabled={busy || !note.trim()} className="rounded border border-slate-300 px-2.5 text-xs hover:bg-slate-50 disabled:opacity-50">Add</button>
          </div>
          <ul className="space-y-1 text-xs">
            {[...inc.updates].reverse().map((u) => (
              <li key={u.id} className="rounded border border-slate-100 px-2 py-1.5">
                <span className="text-[10px] uppercase tracking-wide text-slate-400">{u.kind} · {new Date(u.createdAt).toLocaleTimeString()} · {u.authorName}{u.kind === "COMMUNICATION" ? ` · ${u.recipients} recipients` : ""}</span>
                <p className="text-slate-700">{u.body}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

function Req({ ok, label }: { ok: boolean; label: string }) {
  return (
    <li className={`flex items-center gap-1.5 ${ok ? "text-emerald-700" : "text-slate-600"}`}>
      {ok ? <CheckCircle2 size={13} /> : <Circle size={13} className="text-slate-400" />} {label}
    </li>
  );
}

function Fact({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <p className="text-[11px] text-slate-400">{k}</p>
      <p className="text-slate-700">{v}</p>
    </div>
  );
}
