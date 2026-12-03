"use client";

import { useEffect, useState } from "react";
import { Check, FolderLock, X } from "lucide-react";
import FileExplorer from "@/components/shared/FileExplorer";

/**
 * Employee portal: My Files (File Explorer as the employee, on their own computer),
 * Request Shared Drive Access (Read or Modify only, with a justification; creates a real
 * REQ ticket pending the share owner's approval) and Approvals (for share owners).
 */

export function MyFiles() {
  return (
    <div className="h-[560px] overflow-hidden rounded border border-slate-200 bg-white">
      <FileExplorer base="/api/portal/files" technician={false} />
    </div>
  );
}

interface Requestable { id: string; name: string; uncPath: string; description: string; owner: string | null; access: string; accessLabel: string; pending: { level: string; status: string; ticket: string } | null }

export function RequestAccess({ created }: { created: (t: { id: string; number: string }) => void }) {
  const [shares, setShares] = useState<Requestable[] | null>(null);
  const [shareId, setShareId] = useState("");
  const [level, setLevel] = useState<"READ" | "MODIFY">("READ");
  const [justification, setJustification] = useState("");
  const [comments, setComments] = useState("");
  const [temporary, setTemporary] = useState(false);
  const [days, setDays] = useState("30");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    fetch("/api/portal/access-requests")
      .then((r) => r.json())
      .then((d) => setShares(d.shares ?? []));
  }, []);
  const share = shares?.find((s) => s.id === shareId) ?? null;
  const already = share && (share.access === "FULL_CONTROL" || share.access === "MODIFY" || (share.access === "READ" && level === "READ"));
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSending(true);
    const r = await fetch("/api/portal/access-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ shareId, level, justification, comments, durationDays: temporary ? days : null }) });
    const d = await r.json().catch(() => ({}));
    setSending(false);
    if (!r.ok) return setError(d.error ?? "The request couldn't be submitted.");
    created({ id: d.ticketId, number: d.ticket });
  }
  return (
    <form onSubmit={submit} className="max-w-2xl space-y-4 rounded border border-slate-200 bg-white p-4 text-sm" data-testid="access-request-form">
      <div>
        <label className="mb-1 block font-medium" htmlFor="share">
          Shared drive
        </label>
        <select id="share" value={shareId} onChange={(e) => setShareId(e.target.value)} required className="w-full rounded border border-slate-300 px-2 py-1.5">
          <option value="">Choose a shared drive…</option>
          {shares?.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} — {s.uncPath} (you have: {s.accessLabel}){s.pending ? ` · request ${s.pending.ticket} pending` : ""}
            </option>
          ))}
        </select>
        {share && (
          <p className="mt-1 text-xs text-slate-500">
            {share.description} · Approved by {share.owner ?? "IT administrators (no share owner is set)"}
          </p>
        )}
      </div>
      <fieldset>
        <legend className="mb-1 font-medium">Access level</legend>
        <label className="mr-4 inline-flex items-center gap-1.5">
          <input type="radio" name="level" checked={level === "READ"} onChange={() => setLevel("READ")} /> Read — open and copy files
        </label>
        <label className="inline-flex items-center gap-1.5">
          <input type="radio" name="level" checked={level === "MODIFY"} onChange={() => setLevel("MODIFY")} /> Modify — also create, edit and delete
        </label>
        <p className="mt-1 text-xs text-slate-500">Full Control is administrative access and can&apos;t be requested here.</p>
      </fieldset>
      <div>
        <label className="mb-1 block font-medium" htmlFor="just">
          Business justification
        </label>
        <textarea id="just" value={justification} onChange={(e) => setJustification(e.target.value)} required minLength={10} maxLength={1000} rows={3} className="w-full rounded border border-slate-300 px-2 py-1.5" placeholder="Why do you need this access?" />
      </div>
      <div>
        <label className="mb-1 block font-medium" htmlFor="comments">
          Additional comments (optional)
        </label>
        <textarea id="comments" value={comments} onChange={(e) => setComments(e.target.value)} rows={2} maxLength={1000} className="w-full rounded border border-slate-300 px-2 py-1.5" />
      </div>
      <label className="flex items-center gap-1.5">
        <input type="checkbox" checked={temporary} onChange={(e) => setTemporary(e.target.checked)} /> Temporary access for
        <input value={days} onChange={(e) => setDays(e.target.value)} disabled={!temporary} inputMode="numeric" className="w-14 rounded border border-slate-300 px-1.5 py-0.5 disabled:bg-slate-100" aria-label="Days" /> days
      </label>
      {already && <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">You already have {share!.accessLabel} on this drive.</p>}
      {error && (
        <p role="alert" className="rounded bg-red-50 px-2 py-1 text-red-700">
          {error}
        </p>
      )}
      <button disabled={sending || !shareId || !!already || !!share?.pending} className="rounded bg-blue-700 px-4 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50">
        {sending ? "Submitting…" : "Submit request"}
      </button>
      <p className="text-xs text-slate-500">The request goes to the share&apos;s owner for approval. Nothing is granted until it is approved and IT has added you to the right group.</p>
    </form>
  );
}

interface Approval { id: string; ticket: string; share: string; uncPath: string; levelLabel: string; requester: string; requesterTitle: string; justification: string; comments: string | null; durationDays: number | null; status: string; createdAt: string }

export function useApprovals() {
  const [approvals, setApprovals] = useState<Approval[] | null>(null);
  const reload = () =>
    fetch("/api/portal/approvals")
      .then((r) => r.json())
      .then((d) => setApprovals(d.approvals ?? []));
  useEffect(() => {
    reload();
  }, []);
  return { approvals, setApprovals, reload };
}

export function Approvals({ approvals, setApprovals }: { approvals: Approval[] | null; setApprovals: (a: Approval[]) => void }) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  async function decide(id: string, decision: "APPROVE" | "DENY") {
    setError(null);
    const r = await fetch("/api/portal/approvals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: id, decision, note: notes[id] ?? null }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return setError(d.error ?? "The decision couldn't be saved.");
    setApprovals(d.approvals ?? []);
  }
  if (!approvals) return <p className="text-sm text-slate-500">Loading…</p>;
  return (
    <div className="space-y-3 text-sm" data-testid="portal-approvals">
      {error && (
        <p role="alert" className="rounded bg-red-50 px-2 py-1 text-red-700">
          {error}
        </p>
      )}
      {!approvals.length && <p className="text-slate-500">Nothing is waiting for your approval.</p>}
      {approvals.map((a) => (
        <div key={a.id} className="rounded border border-slate-200 bg-white p-4">
          <p className="flex items-center gap-2 font-medium">
            <FolderLock size={16} className="text-amber-600" /> {a.requester} requests {a.levelLabel} on {a.share}
            <span className="ml-auto font-mono text-xs text-slate-500">{a.ticket}</span>
          </p>
          <p className="text-xs text-slate-500">
            {a.requesterTitle} · {a.uncPath} · submitted {new Date(a.createdAt).toLocaleString()}
            {a.durationDays ? ` · for ${a.durationDays} days` : ""}
          </p>
          <p className="mt-2">&ldquo;{a.justification}&rdquo;</p>
          {a.comments && <p className="text-slate-600">{a.comments}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input value={notes[a.id] ?? ""} onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })} placeholder={a.status === "PENDING_ADMIN_REVIEW" ? "Reason (required)" : "Note (required to deny)"} className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1" aria-label="Decision note" />
            <button onClick={() => decide(a.id, "APPROVE")} className="flex items-center gap-1 rounded bg-emerald-600 px-3 py-1 text-white">
              <Check size={14} /> Approve
            </button>
            <button onClick={() => decide(a.id, "DENY")} className="flex items-center gap-1 rounded border border-red-300 px-3 py-1 text-red-700">
              <X size={14} /> Deny
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
