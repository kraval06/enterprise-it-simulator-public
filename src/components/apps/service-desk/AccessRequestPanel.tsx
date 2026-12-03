"use client";

import { useCallback, useEffect, useState } from "react";
import { FolderLock, ShieldAlert } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

/**
 * A shared drive access request on its ticket: who asked, for what, who must approve, the
 * decision, the group and the verification. Approving is a decision (owner, or an
 * administrator with a reason, recorded as an override); granting is a separate step that
 * is only possible after approval and verifies the result before the ticket can resolve.
 */

interface Req {
  id: string;
  status: string;
  level: string;
  levelLabel: string;
  justification: string;
  comments: string | null;
  durationDays: number | null;
  accessExpiresAt: string | null;
  share: { name: string; uncPath: string };
  employee: { displayName: string; username: string };
  approver: { displayName: string; username: string } | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  override: boolean;
  groupName: string | null;
  fulfilledAt: string | null;
  fulfilledByName: string | null;
  verification: string | null;
  currentAccess: string;
  canDecide: boolean;
  decideMode: "OWNER" | "ADMIN_REVIEW" | "OVERRIDE" | null;
  decideBlockedReason: string | null;
  canFulfill: boolean;
}

const STATUS: Record<string, string> = {
  PENDING_APPROVAL: "bg-amber-100 text-amber-800",
  PENDING_ADMIN_REVIEW: "bg-amber-100 text-amber-800",
  APPROVED: "bg-sky-100 text-sky-800",
  FULFILLED: "bg-emerald-100 text-emerald-800",
  DENIED: "bg-red-100 text-red-800",
  EXPIRED: "bg-slate-200 text-slate-700",
  CANCELLED: "bg-slate-200 text-slate-700",
};

export default function AccessRequestPanel({ ticketId, onChanged }: { ticketId: string; onChanged: () => void }) {
  const push = useToastStore((s) => s.push);
  const [req, setReq] = useState<Req | null | undefined>(undefined);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const r = await fetch(`/api/tickets/${ticketId}/access-request`);
    const d = await r.json().catch(() => ({}));
    setReq(r.ok ? d.request : null);
  }, [ticketId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load with the ticket
    load();
  }, [load]);
  if (!req) return null;

  async function act(action: string) {
    setBusy(true);
    const r = await fetch(`/api/tickets/${ticketId}/access-request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, note: note || null }) });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) return push("error", d.error ?? "Action failed");
    setReq(d.request);
    setNote("");
    if (action === "fulfill") push(d.result?.verification?.ok ? "success" : "error", d.result?.verification?.ok ? "Access granted and verified." : `Verification failed: ${d.result?.verification?.text ?? "see the ticket."} The ticket stays open.`);
    else push("success", action === "approve" ? "Request approved." : "Request denied.");
    onChanged();
  }

  const reasonNeeded = req.decideMode === "ADMIN_REVIEW" || req.decideMode === "OVERRIDE";
  return (
    <section className="mb-4 rounded border border-amber-200 bg-amber-50/40 p-3 text-xs" data-testid="access-request-panel">
      <div className="mb-2 flex items-center gap-2">
        <FolderLock className="h-4 w-4 text-amber-600" />
        <span className="text-sm font-semibold">Shared drive access request</span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${STATUS[req.status] ?? "bg-slate-100"}`}>{req.status.replaceAll("_", " ")}</span>
        {req.override && <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-800">ADMIN OVERRIDE</span>}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 md:grid-cols-3">
        <Item k="Requester" v={`${req.employee.displayName} (${req.employee.username})`} />
        <Item k="Share" v={req.share.uncPath} />
        <Item k="Requested" v={`${req.levelLabel}${req.durationDays ? ` for ${req.durationDays} days` : ""}`} />
        <Item k="Approver" v={req.approver ? `${req.approver.displayName} (share owner)` : "Administrative review (no owner)"} />
        <Item k="Current effective access" v={req.currentAccess} />
        {req.groupName && <Item k="Access group" v={req.groupName} />}
        {req.decidedByName && <Item k="Decision" v={`${req.decidedByName}, ${new Date(req.decidedAt!).toLocaleString()}${req.decisionNote ? ` — "${req.decisionNote}"` : ""}`} />}
        {req.fulfilledByName && <Item k="Granted by" v={`${req.fulfilledByName}, ${new Date(req.fulfilledAt!).toLocaleString()}`} />}
        {req.accessExpiresAt && <Item k="Access expires" v={new Date(req.accessExpiresAt).toLocaleString()} />}
      </dl>
      <p className="mt-2">
        <span className="text-slate-500">Justification:</span> {req.justification}
      </p>
      {req.comments && (
        <p>
          <span className="text-slate-500">Comments:</span> {req.comments}
        </p>
      )}
      {req.verification && <p className="mt-1 rounded bg-white px-2 py-1">Verification: {req.verification}</p>}
      {req.canDecide ? (
        <div className="mt-2 space-y-1">
          {reasonNeeded && (
            <p className="flex items-center gap-1 text-red-700">
              <ShieldAlert className="h-3.5 w-3.5" />
              {req.decideMode === "OVERRIDE" ? "You're deciding instead of the share owner. This is recorded as an administrator override and needs a reason." : "No share owner is set: this is an administrative review and needs a reason."}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={reasonNeeded ? "Reason (required)" : "Note (required to deny)"} className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1" aria-label="Decision reason" />
            <button disabled={busy} onClick={() => act("approve")} className="rounded bg-emerald-600 px-3 py-1 text-white disabled:opacity-50">
              {req.decideMode === "OVERRIDE" ? "Override: approve" : "Approve"}
            </button>
            <button disabled={busy} onClick={() => act("deny")} className="rounded border border-red-300 px-3 py-1 text-red-700 disabled:opacity-50">
              {req.decideMode === "OVERRIDE" ? "Override: deny" : "Deny"}
            </button>
          </div>
        </div>
      ) : (
        ["PENDING_APPROVAL", "PENDING_ADMIN_REVIEW"].includes(req.status) && <p className="mt-2 text-slate-600">{req.decideBlockedReason} Changing the ticket status doesn&apos;t approve it.</p>
      )}
      {req.canFulfill && (
        <div className="mt-2 flex items-center gap-2">
          <button disabled={busy} onClick={() => act("fulfill")} className="rounded bg-sky-600 px-3 py-1 text-white disabled:opacity-50">
            Grant approved access
          </button>
          <span className="text-slate-500">Adds {req.employee.displayName} to the approved group, then checks effective access and that the share opens from their computer.</span>
        </div>
      )}
    </section>
  );
}

function Item({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <dt className="text-slate-500">{k}</dt>
      <dd className="font-medium">{v}</dd>
    </div>
  );
}
