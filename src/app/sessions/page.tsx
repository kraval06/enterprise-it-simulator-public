import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getCurrentOperator } from "@/lib/auth";
import { listSessions } from "@/server/services/simulationService";
import { backendGet, springMode } from "@/lib/backend";
import { DIFFICULTY_LABELS, type Difficulty } from "@/lib/workload";

type SessionRow = { id: string; code: string; status: string; difficulty: string; startedAt: Date; endedAt: Date | null; startedByName: string; ticketCount: number; score: number | null; grade: string | null; resolved: number | null; received: number };

/** Spring mode: the same list from the backend (GET /api/simulation/sessions), dates revived. */
async function springSessions(): Promise<SessionRow[]> {
  const r = await backendGet<{ sessions: (Omit<SessionRow, "startedAt" | "endedAt"> & { startedAt: string; endedAt: string | null })[] }>("/api/v1/sim/simulation/sessions");
  if (r.status !== 200 || !r.body) throw new Error(`Backend unavailable (${r.status})`);
  return r.body.sessions.map((s) => ({ ...s, startedAt: new Date(s.startedAt), endedAt: s.endedAt ? new Date(s.endedAt) : null }));
}

/** Every simulation session, newest first — completed results stay reviewable here. */
export default async function SessionsPage() {
  const operator = await getCurrentOperator();
  if (!operator) redirect("/login");
  if (operator.role === "EMPLOYEE") redirect("/portal");
  const sessions = springMode() ? await springSessions() : (await listSessions()).map(({ summaryJson, ...s }) => {
    const summary = summaryJson ? JSON.parse(summaryJson) : null;
    return { ...s, score: summary?.performance?.score ?? null, grade: summary?.performance?.grade ?? null, resolved: summary?.productivity?.resolved ?? null, received: summary?.productivity?.received ?? s.ticketCount };
  });
  return (
    <main className="min-h-dvh w-full bg-slate-100 px-4 py-8 text-slate-800">
      <div className="mx-auto max-w-5xl">
        <Link href="/desktop" className="mb-4 inline-flex items-center gap-1.5 text-sm text-blue-700 hover:underline">
          <ArrowLeft size={14} /> Back to the desktop
        </Link>
        <h1 className="mb-1 text-2xl font-semibold text-slate-900">Session history</h1>
        <p className="mb-6 text-sm text-slate-500">Every help desk session and its results. Finished sessions are frozen at the moment they ended.</p>
        {sessions.length === 0 ? (
          <p className="rounded-xl bg-white p-6 text-sm text-slate-500 shadow-sm">No sessions yet — start one from the workload picker after signing in.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl bg-white shadow-sm">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="text-left text-xs text-slate-500">
                <tr className="border-b border-slate-100">
                  <th className="px-4 py-2 font-medium">Session</th>
                  <th className="px-4 py-2 font-medium">Workload</th>
                  <th className="px-4 py-2 font-medium">Status</th>
                  <th className="px-4 py-2 font-medium">Started</th>
                  <th className="px-4 py-2 text-right font-medium">Resolved</th>
                  <th className="px-4 py-2 text-right font-medium">Score</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.id} className="border-b border-slate-50">
                    <td className="px-4 py-2 font-mono">{s.code}</td>
                    <td className="px-4 py-2">{DIFFICULTY_LABELS[s.difficulty as Difficulty] ?? s.difficulty}</td>
                    <td className="px-4 py-2">{s.status === "ENDED" ? "Ended" : s.status === "PAUSED" ? "Paused" : "Running"}</td>
                    <td className="px-4 py-2 text-slate-600">
                      {s.startedAt.toLocaleString()} · {s.startedByName}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">{s.resolved === null ? "—" : `${s.resolved} / ${s.received}`}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{s.score === null ? "—" : `${s.score} (${s.grade})`}</td>
                    <td className="px-4 py-2 text-right">
                      <Link href={`/session/${s.id}`} className="text-blue-700 hover:underline">
                        Summary
                      </Link>
                      <span className="mx-1.5 text-slate-300">·</span>
                      <Link href={`/session/${s.id}/details`} className="text-blue-700 hover:underline">
                        Details
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </main>
  );
}
