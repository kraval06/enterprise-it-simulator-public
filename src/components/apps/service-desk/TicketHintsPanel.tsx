"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, Lightbulb, Loader2, ExternalLink, BookOpen, Link2, CheckCircle2 } from "lucide-react";
import { launchApp } from "@/components/desktop/appRegistry";
import { useKbFocusStore } from "@/store/kbFocusStore";
import type { AppId } from "@/store/windowStore";

/** Only the levels already revealed come back from the server (the rest stay there
 * until requested, and each reveal is recorded for session statistics). */
interface TicketHints {
  ticketNumber: string;
  scenario: string;
  automatedCheck: boolean;
  checkSatisfied: boolean;
  direction?: string;
  rootCause?: string;
  affected?: { label: string; value: string }[];
  tool?: { appId: AppId; name: string };
  diagnosis?: string[];
  fix?: string[];
  powershell?: string[];
  verify?: string[];
  kbArticle?: { id: string; articleId: string; title: string } | null;
  note?: string;
}

const LEVELS = [
  { level: 1, label: "Hint 1 — General direction" },
  { level: 2, label: "Hint 2 — Tool & diagnosis" },
  { level: 3, label: "Hint 3 — Full solution" },
] as const;

/**
 * Collapsed-by-default "Hints" panel on a ticket. Hints are built server-side from the
 * ticket's scenario and its affected resources' current state, and revealed one level
 * at a time — each level only unlocks after the previous one, and every reveal is
 * recorded (it counts toward the session's hint-usage statistics).
 */
export default function TicketHintsPanel({
  ticketId,
  linkedArticleIds,
  onLinkArticle,
}: {
  ticketId: string;
  linkedArticleIds: string[];
  onLinkArticle: (articleId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hints, setHints] = useState<TicketHints | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [revealed, setRevealed] = useState(0);
  const [revealing, setRevealing] = useState(false);
  const focusArticle = useKbFocusStore((s) => s.focusArticle);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && !hints && !loading) {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/tickets/${ticketId}/hints`);
      const data = await res.json();
      setLoading(false);
      if (res.ok) {
        setHints(data.hints);
        setRevealed(data.revealed);
      } else setError(data.error ?? "Could not load hints");
    }
  }

  async function revealNext() {
    setRevealing(true);
    setError(null);
    const res = await fetch(`/api/tickets/${ticketId}/hints`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ level: revealed + 1 }),
    });
    const data = await res.json();
    setRevealing(false);
    if (res.ok) {
      setHints(data.hints);
      setRevealed(data.revealed);
    } else setError(data.error ?? "Could not reveal hint");
  }

  function openArticle(id: string) {
    focusArticle(id);
    launchApp("knowledge-base");
  }

  return (
    <div className="mb-4 rounded border border-violet-200 bg-violet-50/40">
      <button onClick={toggle} aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-violet-800">
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Lightbulb size={13} /> Hints
        <span className="font-normal text-violet-500">— stuck? Reveal guidance one step at a time</span>
      </button>

      {open && (
        <div className="space-y-2 border-t border-violet-200 px-3 py-2 text-xs text-slate-700">
          {loading && (
            <p className="flex items-center gap-1.5 text-slate-400">
              <Loader2 size={12} className="animate-spin" /> Loading hints…
            </p>
          )}
          {error && <p className="text-red-600">{error}</p>}
          {hints && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                <span className="rounded bg-violet-100 px-1.5 py-0.5 font-medium text-violet-700">{hints.scenario}</span>
                {hints.checkSatisfied && (
                  <span className="flex items-center gap-1 text-emerald-700">
                    <CheckCircle2 size={11} /> The underlying issue is already fixed — you can resolve this ticket.
                  </span>
                )}
                {!hints.automatedCheck && <span>Manually created ticket (no automated resolution check)</span>}
                {revealed > 0 && <span className="text-slate-400">· {revealed} of 3 hint levels used</span>}
              </div>

              {LEVELS.map(({ level, label }) =>
                revealed >= level ? (
                  <div key={level} className="rounded border border-violet-100 bg-white p-2">
                    <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-violet-600">{label}</p>
                    {level === 1 && <p>{hints.direction}</p>}
                    {level === 2 && (
                      <div className="space-y-2">
                        <Section title="Likely root cause">
                          <p>{hints.rootCause}</p>
                        </Section>
                        <Section title="Affected">
                          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                            {(hints.affected ?? []).map((a) => (
                              <div key={a.label} className="contents">
                                <dt className="text-slate-500">{a.label}</dt>
                                <dd className="font-mono text-[11px] text-slate-800">{a.value}</dd>
                              </div>
                            ))}
                          </dl>
                        </Section>
                        <Section title="Tool to open">
                          {hints.tool && (
                            <button
                              onClick={() => launchApp(hints.tool!.appId)}
                              className="flex items-center gap-1 rounded bg-violet-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-violet-700"
                            >
                              <ExternalLink size={11} /> Open {hints.tool.name}
                            </button>
                          )}
                        </Section>
                        <Section title="How to diagnose">
                          <Steps items={hints.diagnosis ?? []} />
                        </Section>
                      </div>
                    )}
                    {level === 3 && (
                      <div className="space-y-2">
                        <Section title="Fix">
                          <Steps items={hints.fix ?? []} />
                        </Section>
                        {(hints.powershell?.length ?? 0) > 0 && (
                          <Section title="PowerShell (Windows PowerShell app)">
                            <pre className="overflow-x-auto rounded bg-slate-900 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-slate-100">
                              {hints.powershell!.join("\n")}
                            </pre>
                          </Section>
                        )}
                        <Section title="Verify the fix">
                          <Steps items={hints.verify ?? []} />
                        </Section>
                        {hints.note && <p className="rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-800">{hints.note}</p>}
                        {hints.kbArticle && (
                          <Section title="Knowledge base">
                            <div className="flex flex-wrap items-center gap-2">
                              <button onClick={() => openArticle(hints.kbArticle!.id)} className="flex items-center gap-1 text-blue-700 hover:underline">
                                <BookOpen size={11} /> {hints.kbArticle.articleId}: {hints.kbArticle.title}
                              </button>
                              {!linkedArticleIds.includes(hints.kbArticle.id) && (
                                <button
                                  onClick={() => onLinkArticle(hints.kbArticle!.id)}
                                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100"
                                >
                                  <Link2 size={10} /> Link to ticket
                                </button>
                              )}
                            </div>
                          </Section>
                        )}
                      </div>
                    )}
                  </div>
                ) : null
              )}

              {revealed < 3 && (
                <button
                  onClick={revealNext}
                  disabled={revealing}
                  className="flex items-center gap-1 rounded border border-violet-300 bg-white px-2.5 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-50 disabled:opacity-60"
                >
                  {revealing && <Loader2 size={11} className="animate-spin" />}
                  Reveal {LEVELS[revealed].label}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">{title}</p>
      {children}
    </div>
  );
}

function Steps({ items }: { items: string[] }) {
  return (
    <ol className="list-decimal space-y-0.5 pl-4">
      {items.map((s, i) => (
        <li key={i}>{s}</li>
      ))}
    </ol>
  );
}
