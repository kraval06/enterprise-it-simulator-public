"use client";

import { useEffect, useState } from "react";
import { Mail } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface Mailbox {
  usedGB: number;
  quotaGB: number;
  percentUsed: number;
  archiveEnabled: boolean;
  forwardingAddress: string | null;
  delegateList: string[];
}
interface EmployeeLite {
  id: string;
  displayName: string;
  username: string;
}

/** Exchange Online mailbox settings for one user. */
export default function MailboxesPanel() {
  const push = useToastStore((s) => s.push);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<EmployeeLite[]>([]);
  const [who, setWho] = useState<EmployeeLite | null>(null);
  const [box, setBox] = useState<Mailbox | null>(null);
  const [delegate, setDelegate] = useState("");

  useEffect(() => {
    if (!q.trim()) return;
    const t = setTimeout(async () => {
      const res = await fetch(`/api/employees?q=${encodeURIComponent(q)}`).catch(() => null);
      if (res?.ok) {
        const data = await res.json();
        setResults((data.employees ?? []).slice(0, 10));
      }
    }, 200);
    return () => clearTimeout(t);
  }, [q]);

  async function open(e: EmployeeLite) {
    setWho(e);
    setBox(null);
    const res = await fetch(`/api/employees/${e.id}/mailbox`).catch(() => null);
    if (res?.ok) setBox((await res.json()).mailbox);
  }
  async function act(body: Record<string, unknown>) {
    const res = await fetch(`/api/employees/${who!.id}/mailbox`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    if (!res) return push("error", "The simulator server didn't respond.");
    const data = await res.json();
    if (!res.ok) return push("error", data.error);
    setBox(data.mailbox);
    setDelegate("");
    push("success", "Mailbox updated.");
  }

  return (
    <div className="mrta-scroll h-full overflow-auto p-4 text-xs" data-testid="mailboxes">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a user by name or username" aria-label="Find a mailbox" className="mb-2 h-8 w-full max-w-md rounded border border-slate-300 px-2" />
      {q.trim() && results.length > 0 && (
        <ul className="mb-3 max-w-md rounded border border-slate-200">
          {results.map((e) => (
            <li key={e.id}><button onClick={() => open(e)} className={`w-full px-3 py-1.5 text-left hover:bg-slate-50 ${who?.id === e.id ? "bg-blue-50" : ""}`}>{e.displayName} <span className="font-mono text-slate-400">{e.username}</span></button></li>
          ))}
        </ul>
      )}
      {!who && <p className="text-slate-500">Search for a user to open their mailbox.</p>}
      {who && box && (
        <div className="max-w-xl space-y-3 rounded border border-slate-200 p-3">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800"><Mail size={14} /> {who.displayName}</h3>
          <div>
            <p className="mb-1 text-slate-600" data-testid="mailbox-usage">{box.usedGB.toFixed(1)} GB of {box.quotaGB} GB used ({box.percentUsed}%)</p>
            <div className="h-2 rounded bg-slate-100"><div className={`h-2 rounded ${box.percentUsed >= 95 ? "bg-red-500" : "bg-blue-600"}`} style={{ width: `${Math.min(100, box.percentUsed)}%` }} /></div>
          </div>
          <div className="flex items-center justify-between">
            <p>Online archive: {box.archiveEnabled ? "Enabled" : "Not enabled"}</p>
            {!box.archiveEnabled && <button onClick={() => act({ action: "enable-archive" })} className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50">Enable archive</button>}
          </div>
          <div className="flex items-center justify-between">
            <p>Forwarding: {box.forwardingAddress ?? "None"}</p>
            {box.forwardingAddress && <button onClick={() => act({ action: "remove-forwarding" })} className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50">Remove forwarding</button>}
          </div>
          <div>
            <p className="mb-1">Delegates</p>
            {box.delegateList.length === 0 && <p className="mb-1 text-slate-500">None.</p>}
            {box.delegateList.map((d) => (
              <div key={d} className="mb-1 flex items-center justify-between rounded border border-slate-100 px-2 py-1">
                <span className="font-mono">{d}</span>
                <button onClick={() => act({ action: "remove-delegate", username: d })} className="text-red-700 hover:underline">Remove</button>
              </div>
            ))}
            <div className="flex gap-2">
              <input value={delegate} onChange={(e) => setDelegate(e.target.value)} placeholder="Username" aria-label="Delegate username" className="h-8 flex-1 rounded border border-slate-300 px-2" />
              <button onClick={() => act({ action: "add-delegate", username: delegate })} disabled={!delegate.trim()} className="rounded border border-slate-300 px-2 hover:bg-slate-50 disabled:opacity-50">Add delegate</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
