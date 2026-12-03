"use client";

import TicketOperationsBar from "./TicketOperationsBar";
import TicketAttachments from "./TicketAttachments";
import { useEffect, useState } from "react";
import { ArrowLeft, Loader2, ShieldAlert, ShieldCheck, Send, BookOpen, Plus, X, FileText, Timer, Archive, Check, MessageSquare } from "lucide-react";
import { STATUS_ORDER, STATUS_LABELS } from "@/lib/ticketOrdering";
import type { TicketDetail as TicketDetailType } from "./types";
import { useToastStore } from "@/store/toastStore";
import { useOperator } from "@/components/desktop/OperatorContext";
import ArticlePicker from "@/components/apps/knowledge-base/ArticlePicker";
import TicketHintsPanel from "./TicketHintsPanel";
import AccessRequestPanel from "./AccessRequestPanel";
import TicketActivityTimeline from "@/components/shared/TicketActivityTimeline";

interface ResolutionPreview {
  ok: boolean;
  automated: boolean;
  reason: string;
  conditions: { ok: boolean; reason: string }[];
}

/** Seconds left on a persisted server-side deadline, re-rendered every second. */
function useCountdown(deadline: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [deadline]);
  return deadline ? Math.max(0, Math.ceil((new Date(deadline).getTime() - now) / 1000)) : null;
}

export default function TicketDetail({
  ticketId,
  onBack,
  onChanged,
  onOpenIncident,
  onOpenWorkOrder,
}: {
  ticketId: string;
  onBack: () => void;
  onChanged: () => void;
  onOpenIncident: (id: string) => void;
  onOpenWorkOrder: (id: string) => void;
}) {
  const [ticket, setTicket] = useState<TicketDetailType | null>(null);
  const [resolutionPreview, setResolutionPreview] = useState<ResolutionPreview | null>(null);
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [awaitReply, setAwaitReply] = useState(false);
  const [pendingReplies, setPendingReplies] = useState<{ id: string; kind: string; dueAt: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [linkingArticle, setLinkingArticle] = useState(false);
  const [resolving, setResolving] = useState<"RESOLVED" | "CLOSED" | null>(null);
  const push = useToastStore((s) => s.push);
  const operator = useOperator();

  async function load() {
    const res = await fetch(`/api/tickets/${ticketId}`).catch(() => null);
    if (!res) return; // polled — a dropped request is retried on the next tick
    const data = await res.json();
    if (res.ok) {
      setTicket(data.ticket);
      setResolutionPreview(data.resolutionPreview);
      setPendingReplies(data.pendingReplies ?? []);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch/init on mount
    load();
    // Automatic transitions happen server-side while the technician works in other
    // consoles; refresh on those events and poll so the status/countdown stay live.
    const onChange = () => load();
    window.addEventListener("mrta:tickets-changed", onChange);
    const interval = setInterval(load, 8_000);
    return () => {
      window.removeEventListener("mrta:tickets-changed", onChange);
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticketId]);

  // While the requester is "typing", poll faster so their reply appears promptly. The
  // reply itself is scheduled and sent server-side, so nothing is lost if this unmounts.
  const waiting = pendingReplies.length > 0;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(load, 2_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, ticketId]);

  const closesIn = useCountdown(ticket?.status === "RESOLVED" ? ticket.autoCloseAt : null);
  useEffect(() => {
    // When the countdown runs out, fetch again to pick up the server's closure.
    if (closesIn === 0) {
      const t = setTimeout(load, 1500);
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closesIn]);

  async function changeStatus(status: string, resolution?: Record<string, unknown>) {
    // Resolving by hand (or closing without notes) always asks for resolution notes.
    if (!resolution && ticket && ((status === "RESOLVED" && ticket.status !== "RESOLVED") || (status === "CLOSED" && !ticket.resolutionNotes))) {
      setResolving(status as "RESOLVED" | "CLOSED");
      return;
    }
    setBusy(true);
    const res = await fetch(`/api/tickets/${ticketId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, resolution }),
    });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "Could not change status");
      return;
    }
    setResolving(null);
    push("success", `Ticket moved to ${STATUS_LABELS[status as keyof typeof STATUS_LABELS] ?? status}.`);
    await load();
    onChanged();
  }

  async function assignToMe() {
    setBusy(true);
    const res = await fetch(`/api/tickets/${ticketId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assignedTechnicianId: operator.id }),
    });
    setBusy(false);
    if (res.ok) {
      push("success", "Ticket assigned to you.");
      await load();
      onChanged();
    }
  }

  async function submitNote() {
    if (!note.trim()) return;
    setBusy(true);
    const res = await fetch(`/api/tickets/${ticketId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: note, visibility: "INTERNAL" }),
    });
    setBusy(false);
    if (res.ok) {
      setNote("");
      await load();
    }
  }

  async function sendMessage() {
    if (!message.trim() || busy) return;
    setBusy(true);
    const res = await fetch(`/api/tickets/${ticketId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: message, visibility: "CUSTOMER", awaitReply }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "Message not sent");
      return;
    }
    setMessage("");
    if (data.noReplyReason) push("info", `Sent. No automatic reply: ${data.noReplyReason}.`);
    await load();
    onChanged();
  }

  async function linkArticle(articleId: string) {
    const res = await fetch(`/api/tickets/${ticketId}/kb-links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ articleId }),
    });
    const data = await res.json();
    if (!res.ok) {
      push("error", data.error ?? "Failed to link article");
      return;
    }
    push("success", "Article linked.");
    setLinkingArticle(false);
    await load();
  }

  async function unlinkArticle(articleId: string) {
    const res = await fetch(`/api/tickets/${ticketId}/kb-links`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ articleId }),
    });
    if (res.ok) await load();
  }

  async function convertToArticle() {
    setBusy(true);
    const res = await fetch(`/api/tickets/${ticketId}/convert-to-article`, { method: "POST" });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "Conversion failed");
      return;
    }
    push("success", `Draft article ${data.article.articleId} created from this ticket's resolution.`);
    await load();
  }

  if (!ticket) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 className="animate-spin" size={20} />
      </div>
    );
  }

  return (
    <div className="relative flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <button onClick={onBack} className="rounded p-1 hover:bg-slate-200">
          <ArrowLeft size={16} />
        </button>
        <div>
          <p className="font-mono text-sm font-semibold text-slate-800">{ticket.number}</p>
          <p className="text-[11px] text-slate-500">{ticket.shortDescription}</p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {!ticket.assignedTechnician && (
            <button onClick={assignToMe} disabled={busy} className="rounded bg-slate-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800">
              Assign to me
            </button>
          )}
          <select
            value={ticket.status}
            disabled={busy || ticket.archived}
            onChange={(e) => changeStatus(e.target.value)}
            aria-label="Ticket status"
            className="rounded border border-slate-300 px-2 py-1.5 text-xs"
          >
            {STATUS_ORDER.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mrta-scroll flex-1 overflow-auto p-4">
        <div className="mb-3">
          <TicketOperationsBar ticketId={ticket.id} majorIncidentId={ticket.majorIncidentId} deviceId={ticket.affectedDevice?.id ?? null} description={ticket.shortDescription} onOpenIncident={onOpenIncident} onOpenWorkOrder={onOpenWorkOrder} />
        </div>
        {ticket.subcategory === "Access Request" && <AccessRequestPanel ticketId={ticket.id} onChanged={() => (load(), onChanged())} />}
        <div className="mb-4 grid grid-cols-4 gap-3 text-xs">
          <Field label="Requester" value={`${ticket.requestingEmployee.displayName}${ticket.requestingEmployee.deletedAt ? " (account deleted)" : ""}`} />
          <Field label="Category" value={`${ticket.category}${ticket.subcategory ? ` / ${ticket.subcategory}` : ""}`} />
          <Field label="Priority" value={ticket.priority} />
          <Field label="Assignment group" value={ticket.assignmentGroup} />
          <Field label="Impact" value={ticket.impact} />
          <Field label="Urgency" value={ticket.urgency} />
          <Field label="Assigned technician" value={ticket.assignedTechnician?.displayName ?? "Unassigned"} />
          <Field label="SLA deadline" value={new Date(ticket.slaDeadline).toLocaleString()} />
          <Field label="Source" value={ticket.source.replaceAll("_", " ")} />
          <Field
            label="Validation"
            value={
              !ticket.resolutionCheck
                ? "Manual triage — resolve with notes"
                : ticket.autoResolveSuspended
                  ? "Automated check paused (requester reopened)"
                  : ticket.intakeMatch === "EXISTING_FAULT" && ticket.linkedTicket
                    ? `Automated — same fault as ${ticket.linkedTicket.number}`
                    : "Automated — resolves when the fix is verified"
            }
          />
        </div>

        {ticket.archived && (
          <div className="mb-4 flex items-start gap-2 rounded border border-slate-300 bg-slate-100 px-3 py-2 text-xs text-slate-600">
            <Archive size={14} className="mt-0.5 shrink-0" />
            <div>
              <p className="font-medium">Archived — read-only</p>
              <p>{ticket.archiveReason}</p>
            </div>
          </div>
        )}

        {ticket.status === "RESOLVED" && closesIn !== null && (
          <div className="mb-4 flex items-center gap-2 rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-800" data-testid="auto-close-countdown">
            <Timer size={14} className="shrink-0" />
            <span>
              Resolved{ticket.resolvedAt ? ` at ${new Date(ticket.resolvedAt).toLocaleTimeString()}` : ""} — closes automatically in{" "}
              <span className="font-mono font-semibold">
                {Math.floor(closesIn / 60)}:{String(closesIn % 60).padStart(2, "0")}
              </span>{" "}
              if the fix holds. If the issue comes back first, the ticket reopens.
            </span>
          </div>
        )}

        {["RESOLVED", "CLOSED"].includes(ticket.status) && (
          <div className="mb-4 rounded border border-emerald-200 bg-white p-3 text-xs" data-testid="resolution-record">
            <p className="mb-1 font-medium text-emerald-800">Resolution</p>
            <dl className="mb-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-slate-600">
              <dt>Status changed by</dt>
              <dd>{ticket.resolvedByName ?? "not recorded"}{ticket.resolvedByType === "SYSTEM" ? " (no human)" : ticket.resolvedByType === "AUTOMATION" ? " (automated workflow — no technician)" : ""}</dd>
              <dt>Fix performed by</dt>
              <dd>{ticket.correctiveActionByName ?? "unknown — no corrective action in the audit log"}</dd>
              <dt>Notes by</dt>
              <dd>{ticket.resolutionNotesBy ?? "—"}</dd>
              <dt>Assigned technician</dt>
              <dd>{ticket.assignedTechnician?.displayName ?? "Unassigned"}</dd>
            </dl>
            <p className="whitespace-pre-line text-slate-800">{ticket.resolutionNotes ?? "(resolution notes not recorded — resolved before notes were required)"}</p>
          </div>
        )}

        <div className="mb-4 rounded border border-slate-200 bg-slate-50 p-3 text-sm">
          <p className="mb-1 text-xs font-medium text-slate-500">Description</p>
          <p className="whitespace-pre-line text-slate-800">{ticket.description}</p>
          {ticket.affectedDevice && <p className="mt-1 text-xs text-slate-500">Affected device: {ticket.affectedDevice.hostname}</p>}
          {ticket.affectedAsset && <p className="mt-1 text-xs text-slate-500">Affected asset: {ticket.affectedAsset.assetTag}</p>}
        </div>

        {resolutionPreview && (
          <div
            className={`mb-4 flex items-start gap-2 rounded border px-3 py-2 text-xs ${
              resolutionPreview.ok ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-amber-200 bg-amber-50 text-amber-700"
            }`}
          >
            {resolutionPreview.ok ? <ShieldCheck size={14} className="mt-0.5 shrink-0" /> : <ShieldAlert size={14} className="mt-0.5 shrink-0" />}
            <div>
              <p className="font-medium">
                {!resolutionPreview.automated ? "Manual ticket — no automated check" : resolutionPreview.ok ? "Resolution check: PASS" : "Resolution check: NOT YET SATISFIED"}
              </p>
              {resolutionPreview.conditions.length > 1 ? (
                <ul className="mt-0.5 space-y-0.5">
                  {resolutionPreview.conditions.map((c, i) => (
                    <li key={i} className="flex items-start gap-1">
                      {c.ok ? <Check size={11} className="mt-0.5 shrink-0 text-emerald-600" /> : <X size={11} className="mt-0.5 shrink-0 text-amber-600" />}
                      {c.reason}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{resolutionPreview.reason}</p>
              )}
              {!resolutionPreview.ok && resolutionPreview.automated && (
                <p className="mt-1 text-amber-600">
                  Fix the underlying issue in the appropriate console. The simulator checks the real system state and moves this
                  ticket to Resolved automatically once the fix is verified — no need to change the status yourself.
                </p>
              )}
            </div>
          </div>
        )}

        <div className="mb-4">
          <TicketActivityTimeline
            key={ticket.id}
            compact
            streamUrl={`/api/tickets/${ticket.id}/stream`}
            audience="staff"
            onTicket={(live) => {
              if (live.status !== ticket.status || (live.assignedTo ?? null) !== (ticket.assignedTechnician?.displayName ?? null)) load();
            }}
            onTakeOver={async () => {
              const res = await fetch(`/api/tickets/${ticket.id}/automation`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "take-over" }) });
              const data = await res.json();
              if (!res.ok) return push("error", data.error ?? "Could not take over");
              push("success", "You took over this ticket from Automated Support.");
              await load();
              onChanged();
            }}
          />
        </div>

        <TicketHintsPanel
          key={ticket.id}
          ticketId={ticket.id}
          linkedArticleIds={ticket.kbLinks.map((l) => l.article.id)}
          onLinkArticle={linkArticle}
        />

        <div className="mb-4">
          <div className="mb-1 flex items-center justify-between">
            <p className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
              <BookOpen size={12} /> Knowledge base articles
            </p>
            <div className="flex gap-1.5">
              <button onClick={() => setLinkingArticle((v) => !v)} className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-blue-700 hover:bg-blue-50">
                <Plus size={11} /> Link article
              </button>
              {["RESOLVED", "CLOSED"].includes(ticket.status) && (
                <button onClick={convertToArticle} disabled={busy} className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-emerald-700 hover:bg-emerald-50">
                  <FileText size={11} /> Convert resolution to draft article
                </button>
              )}
            </div>
          </div>
          {linkingArticle && (
            <div className="mb-2">
              <ArticlePicker onSelect={(id) => linkArticle(id)} />
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            {ticket.kbLinks.map((l) => (
              <span key={l.article.id} className="flex items-center gap-1 rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">
                {l.article.articleId}: {l.article.title}
                <button onClick={() => unlinkArticle(l.article.id)} className="text-slate-400 hover:text-red-600">
                  <X size={10} />
                </button>
              </span>
            ))}
            {ticket.kbLinks.length === 0 && <span className="text-[11px] text-slate-400">No articles linked yet.</span>}
          </div>
        </div>

        <TicketAttachments ticketId={ticketId} onChanged={load} />

        <div className="mb-4 rounded border border-slate-200 bg-slate-50" data-testid="ticket-conversation">
          <p className="flex items-center gap-1.5 border-b border-slate-200 px-3 py-2 text-xs font-medium text-slate-600">
            <MessageSquare size={13} /> Conversation with {ticket.requestingEmployee.displayName}
          </p>
          <div className="space-y-2 p-3">
            {ticket.comments.filter((c) => c.visibility === "CUSTOMER").length === 0 && <p className="text-[11px] text-slate-400">No messages yet.</p>}
            {ticket.comments
              .filter((c) => c.visibility === "CUSTOMER")
              .map((c) => {
                const fromTech = c.authorType === "TECHNICIAN";
                return (
                  <div key={c.id} className={`flex ${fromTech ? "justify-end" : "justify-start"}`} data-author={c.authorType}>
                    <div className={`max-w-[85%] rounded-lg px-3 py-2 text-xs ${fromTech ? "bg-blue-700 text-white" : c.authorType === "SYSTEM" ? "bg-slate-200 text-slate-700" : "border border-slate-200 bg-white text-slate-800"}`}>
                      <p className={`mb-0.5 text-[10px] ${fromTech ? "text-blue-100" : "text-slate-500"}`}>
                        <span className="font-semibold">{c.authorName}</span> · {fromTech ? "Technician" : c.authorType === "EMPLOYEE" ? "Requester" : "System"} · {new Date(c.createdAt).toLocaleString()}
                      </p>
                      <p className="whitespace-pre-line">{c.body}</p>
                    </div>
                  </div>
                );
              })}
            {waiting && (
              <div className="flex justify-start" data-testid="typing-indicator">
                <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-[11px] text-slate-500">
                  <span className="flex gap-0.5">
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400 [animation-delay:-0.3s]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400 [animation-delay:-0.15s]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400" />
                  </span>
                  {pendingReplies.some((r) => r.kind === "FOLLOW_UP") ? `Waiting for ${ticket.requestingEmployee.firstName} to get back to you…` : `${ticket.requestingEmployee.firstName} is typing…`}
                </div>
              </div>
            )}
          </div>
          {!ticket.archived && ticket.status !== "CLOSED" && (
            <div className="border-t border-slate-200 p-2">
              <div className="flex gap-2">
                <textarea
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      sendMessage();
                    }
                  }}
                  rows={2}
                  aria-label="Message to requester"
                  placeholder={`Message ${ticket.requestingEmployee.firstName}… (Enter to send, Shift+Enter for a new line)`}
                  className="flex-1 resize-none rounded border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-blue-600"
                />
                <button onClick={sendMessage} disabled={busy || !message.trim()} className="flex items-center gap-1 self-end rounded bg-blue-700 px-3 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50">
                  <Send size={12} /> Send
                </button>
              </div>
              <label className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                <input type="checkbox" checked={awaitReply} onChange={(e) => setAwaitReply(e.target.checked)} /> Set to Pending User while waiting for a reply
              </label>
            </div>
          )}
        </div>

        <div className="mb-4">
          <p className="mb-2 text-xs font-medium text-slate-500">Work notes &amp; activity</p>
          <div className="space-y-2">
            {ticket.comments
              .filter((c) => c.visibility !== "CUSTOMER")
              .map((c) => (
                <div key={c.id} className="rounded border border-slate-100 bg-white p-2 text-xs">
                  <p className="mb-0.5 font-medium text-slate-700">
                    {c.authorName} <span className="text-slate-400">· {new Date(c.createdAt).toLocaleString()}</span>
                    <span className="ml-1.5 rounded bg-slate-100 px-1 text-[10px] font-normal text-slate-500">internal</span>
                  </p>
                  <p className="whitespace-pre-line text-slate-600">{c.body}</p>
                </div>
              ))}
            {ticket.activity.map((a) => (
              <div key={a.id} className="flex gap-2 text-[11px] text-slate-400">
                <span>{new Date(a.timestamp).toLocaleString()}</span>
                <span className="font-medium text-slate-500">{a.actor}</span>
                <span>{a.action.replaceAll("_", " ")}</span>
                {a.details && <span>— {a.details}</span>}
              </div>
            ))}
          </div>
        </div>

        <div className="flex gap-2">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submitNote()}
            placeholder="Add an internal work note (not visible to the requester)…"
            className="flex-1 rounded border border-slate-300 px-3 py-2 text-xs outline-none focus:border-blue-600"
          />
          <button onClick={submitNote} disabled={busy} className="flex items-center gap-1 rounded bg-blue-700 px-3 py-2 text-xs font-medium text-white hover:bg-blue-800">
            <Send size={12} /> Add
          </button>
        </div>
      </div>
      {resolving && (
        <ResolveDialog
          target={resolving}
          automated={!!ticket.resolutionCheck}
          busy={busy}
          onCancel={() => setResolving(null)}
          onSubmit={(resolution) => changeStatus(resolving, resolution)}
        />
      )}
    </div>
  );
}

/**
 * Resolution notes for a manual Resolve/Close: cause (or "unknown"), action performed,
 * verification. Required for manually triaged tickets (the server enforces it); for a
 * validator-backed ticket the factual validator note is used if the technician skips it.
 */
function ResolveDialog({ target, automated, busy, onCancel, onSubmit }: { target: "RESOLVED" | "CLOSED"; automated: boolean; busy: boolean; onCancel: () => void; onSubmit: (r: Record<string, unknown>) => void }) {
  const [cause, setCause] = useState("");
  const [causeUnknown, setCauseUnknown] = useState(false);
  const [action, setAction] = useState("");
  const [verification, setVerification] = useState("");
  const valid = action.trim().length >= 10 && verification.trim().length >= 5 && (causeUnknown || cause.trim().length >= 3);
  const input = "w-full rounded border border-slate-300 px-2 py-1.5 text-xs outline-none focus:border-blue-600";
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit({ cause, causeUnknown, action, verification });
        }}
        className="w-[30rem] space-y-2 rounded-lg bg-white p-4 text-xs shadow-2xl"
        data-testid="resolve-dialog"
      >
        <h2 className="text-sm font-semibold text-slate-800">{target === "RESOLVED" ? "Resolve ticket" : "Close ticket"} — resolution notes</h2>
        <p className="text-slate-500">{automated ? "The automated check must pass. Record what you did; it's attributed to you." : "This ticket is manually triaged, so the notes are the record of the fix."}</p>
        <label className="block">
          Cause
          <input value={cause} onChange={(e) => setCause(e.target.value)} disabled={causeUnknown} placeholder="What caused the issue" className={input} />
        </label>
        <label className="flex items-center gap-1.5 text-slate-600">
          <input type="checkbox" checked={causeUnknown} onChange={(e) => setCauseUnknown(e.target.checked)} /> Root cause unknown (recorded as unknown)
        </label>
        <label className="block">
          Action performed
          <textarea value={action} onChange={(e) => setAction(e.target.value)} rows={2} placeholder="What you changed or did" className={input} data-testid="resolve-action" />
        </label>
        <label className="block">
          Verification
          <input value={verification} onChange={(e) => setVerification(e.target.value)} placeholder="How you confirmed it's fixed" className={input} data-testid="resolve-verification" />
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onCancel} className="rounded px-3 py-1.5 text-slate-600 hover:bg-slate-100">Cancel</button>
          <button disabled={busy || !valid} className="flex items-center gap-1.5 rounded bg-emerald-700 px-3 py-1.5 font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />} {target === "RESOLVED" ? "Resolve" : "Close"}
          </button>
        </div>
      </form>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[10px] font-medium text-slate-500">{label}</p>
      <p className="text-slate-800">{value}</p>
    </div>
  );
}
