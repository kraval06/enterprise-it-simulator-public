package io.mrta.simulator.sessions;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketGeneratorState;
import io.mrta.simulator.scenarios.Rng;
import io.mrta.simulator.scenarios.ScenarioDef;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.scenarios.ScenarioRegistry;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.SystemOperators;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Port of ticketGeneratorService.ts and the arrival half of ticketGeneratorScheduler.ts. Each step runs in its own
 * short transaction, as the legacy statements committed one by one: scenario candidates open their own transactions
 * and must never wait on uncommitted work here.
 */
@Service
public class TicketGeneratorService {

    static final int CAP_RECHECK_SECONDS = 15;

    private final Db db;
    private final ScenarioEngine engine;
    private final ScenarioRegistry registry;
    private final SystemOperators system;
    private final SimAuditService audit;
    private final SimulationLock lock;
    private final TransactionTemplate tx;

    public TicketGeneratorService(Db db, ScenarioEngine engine, ScenarioRegistry registry, SystemOperators system, SimAuditService audit, SimulationLock lock,
            PlatformTransactionManager txm) {
        this.db = db;
        this.engine = engine;
        this.registry = registry;
        this.system = system;
        this.audit = audit;
        this.lock = lock;
        this.tx = new TransactionTemplate(txm);
    }

    // ── state and settings ──

    /** The singleton generator row (created on first use). Call inside a transaction. */
    public TicketGeneratorState state() {
        return db.first("from TicketGeneratorState s where s.environmentId = :env order by s.id", TicketGeneratorState.class)
                .orElseGet(() -> db.persist(new TicketGeneratorState(Db.env(), Ids.newId())));
    }

    public Map<String, Workload.Settings> workloadConfig() {
        TicketGeneratorState s = db.first("from TicketGeneratorState s where s.environmentId = :env order by s.id", TicketGeneratorState.class).orElse(null);
        return Workload.resolve(s == null ? null : s.getWorkloadConfigJson());
    }

    public void setEnabled(boolean enabled, SimActor actor) {
        tx.executeWithoutResult(x -> {
            TicketGeneratorState s = state().setEnabled(enabled);
            audit.log(actor, "TICKET_GENERATOR_TOGGLE", "TicketGeneratorState", s.getId(),
                    enabled ? "Automatic incoming tickets enabled" : "Automatic incoming tickets disabled");
        });
    }

    /** Saves one difficulty's settings; returns an error message instead of saving when they're unusable. */
    public String setWorkloadSettings(String difficulty, Workload.Settings settings, SimActor actor) {
        if (!Workload.DIFFICULTIES.contains(difficulty)) return "Unknown difficulty.";
        String problem = Workload.validate(settings);
        if (problem != null) return problem;
        tx.executeWithoutResult(x -> {
            TicketGeneratorState s = state();
            Map<String, Workload.Settings> config = Workload.resolve(s.getWorkloadConfigJson());
            config.put(difficulty, settings);
            s.setWorkloadConfigJson(Workload.toJson(config).toString());
            audit.log(actor, "WORKLOAD_SETTINGS_CHANGE", "TicketGeneratorState", s.getId(), difficulty + " workload settings updated");
        });
        return null;
    }

    public void resetWorkloadSettings(SimActor actor) {
        tx.executeWithoutResult(x -> {
            TicketGeneratorState s = state().setWorkloadConfigJson(null);
            audit.log(actor, "WORKLOAD_SETTINGS_CHANGE", "TicketGeneratorState", s.getId(), "Workload settings reset to defaults");
        });
    }

    // ── generation ──

    private SimulationSession currentSession() {
        return db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.startedAt desc, s.id",
                SimulationSession.class).orElse(null);
    }

    /** One ticket for the current session (deterministic per session ordinal); null when nothing is applicable. */
    public Ticket generateRandomTicket(SimActor actor, List<String> excludeScenarioIds) {
        return tx.execute(x -> {
            SimulationSession session = currentSession();
            Map<String, Workload.Settings> config = workloadConfig();
            String difficulty = session != null ? session.getDifficulty() : "MEDIUM";
            Rng rng = session != null ? new Rng(Rng.seedFor(session.getSeed(), session.getGeneratedCount())) : null;
            List<String> ids = null;
            if (excludeScenarioIds != null && !excludeScenarioIds.isEmpty()) {
                ids = registry.generated().stream().map(ScenarioDef::id).filter(id -> !excludeScenarioIds.contains(id)).toList();
                if (ids.isEmpty()) ids = null;
            }
            Ticket ticket = engine.generateScenarioTicket(new ScenarioEngine.GenerateOptions(actor, session != null ? session.getId() : null, rng,
                    config.get(difficulty).tierWeights(), ids, true));
            if (ticket != null && session != null) {
                db.update("update SimulationSession s set s.generatedCount = s.generatedCount + 1, s.ticketCount = s.ticketCount + 1 where s.environmentId = :env and s.id = :id",
                        "id", session.getId());
            }
            return ticket;
        });
    }

    /** A session's initial workload: no repeated scenario while other eligible types remain. */
    public List<Ticket> generateTicketBatch(int count, SimActor actor) {
        List<Ticket> tickets = new ArrayList<>();
        List<String> used = new ArrayList<>();
        int misses = 0;
        while (tickets.size() < count && misses < 3) {
            Ticket ticket = generateRandomTicket(actor, used);
            if (ticket == null && !used.isEmpty()) ticket = generateRandomTicket(actor, null);
            if (ticket == null) {
                misses++;
                continue;
            }
            tickets.add(ticket);
            if (ticket.getScenarioId() != null) used.add(ticket.getScenarioId());
        }
        return tickets;
    }

    private void bumpStats() {
        tx.executeWithoutResult(x -> {
            TicketGeneratorState s = state();
            s.setLastGeneratedAt(Instant.now()).setTotalGenerated(s.getTotalGenerated() + 1);
        });
    }

    /** Admin "Generate ticket now": one ticket immediately, outside the schedule. */
    public Ticket generateNow(SimActor actor) {
        SimActor sys = tx.execute(x -> system.system());
        Ticket ticket = generateRandomTicket(sys, null);
        tx.executeWithoutResult(x -> audit.log(actor, "TICKET_GENERATOR_MANUAL_TRIGGER", "Ticket", ticket != null ? ticket.getId() : null,
                ticket != null ? "Manually triggered ticket " + ticket.getNumber() : "Manually triggered, but no eligible scenario was available"));
        if (ticket != null) bumpStats();
        return ticket;
    }

    // ── arrivals ──

    public long countActionable(String sessionId) {
        return db.count("select count(t) from Ticket t where t.environmentId = :env and t.archived = false and t.status in :st"
                + (sessionId != null ? " and t.sessionId = :s" : ""), sessionId != null ? new Object[] {"st", Workload.ACTIONABLE_STATUSES, "s", sessionId}
                        : new Object[] {"st", Workload.ACTIONABLE_STATUSES});
    }

    /** When the next ticket should arrive: a deterministic draw per (session, ordinal). */
    public static Instant nextArrivalFrom(SimulationSession session, Workload.Settings settings, long actionable, Instant now) {
        Rng rng = new Rng(Rng.seedFor(session.getSeed() ^ 0x5bd1e995, session.getGeneratedCount()));
        Double delay = Workload.arrivalDelaySeconds(settings, actionable, rng::next);
        double seconds = delay != null ? delay : CAP_RECHECK_SECONDS;
        return Instant.ofEpochMilli(now.toEpochMilli() + (long) (seconds * 1000));
    }

    private record Claim(String outcome, String sessionId, Workload.Settings settings) {
    }

    /** One arrival-schedule step for the active session. */
    public String processArrivals(Instant now) {
        Claim claim = tx.execute(x -> {
            TicketGeneratorState state = state();
            if (!state.isEnabled()) return new Claim("disabled", null, null);
            if (lock.inProgress(Db.env())) return new Claim("waiting", null, null);
            SimulationSession session = db.first("from SimulationSession s where s.environmentId = :env and s.status = 'ACTIVE' order by s.startedAt desc, s.id",
                    SimulationSession.class).orElse(null);
            if (session == null) return new Claim("no-session", null, null);
            Workload.Settings settings = Workload.resolve(state.getWorkloadConfigJson()).get(session.getDifficulty());
            long actionable = countActionable(session.getId());
            if (session.getNextArrivalAt() == null) {
                session.setNextArrivalAt(nextArrivalFrom(session, settings, actionable, now));
                return new Claim("scheduled", null, null);
            }
            if (session.getNextArrivalAt().isAfter(now)) {
                if (actionable == 0 && session.getNextArrivalAt().toEpochMilli() - now.toEpochMilli() > settings.emptyQueueIntervalSec()[1] * 1000) {
                    db.update("update SimulationSession s set s.nextArrivalAt = :next where s.environmentId = :env and s.id = :id and s.nextArrivalAt = :seen", "next",
                            nextArrivalFrom(session, settings, 0, now), "id", session.getId(), "seen", session.getNextArrivalAt());
                    return new Claim("scheduled", null, null);
                }
                return new Claim("waiting", null, null);
            }
            if (actionable >= settings.maxActionable()) {
                db.update("update SimulationSession s set s.nextArrivalAt = :next where s.environmentId = :env and s.id = :id and s.nextArrivalAt = :seen", "next",
                        now.plusSeconds(CAP_RECHECK_SECONDS), "id", session.getId(), "seen", session.getNextArrivalAt());
                return new Claim("at-cap", null, null);
            }
            int claimed = db.update("update SimulationSession s set s.nextArrivalAt = null where s.environmentId = :env and s.id = :id and s.status = 'ACTIVE'"
                    + " and s.nextArrivalAt = :seen", "id", session.getId(), "seen", session.getNextArrivalAt());
            return claimed == 0 ? new Claim("waiting", null, null) : new Claim("claimed", session.getId(), settings);
        });
        if (!"claimed".equals(claim.outcome())) return claim.outcome();

        SimActor sys = tx.execute(x -> system.system());
        Ticket ticket = generateRandomTicket(sys, null);
        if (ticket != null) bumpStats();
        tx.executeWithoutResult(x -> {
            SimulationSession fresh = db.require(SimulationSession.class, claim.sessionId(), "Session");
            long after = countActionable(fresh.getId());
            if ("ACTIVE".equals(fresh.getStatus())) fresh.setNextArrivalAt(nextArrivalFrom(fresh, claim.settings(), after, now));
        });
        return ticket != null ? "generated" : "none-eligible";
    }
}
