"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, CircleDot, Loader2, Radio, User, Wrench, XCircle } from "lucide-react";

/**
 * Live Technician Activity: a timeline streamed from the server (Server-Sent Events over
 * persisted TicketEvent rows). The browser keeps no state of its own beyond what the
 * server sent: a reload replays the full history, a reconnect resumes from the last event
 * id (EventSource sends Last-Event-ID), and events are de-duplicated by id. The stage
 * tracker shows the stage the server derived from real events — never a percentage.
 */

export interface ActivityEvent {
  id: number;
  at: string;
  category: string;
  categoryLabel: string;
  description: string;
  actorType: string;
  actorName: string;
  onBehalfOf: string | null;
  resource: string | null;
  outcome: string;
  diagnostic: string | null;
  detail?: string | null;
  visibility?: string;
}

export interface LiveTicketState {
  id: string;
  status: string;
  statusLabel: string;
  stage: string;
  stageLabel: string;
  assignedTo: string | null;
  assignedToAutomation: boolean;
  automation: { state: string; label: string; reason?: string | null } | null;
  automationRun?: { status: string; workflow: string; step: number; totalSteps: number; canTakeOver: boolean; failureReason: string | null } | null;
}

const STAGES: [string, string][] = [
  ["WAITING", "Waiting for Technician"],
  ["INVESTIGATING", "Investigating"],
  ["DIAGNOSING", "Diagnosing"],
  ["APPLYING_FIX", "Applying Fix"],
  ["VERIFYING", "Verifying Resolution"],
  ["RESOLVED", "Resolved"],
  ["CLOSED", "Closed"],
];

const byTime = (a: ActivityEvent, b: ActivityEvent) => a.at.localeCompare(b.at) || a.id - b.id;

export default function TicketActivityTimeline({
  streamUrl,
  audience,
  onTicket,
  onTakeOver,
  compact = false,
}: {
  streamUrl: string;
  audience: "employee" | "staff";
  onTicket?: (t: LiveTicketState) => void;
  onTakeOver?: () => Promise<void>;
  compact?: boolean;
}) {
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [live, setLive] = useState<LiveTicketState | null>(null);
  const [conn, setConn] = useState<"connecting" | "live" | "reconnecting" | "ended">("connecting");
  const [busy, setBusy] = useState(false);
  const onTicketRef = useRef(onTicket);
  useEffect(() => {
    onTicketRef.current = onTicket;
  }, [onTicket]);

  useEffect(() => {
    const es = new EventSource(streamUrl);
    es.onopen = () => setConn("live");
    es.onerror = () => setConn((c) => (c === "ended" ? c : "reconnecting"));
    es.addEventListener("activity", (m) => {
      const e = JSON.parse((m as MessageEvent).data) as ActivityEvent;
      setEvents((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e].sort(byTime)));
    });
    es.addEventListener("ticket", (m) => {
      const t = JSON.parse((m as MessageEvent).data) as LiveTicketState;
      setLive(t);
      onTicketRef.current?.(t);
    });
    es.addEventListener("end", () => {
      setConn("ended");
      es.close();
    });
    return () => es.close();
  }, [streamUrl]);

  const stageIndex = live ? STAGES.findIndex(([id]) => id === live.stage) : -1;
  const automationActive = live?.automation?.state === "RUNNING";

  return (
    <section className="rounded border border-slate-200 bg-white" data-testid="live-activity">
      <header className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
        <h2 className={`font-semibold text-slate-800 ${compact ? "text-xs" : "text-sm"}`}>{audience === "employee" ? "Live Technician Activity" : "Technician activity"}</h2>
        <span className="flex items-center gap-1 text-[11px] text-slate-500" data-testid="live-connection" data-state={conn}>
          {conn === "live" ? <Radio size={11} className="text-emerald-600" /> : conn === "reconnecting" ? <Loader2 size={11} className="animate-spin" /> : <CircleDot size={11} />}
          {conn === "live" ? "Live" : conn === "reconnecting" ? "Reconnecting…" : conn === "ended" ? "Stopped" : "Connecting…"}
        </span>
      </header>

      {live && (
        <div className="space-y-2 border-b border-slate-100 px-3 py-2">
          <ol className="flex flex-wrap gap-1" aria-label="Troubleshooting stage" data-testid="live-stage" data-stage={live.stage}>
            {STAGES.map(([id, label], i) => (
              <li
                key={id}
                aria-current={i === stageIndex ? "step" : undefined}
                className={`rounded-full px-2 py-0.5 text-[11px] ${i === stageIndex ? "bg-blue-700 font-medium text-white" : i < stageIndex ? "bg-blue-50 text-blue-800" : "bg-slate-100 text-slate-500"}`}
              >
                {label}
              </li>
            ))}
          </ol>
          <p className="text-xs text-slate-600" data-testid="live-assignee">
            Status: <span className="font-medium">{live.statusLabel}</span> ·{" "}
            {live.assignedTo ? (
              <>
                Handled by <span className="font-medium">{live.assignedTo}</span>
                {live.assignedToAutomation ? " (automated)" : ""}
              </>
            ) : (
              "Waiting for a technician"
            )}
          </p>
          {live.automation && (
            <div
              data-testid="automation-banner"
              data-state={live.automation.state}
              className={`flex items-start gap-2 rounded px-2 py-1.5 text-xs ${live.automation.state === "FAILED" ? "bg-amber-50 text-amber-900" : live.automation.state === "RUNNING" ? "bg-blue-50 text-blue-900" : "bg-slate-50 text-slate-700"}`}
            >
              {automationActive ? <Loader2 size={13} className="mt-0.5 shrink-0 animate-spin" /> : <Bot size={13} className="mt-0.5 shrink-0" />}
              <span>
                {live.automation.label}
                {audience === "staff" && live.automationRun && ` — ${live.automationRun.workflow}, step ${live.automationRun.step} of ${live.automationRun.totalSteps}`}
                {audience === "staff" && live.automation.reason && <span className="block text-[11px] opacity-80">Reason: {live.automation.reason}</span>}
              </span>
              {audience === "staff" && live.automationRun?.canTakeOver && onTakeOver && (
                <button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    await onTakeOver().finally(() => setBusy(false));
                  }}
                  className="ml-auto shrink-0 rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-slate-900 disabled:opacity-50"
                  data-testid="take-over"
                >
                  Take over
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <ol className={`space-y-0 px-3 py-2 ${compact ? "max-h-72 overflow-auto" : ""}`} data-testid="live-events">
        {events.length === 0 && <li className="py-2 text-xs text-slate-500">{conn === "connecting" ? "Loading activity…" : "No activity yet."}</li>}
        {events.map((e) => (
          <li key={e.id} className="relative flex gap-2 py-1.5" data-testid="live-event" data-category={e.category} data-event-id={e.id}>
            <span className="mt-0.5 shrink-0">
              {e.outcome === "FAILED" ? <XCircle size={14} className="text-red-600" /> : e.outcome === "SUCCESS" ? <CheckCircle2 size={14} className="text-emerald-600" /> : e.actorType === "AUTOMATION" ? <Bot size={14} className="text-blue-700" /> : e.actorType === "TECHNICIAN" ? <Wrench size={14} className="text-slate-600" /> : <User size={14} className="text-slate-400" />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[11px] text-slate-500">
                <time dateTime={e.at}>{new Date(e.at).toLocaleTimeString()}</time> · <span className="font-medium text-slate-600">{e.categoryLabel}</span> ·{" "}
                {e.actorType === "AUTOMATION" ? `${e.actorName}${e.onBehalfOf ? ` (assigned to ${e.onBehalfOf})` : ""}` : e.actorType === "TECHNICIAN" ? `${e.actorName} (technician)` : e.actorType === "EMPLOYEE" ? (audience === "employee" ? "You" : e.actorName) : e.actorName}
                {audience === "staff" && e.visibility === "INTERNAL" && <span className="ml-1 rounded bg-slate-100 px-1 text-[10px] text-slate-500">internal</span>}
              </p>
              <p className={`text-sm ${e.outcome === "FAILED" ? "text-red-800" : "text-slate-800"}`}>{e.description}</p>
              {e.diagnostic && <p className="mt-0.5 rounded bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">{e.diagnostic}</p>}
              {audience === "staff" && e.detail && <p className="mt-0.5 break-words font-mono text-[10px] text-slate-400">{e.detail}</p>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
