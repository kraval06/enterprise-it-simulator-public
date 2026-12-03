import { notFound, redirect } from "next/navigation";
import { getCurrentOperator } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { backendGet, springMode } from "@/lib/backend";
import { getSessionResults } from "@/server/services/simulationService";
import SessionSummary from "@/components/session/SessionSummary";

/** End Session lands here: the finished session's results dashboard. */
export default async function SessionSummaryPage({ params }: { params: Promise<{ id: string }> }) {
  const operator = await getCurrentOperator();
  if (!operator) redirect("/login");
  if (operator.role === "EMPLOYEE") redirect("/portal");
  const { id } = await params;
  let stats;
  if (springMode()) {
    const r = await backendGet<{ stats: unknown }>(`/api/v1/sim/simulation/sessions/${encodeURIComponent(id)}`);
    if (r.status === 404) notFound();
    if (r.status !== 200 || !r.body) throw new Error(`Backend unavailable (${r.status})`);
    stats = r.body.stats as Awaited<ReturnType<typeof getSessionResults>>;
  } else {
    if (!(await prisma.simulationSession.findUnique({ where: { id }, select: { id: true } }))) notFound();
    stats = await getSessionResults(id);
  }
  return <SessionSummary stats={JSON.parse(JSON.stringify(stats))} operatorName={operator.displayName} />;
}
