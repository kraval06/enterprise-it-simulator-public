import { notFound, redirect } from "next/navigation";
import { getCurrentOperator } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { backendGet, springMode } from "@/lib/backend";
import { getSessionDetails } from "@/server/services/sessionDetailsService";
import SessionDetailsView from "@/components/session/SessionDetailsView";

/** "Review detailed results": every ticket's outcome and history, admin actions, SLA. */
export default async function SessionDetailsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ticket?: string }> }) {
  const operator = await getCurrentOperator();
  if (!operator) redirect("/login");
  if (operator.role === "EMPLOYEE") redirect("/portal");
  const { id } = await params;
  let details;
  if (springMode()) {
    const r = await backendGet<Awaited<ReturnType<typeof getSessionDetails>>>(`/api/v1/sim/simulation/sessions/${encodeURIComponent(id)}/details`);
    if (r.status === 404) notFound();
    if (r.status !== 200 || !r.body) throw new Error(`Backend unavailable (${r.status})`);
    details = r.body;
  } else {
    if (!(await prisma.simulationSession.findUnique({ where: { id }, select: { id: true } }))) notFound();
    details = await getSessionDetails(id);
  }
  const { ticket } = await searchParams;
  return <SessionDetailsView details={JSON.parse(JSON.stringify(details))} initialTicketId={ticket ?? null} />;
}
