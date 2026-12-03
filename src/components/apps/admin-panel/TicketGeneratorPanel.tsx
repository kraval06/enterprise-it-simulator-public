"use client";

import { useEffect, useState } from "react";
import { Loader2, Radio, Zap } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { DIFFICULTIES, DIFFICULTY_LABELS, type Difficulty, type WorkloadSettings } from "@/lib/workload";

interface GeneratorState {
  enabled: boolean;
  lastGeneratedAt: string | null;
  totalGenerated: number;
  workload: Record<Difficulty, WorkloadSettings>;
}

type Pair = [number, number];

export default function TicketGeneratorPanel() {
  const [state, setState] = useState<GeneratorState | null>(null);
  const [session, setSession] = useState<{ code: string; difficulty: Difficulty; status: string; nextArrivalAt: string | null } | null>(null);
  const [editing, setEditing] = useState<Difficulty>("MEDIUM");
  const [draft, setDraft] = useState<WorkloadSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const push = useToastStore((s) => s.push);

  async function load(resetDraft = false) {
    const res = await fetch("/api/admin/ticket-generator").catch(() => null);
    if (!res) return; // polled — retried on the next tick
    const data = await res.json();
    if (res.ok) {
      setState(data.state);
      setSession(data.session);
      if (resetDraft) setDraft(null);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch/init on mount
    load();
    const interval = setInterval(() => load(), 15_000);
    return () => clearInterval(interval);
  }, []);

  async function patch(body: Record<string, unknown>, success: string) {
    setBusy(true);
    const res = await fetch("/api/admin/ticket-generator", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "Failed to update the ticket generator");
      return false;
    }
    push("success", success);
    await load(true);
    return true;
  }

  const current = draft ?? state?.workload[editing] ?? null;
  const setPair = (key: "normalIntervalSec" | "emptyQueueIntervalSec" | "targetBacklog" | "replyDelaySec", i: 0 | 1, v: number) => {
    if (!current) return;
    const pair = [...current[key]] as Pair;
    pair[i] = v;
    setDraft({ ...current, [key]: pair });
  };

  async function generateNow() {
    setGenerating(true);
    const res = await fetch("/api/admin/ticket-generator/generate-now", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    setGenerating(false);
    if (!res.ok) {
      push("error", data.error ?? "Failed to generate a ticket");
      return;
    }
    if (data.ok) {
      push("success", `Generated ${data.ticket.number}: ${data.ticket.shortDescription}`);
    } else {
      push("info", data.message ?? "No eligible scenario right now");
    }
    load();
  }

  if (!state || !current) {
    return (
      <div className="flex h-full items-center justify-center text-slate-400">
        <Loader2 size={18} className="animate-spin" />
      </div>
    );
  }

  return (
    <div className="p-4">
      <div className="max-w-xl rounded border border-slate-200 bg-white p-4">
        <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-800">
          <Radio size={16} className={state.enabled ? "text-emerald-600" : "text-slate-400"} />
          Incoming Ticket Simulation
        </p>
        <p className="mb-3 text-xs text-slate-600">
          While enabled and a session is active, the help desk receives realistic tickets on its own. Arrivals
          adapt to the actionable backlog (Open, Assigned, Reopened, In Progress): faster when the queue is empty,
          slower above the target, none at the cap. Each ticket&rsquo;s fault is real, and its resolution check
          points at that state. The schedule is stored server-side, so it survives restarts.
        </p>
        <p className="mb-3 text-[11px] text-slate-500">
          {session
            ? `Session ${session.code} · ${DIFFICULTY_LABELS[session.difficulty]} · ${session.status === "PAUSED" ? "paused" : session.nextArrivalAt ? `next arrival ${new Date(session.nextArrivalAt).toLocaleTimeString()}` : "scheduling…"}`
            : "No session running — tickets only arrive during an active session."}
        </p>

        <div className="mb-4 flex items-center justify-between rounded border border-slate-200 bg-slate-50 px-3 py-2">
          <div>
            <p className="text-xs font-medium text-slate-700">{state.enabled ? "Enabled" : "Disabled"}</p>
            <p className="text-[11px] text-slate-500">
              {state.totalGenerated} generated total
              {state.lastGeneratedAt ? ` · last at ${new Date(state.lastGeneratedAt).toLocaleTimeString()}` : ""}
            </p>
          </div>
          <button
            onClick={() => patch({ enabled: !state.enabled }, !state.enabled ? "Incoming tickets enabled" : "Incoming tickets disabled")}
            disabled={busy}
            className={`rounded px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60 ${
              state.enabled ? "bg-slate-600 hover:bg-slate-700" : "bg-emerald-600 hover:bg-emerald-700"
            }`}
          >
            {state.enabled ? "Disable" : "Enable"}
          </button>
        </div>

        <div className="mb-4 rounded border border-slate-200 p-3">
          <div className="mb-3 flex items-center justify-between">
            <p className="text-xs font-semibold text-slate-700">Workload settings</p>
            <div className="flex gap-1">
              {DIFFICULTIES.map((d) => (
                <button
                  key={d}
                  onClick={() => {
                    setEditing(d);
                    setDraft(null);
                  }}
                  className={`rounded px-2 py-0.5 text-[11px] ${editing === d ? "bg-blue-700 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
                >
                  {DIFFICULTY_LABELS[d]}
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-[auto_1fr_1fr] items-center gap-x-2 gap-y-1.5 text-[11px] text-slate-600">
            <span>Initial tickets</span>
            <NumberInput value={current.initialTickets} onChange={(v) => setDraft({ ...current, initialTickets: v })} label="Initial tickets" />
            <span />
            <span>Normal interval (sec)</span>
            <NumberInput value={current.normalIntervalSec[0]} onChange={(v) => setPair("normalIntervalSec", 0, v)} label="Normal interval min" />
            <NumberInput value={current.normalIntervalSec[1]} onChange={(v) => setPair("normalIntervalSec", 1, v)} label="Normal interval max" />
            <span>Empty-queue interval (sec)</span>
            <NumberInput value={current.emptyQueueIntervalSec[0]} onChange={(v) => setPair("emptyQueueIntervalSec", 0, v)} label="Empty interval min" />
            <NumberInput value={current.emptyQueueIntervalSec[1]} onChange={(v) => setPair("emptyQueueIntervalSec", 1, v)} label="Empty interval max" />
            <span>Employee reply delay (sec)</span>
            <NumberInput value={current.replyDelaySec[0]} onChange={(v) => setPair("replyDelaySec", 0, v)} label="Employee reply min (s)" />
            <NumberInput value={current.replyDelaySec[1]} onChange={(v) => setPair("replyDelaySec", 1, v)} label="Employee reply max (s)" />
            <span>Target backlog</span>
            <NumberInput value={current.targetBacklog[0]} onChange={(v) => setPair("targetBacklog", 0, v)} label="Target backlog min" />
            <NumberInput value={current.targetBacklog[1]} onChange={(v) => setPair("targetBacklog", 1, v)} label="Target backlog max" />
            <span>Backlog cap</span>
            <NumberInput value={current.maxActionable} onChange={(v) => setDraft({ ...current, maxActionable: v })} label="Backlog cap" />
            <span />
          </div>
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => patch({ difficulty: editing, settings: current }, `${DIFFICULTY_LABELS[editing]} workload saved`)}
              disabled={busy || !draft}
              className="rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
            >
              Save {DIFFICULTY_LABELS[editing]}
            </button>
            <button
              onClick={() => confirm("Reset all difficulties to the default workload table?") && patch({ resetWorkload: true }, "Workload settings reset to defaults")}
              disabled={busy}
              className="rounded border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Reset to defaults
            </button>
          </div>
        </div>

        <div className="border-t border-slate-200 pt-3">
          <button
            onClick={generateNow}
            disabled={generating}
            className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-60"
          >
            {generating ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
            Generate a ticket now
          </button>
          <p className="mt-1.5 text-[11px] text-slate-500">
            Forces one ticket into the current session immediately instead of waiting for the schedule. It can
            report that nothing is eligible right now (every candidate resource is already involved in an open
            ticket) — that is honest behavior, not a bug.
          </p>
        </div>
      </div>
    </div>
  );
}

function NumberInput({ value, onChange, label }: { value: number; onChange: (v: number) => void; label: string }) {
  return (
    <input
      type="number"
      min={0}
      value={value}
      aria-label={label}
      onChange={(e) => onChange(Number(e.target.value))}
      className="w-full rounded border border-slate-300 px-2 py-1"
    />
  );
}
