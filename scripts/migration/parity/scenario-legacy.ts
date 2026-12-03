/**
 * Legacy half of the scenario parity: generates each planned scenario (seeded, restricted to that id) as system.monitor
 * against DATABASE_URL (always a throwaway copy) and dumps every model before and after.
 *   DATABASE_URL=file:/tmp/copy.db npx tsx scripts/migration/parity/scenario-legacy.ts plan.json out.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrganization } from "../../../src/server/services/organizationService";
import { generateScenarioTicket } from "../../../src/server/scenarios/engine";
import { createRng } from "../../../src/lib/rng";
import { prisma } from "../../../src/lib/prisma";
import { startSession, endSession, pauseSession, resumeSession } from "../../../src/server/services/simulationService";
import { addComment } from "../../../src/server/services/ticketService";
import { generateEmployeeReply } from "../../../src/server/services/employeeChat/generator";
import { buildSituation } from "../../../src/server/services/employeeChat/situation";
import { maybeStartMajorIncident, startMajorIncident, syncMajorIncidents } from "../../../src/server/services/majorIncidentService";
import { resetInfrastructure } from "../../../src/server/services/infrastructureService";

const modelMap = JSON.parse(readFileSync(join(__dirname, "../../../backend/src/main/resources/legacy/model-map.json"), "utf8")) as { models: { model: string }[] };

async function dump() {
  const out: Record<string, unknown[]> = {};
  for (const { model } of modelMap.models) {
    const delegate = model[0].toLowerCase() + model.slice(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    out[model] = await (prisma as any)[delegate].findMany();
  }
  return out;
}

async function main() {
  const [planFile, outFile] = process.argv.slice(2);
  await loadOrganization();
  // Steps: {scenarioId, seed} generates one scenario; {op: start|end|pause|resume, actor, difficulty?, seed?, initialTickets?} drives a session.
  const plan = JSON.parse(readFileSync(planFile, "utf8")) as { scenarioId?: string; seed?: number; op?: string; actor?: string; difficulty?: "EASY" | "MEDIUM" | "HARD"; initialTickets?: number; bodies?: string[] }[];
  const actor = await prisma.operator.findFirstOrThrow({ where: { username: "system.monitor" } });
  const before = await dump();
  const results = [];
  for (const step of plan) {
    if (step.op) {
      const who = await prisma.operator.findFirstOrThrow({ where: { username: step.actor ?? "system.monitor" } });
      try {
        if (step.op === "replies") {
          // Each open ticket gets every message in turn; the requester's reply is stored so later replies avoid repeats.
          const tickets = await prisma.ticket.findMany({ where: { archived: false, status: { not: "CLOSED" } }, orderBy: { number: "asc" } });
          const out = [];
          for (const t of tickets) {
            for (const body of step.bodies ?? []) {
              await addComment(t.id, { authorType: "TECHNICIAN", authorName: who.displayName, body, visibility: "CUSTOMER" }, who);
              const { reply } = await generateEmployeeReply(t.id, "ANSWER");
              const follow = await generateEmployeeReply(t.id, "FOLLOW_UP");
              await prisma.ticketComment.create({ data: { ticketId: t.id, authorType: "EMPLOYEE", authorName: "Requester", body: reply.text, visibility: "CUSTOMER" } });
              out.push({ ticket: t.number, body, text: reply.text, intents: reply.intents, actions: reply.actions, followUp: reply.followUp ?? null, follow: follow.reply.text });
            }
          }
          results.push({ op: step.op, result: out });
          continue;
        }
        if (step.op === "situations") {
          // What every open ticket's requester can observe (fresh ticket ids make phrasing picks differ, so facts only).
          const tickets = await prisma.ticket.findMany({ where: { archived: false, status: { not: "CLOSED" } }, orderBy: { number: "asc" } });
          const out = [];
          for (const t of tickets) {
            const x = await buildSituation(t.id);
            out.push({ ticket: t.number, device: x.device?.hostname ?? null, app: x.app, fixed: x.fixed, observable: x.observable, signInError: x.signInError, cloudSignInError: x.cloudSignInError, observations: x.observations });
          }
          results.push({ op: step.op, result: out });
          continue;
        }
        // Major incidents: {op: incident, templateId?, seed, difficulty, ticketCount?, blocker?, independentChance?, inSession?},
        // {op: incidentLate, offsetMs} (syncMajorIncidents that much later), {op: maybeIncident, seed} (the post-arrival roll),
        // {op: closeIncidents} (harness reset between templates: open incidents CLOSED, infrastructure back to healthy).
        if (step.op === "incident" || step.op === "maybeIncident") {
          const s = step as typeof step & { templateId?: string; ticketCount?: number; blocker?: boolean; independentChance?: number; inSession?: boolean };
          const session = s.inSession ? await prisma.simulationSession.findFirst({ where: { status: "ACTIVE" }, orderBy: { startedAt: "desc" } }) : null;
          const inc =
            step.op === "incident"
              ? await startMajorIncident({ sessionId: session?.id ?? null, actor: who, templateId: s.templateId, seed: s.seed, difficulty: s.difficulty, ticketCount: s.ticketCount, blocker: s.blocker, independentChance: s.independentChance })
              : await maybeStartMajorIncident(who, (() => { const r = createRng(s.seed!); return () => r.next(); })());
          const tickets = inc ? await prisma.ticket.findMany({ where: { majorIncidentId: inc.id }, orderBy: { number: "asc" }, select: { number: true } }) : [];
          results.push({ op: step.op, result: inc ? { number: inc.number, scenarioId: inc.scenarioId, tickets: tickets.map((t) => t.number) } : null });
          continue;
        }
        if (step.op === "incidentLate") {
          await syncMajorIncidents(new Date(Date.now() + (step as { offsetMs?: number }).offsetMs!));
          const incs = await prisma.majorIncident.findMany({ orderBy: { number: "asc" }, include: { tickets: { select: { number: true }, orderBy: { number: "asc" } } } });
          results.push({ op: step.op, result: incs.map((i) => ({ number: i.number, status: i.status, tickets: i.tickets.map((t) => t.number) })) });
          continue;
        }
        if (step.op === "closeIncidents") {
          await prisma.majorIncident.updateMany({ where: { status: { notIn: ["CLOSED"] } }, data: { status: "CLOSED" } });
          results.push({ op: step.op, result: await resetInfrastructure(prisma) });
          continue;
        }
        if (step.op === "start") {
          const r = await startSession(who, { difficulty: step.difficulty!, seed: step.seed, initialTickets: step.initialTickets });
          results.push({ op: step.op, result: r });
        } else if (step.op === "end") results.push({ op: step.op, result: await endSession(who) });
        else if (step.op === "pause") results.push({ op: step.op, result: await pauseSession(who) });
        else if (step.op === "resume") results.push({ op: step.op, result: await resumeSession(who) });
      } catch (err) {
        results.push({ op: step.op, error: err instanceof Error ? err.message : String(err) });
      }
      continue;
    }
    const t = await generateScenarioTicket({ actor, sessionId: null, rng: createRng(step.seed!), scenarioIds: [step.scenarioId!] });
    results.push({ scenarioId: step.scenarioId, ticket: t?.number ?? null });
  }
  const after = await dump();
  writeFileSync(outFile, JSON.stringify({ before, results, after }, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));
  await prisma.$disconnect();
}
main();
