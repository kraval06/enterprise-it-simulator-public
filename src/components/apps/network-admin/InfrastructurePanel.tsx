"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Play, RefreshCw, ShieldCheck, Square, Wrench } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { confirmRisk } from "@/store/riskStore";

interface Resource {
  id: string;
  name: string;
  type: string;
  ipAddress: string;
  status: string;
  services: { id: string; name: string; displayName: string; status: string; blocker: string | null }[];
  certificates: { id: string; name: string; subject: string; issuedAt: string; expiresAt: string }[];
  events: { id: string; timestamp: string; level: string; source: string; eventId: number; message: string }[];
}
interface Fix {
  id: string;
  label: string;
  description: string;
}

/** Services, certificates, event logs and maintenance for one server or network device. */
export default function InfrastructurePanel() {
  const push = useToastStore((s) => s.push);
  const [resources, setResources] = useState<Resource[] | null>(null);
  const [fixes, setFixes] = useState<Fix[]>([]);
  const [id, setId] = useState("");
  const [fixId, setFixId] = useState("");
  const [busy, setBusy] = useState(false);
  const [now] = useState(() => Date.now());
  const load = useCallback(async () => {
    const res = await fetch("/api/infrastructure").catch(() => null);
    if (res?.ok) {
      const data = await res.json();
      setResources(data.resources);
      setFixes(data.fixes);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load and refresh while open
    load();
    const t = setInterval(load, 8_000);
    return () => clearInterval(t);
  }, [load]);

  async function post(body: Record<string, unknown>) {
    setBusy(true);
    const res = await fetch("/api/infrastructure", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    if (!res) return push("error", "The simulator server didn't respond.");
    const data = await res.json();
    push(res.ok ? "success" : "error", data.message ?? data.error);
    if (res.ok) setResources(data.resources);
  }

  if (!resources) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  const r = resources.find((x) => x.id === id) ?? resources[0];
  return (
    <div className="flex h-full min-h-0 flex-col sm:flex-row" data-testid="infrastructure-console">
      <aside className="mrta-scroll max-h-40 shrink-0 overflow-auto border-b border-slate-200 sm:max-h-none sm:w-56 sm:border-b-0 sm:border-r">
        {resources.map((x) => (
          <button key={x.id} onClick={() => setId(x.id)} data-resource={x.name} className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-xs ${x.id === r.id ? "bg-blue-50 font-medium text-blue-800" : "hover:bg-slate-50"}`}>
            <span className="truncate font-mono">{x.name}</span>
            <span className={`ml-2 h-2 w-2 shrink-0 rounded-full ${x.status === "Online" ? "bg-emerald-500" : x.status === "Degraded" ? "bg-amber-500" : "bg-red-500"}`} title={x.status} />
          </button>
        ))}
      </aside>
      <div className="mrta-scroll min-w-0 flex-1 space-y-4 overflow-auto p-4 text-xs">
        <div className="flex items-center gap-2">
          <h3 className="font-mono text-sm font-semibold text-slate-800">{r.name}</h3>
          <span className="text-slate-500">{r.ipAddress} · {r.status}</span>
          <button onClick={load} className="ml-auto flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-50"><RefreshCw size={11} /> Refresh</button>
        </div>
        <section>
          <h4 className="mb-1 font-semibold text-slate-700">Services</h4>
          {r.services.length === 0 && <p className="text-slate-500">No managed services on this device.</p>}
          {r.services.map((s) => (
            <div key={s.id} data-service={s.name} className="mb-1 flex items-center justify-between rounded border border-slate-100 px-3 py-1.5">
              <div>
                <p className="font-medium text-slate-800">{s.displayName} <span className="font-mono font-normal text-slate-400">{s.name}</span></p>
                <p className={s.status === "Running" ? "text-emerald-700" : "text-red-700"}>{s.status}</p>
              </div>
              {s.status === "Running" ? (
                <button disabled={busy} onClick={async () => { if (await confirmRisk("INFRA_SERVICE_STOP", `Stop ${s.displayName} on ${r.name}?`, [r.id])) await post({ action: "stop", serviceId: s.id }); }} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50"><Square size={10} /> Stop</button>
              ) : (
                <button disabled={busy} onClick={() => post({ action: "start", serviceId: s.id })} className="flex items-center gap-1 rounded bg-emerald-600 px-2 py-1 text-white hover:bg-emerald-700 disabled:opacity-50"><Play size={10} /> Start</button>
              )}
            </div>
          ))}
        </section>
        <section>
          <h4 className="mb-1 font-semibold text-slate-700">Certificates</h4>
          {r.certificates.length === 0 && <p className="text-slate-500">None on this device.</p>}
          {r.certificates.map((c) => {
            const expired = new Date(c.expiresAt).getTime() < now;
            return (
              <div key={c.id} className="mb-1 flex items-center justify-between rounded border border-slate-100 px-3 py-1.5">
                <div>
                  <p className="font-medium text-slate-800">{c.name} <span className="font-normal text-slate-500">{c.subject}</span></p>
                  <p className={expired ? "text-red-700" : "text-slate-500"}>{expired ? "Expired" : "Expires"} {new Date(c.expiresAt).toLocaleDateString()}</p>
                </div>
                <button disabled={busy} onClick={() => post({ action: "renew", certificateId: c.id })} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50"><ShieldCheck size={11} /> Renew</button>
              </div>
            );
          })}
        </section>
        <section>
          <h4 className="mb-1 font-semibold text-slate-700">Maintenance</h4>
          <div className="flex flex-wrap items-center gap-2">
            <select value={fixId} onChange={(e) => setFixId(e.target.value)} aria-label="Maintenance action" className="h-8 min-w-0 flex-1 rounded border border-slate-300 px-2">
              <option value="">Choose an action…</option>
              {fixes.map((f) => <option key={f.id} value={f.id} title={f.description}>{f.label}</option>)}
            </select>
            <button disabled={busy || !fixId} onClick={() => post({ action: "maintain", resourceId: r.id, fixId })} className="flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50"><Wrench size={11} /> Run</button>
          </div>
        </section>
        <section>
          <h4 className="mb-1 font-semibold text-slate-700">Event log</h4>
          {r.events.length === 0 && <p className="text-slate-500">No recent events.</p>}
          <ul className="space-y-1">
            {r.events.map((e) => (
              <li key={e.id} className="rounded border border-slate-100 px-3 py-1.5">
                <span className={e.level === "Error" ? "font-medium text-red-700" : e.level === "Warning" ? "font-medium text-amber-700" : "text-slate-500"}>{e.level}</span>
                <span className="text-slate-400"> · {new Date(e.timestamp).toLocaleTimeString()} · {e.source} · Event {e.eventId}</span>
                <p className="text-slate-700">{e.message}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
