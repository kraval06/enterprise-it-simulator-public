package io.mrta.simulator.scenarios;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.simaudit.AuditEvent;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.TicketService;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;

/**
 * Port of scenarios/engine.ts. One call = at most one ticket, created atomically with its fault: in one transaction the
 * scenario picks healthy, non-busy resources and injects the fault, the validator proves the fault is real (if the check
 * already passes everything rolls back), then the ticket, first comment, activity and audit are written.
 */
@Service
public class ScenarioEngine {

    private static final Logger log = LoggerFactory.getLogger(ScenarioEngine.class);

    private final Db db;
    private final ScenarioRegistry registry;
    private final ResolutionValidator validator;
    private final TicketService tickets;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;

    public ScenarioEngine(Db db, ScenarioRegistry registry, ResolutionValidator validator, TicketService tickets, ObjectMapper mapper,
            PlatformTransactionManager txm) {
        this.db = db;
        this.registry = registry;
        this.validator = validator;
        this.tickets = tickets;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
        this.tx.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    /** Every resource id referenced by an unresolved ticket (status not Closed, not archived). */
    public Set<String> busyResourceIds() {
        Set<String> ids = new HashSet<>();
        for (Ticket t : db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED'", Ticket.class)) {
            ids.add(t.getRequestingEmployeeId());
            if (t.getAffectedDeviceId() != null) ids.add(t.getAffectedDeviceId());
            if (t.getAffectedAssetId() != null) ids.add(t.getAffectedAssetId());
            if (t.getResolutionCheck() != null) for (var c : ResolutionValidator.splitCheck(t.getResolutionCheck())) ids.addAll(c.args());
            if (t.getScenarioDataJson() != null) {
                try {
                    mapper.readTree(t.getScenarioDataJson()).properties().forEach(e -> ids.add(e.getValue().isString() ? e.getValue().asString() : e.getValue().toString()));
                } catch (RuntimeException malformed) {
                    // repaired by the integrity audit
                }
            }
        }
        return ids;
    }

    /** The Employee behind a staff login: the staff link, then the portal link, then the shared username. */
    public String employeeIdForOperator(SimOperator o) {
        if (o.getStaffEmployeeId() != null) return o.getStaffEmployeeId();
        if (o.getEmployeeId() != null) return o.getEmployeeId();
        return db.first("from Employee e where e.environmentId = :env and e.username = :u", Employee.class, "u", o.getUsername()).map(Employee::getId).orElse(null);
    }

    private List<String> operatorsWithEmployees(String where, Object... params) {
        List<String> out = new ArrayList<>();
        for (SimOperator o : db.list("from SimOperator o where o.environmentId = :env and o.system = false and o.deletedAt is null and o.role in ('ADMIN', 'TECHNICIAN') and "
                + where + " order by o.id", SimOperator.class, params)) {
            String id = employeeIdForOperator(o);
            if (id != null) out.add(id);
        }
        return out;
    }

    /**
     * requesterPolicy.excludedRequesterIds: the technician working the session and anyone signed in to the staff console right
     * now are never a generated ticket's requester.
     */
    public Set<String> excludedRequesterIds(String sessionId) {
        Set<String> excluded = new HashSet<>();
        if (sessionId != null) {
            SimulationSession s = db.find(SimulationSession.class, sessionId);
            if (s != null && s.getTechnicianEmployeeId() != null) excluded.add(s.getTechnicianEmployeeId());
            else if (s != null && s.getStartedById() != null) excluded.addAll(operatorsWithEmployees("o.id = :id", "id", s.getStartedById()));
        }
        excluded.addAll(operatorsWithEmployees("o.signedInUntil > :now", "now", Instant.now()));
        return excluded;
    }

    public record History(List<String> scenarioIds, List<String> categories) {
    }

    /** How much recent use dampens a scenario's chance (never excluded outright). */
    public static double diversityFactor(ScenarioDef s, History h) {
        if (h == null) return 1;
        int seen = h.scenarioIds().indexOf(s.id());
        double f = seen == -1 ? 1 : seen < 4 ? 0.05 : seen < 10 ? 0.25 : seen < 25 ? 0.6 : 0.85;
        long recentCategory = h.categories().stream().limit(4).filter(c -> c.equals(s.category())).count();
        f *= 1 / (1 + recentCategory * 0.6);
        return f;
    }

    /** Candidates in the order to try them: tier weight, then weight within the tier, damped by recent use. Deterministic. */
    public static List<ScenarioDef> orderScenarios(Rng rng, Map<String, Double> tierWeights, List<ScenarioDef> pool, History history) {
        List<ScenarioDef> remaining = new ArrayList<>(pool.stream().filter(s -> tierWeights.getOrDefault(s.tier(), 0.0) > 0).toList());
        List<ScenarioDef> ordered = new ArrayList<>();
        while (!remaining.isEmpty()) {
            double[] weights = new double[remaining.size()];
            double total = 0;
            for (int i = 0; i < remaining.size(); i++) {
                ScenarioDef s = remaining.get(i);
                double inTier = 0;
                for (ScenarioDef x : remaining) if (x.tier().equals(s.tier())) inTier += x.weight();
                weights[i] = ((tierWeights.get(s.tier()) * s.weight()) / inTier) * diversityFactor(s, history);
            }
            // Same summation order as Array.reduce, so the float result matches.
            for (double w : weights) total += w;
            double r = rng.next() * total;
            int i = 0;
            while (i < weights.length - 1 && r >= weights[i]) r -= weights[i++];
            ordered.add(remaining.remove(i));
        }
        return ordered;
    }

    /** What this session has generated so far, newest first (up to 60). */
    public History sessionHistory(String sessionId) {
        if (sessionId == null) return null;
        List<Ticket> rows = db.top(60, "from Ticket t where t.environmentId = :env and t.sessionId = :s and t.scenarioId is not null order by t.createdAt desc, t.id desc",
                Ticket.class, "s", sessionId);
        return new History(rows.stream().map(Ticket::getScenarioId).toList(), rows.stream().map(Ticket::getCategory).toList());
    }

    private String json(LinkedHashMap<String, String> data) {
        return mapper.writeValueAsString(data);
    }

    /** The ticket row and its first records, shared by every way a scenario ticket gets created. Call inside a transaction. */
    public Ticket writeScenarioTicket(BuiltScenario built, String scenarioId, String scenarioTitle, String tier, SimActor actor, String sessionId, String majorIncidentId,
            Instant now) {
        ScenarioTicket t = built.ticket();
        if (!ResolutionValidator.isSupportedCheck(t.resolutionCheck())) throw new ScenarioRejected(scenarioId + ": unsupported resolution check");
        db.flush();
        var check = validator.validateResolution(t.resolutionCheck());
        if (check.ok()) throw new ScenarioRejected(scenarioId + ": the fault did not take effect (" + check.reason() + ")");
        if (excludedRequesterIds(sessionId).contains(t.requestingEmployeeId())) throw new ScenarioRejected(scenarioId + ": requester is the technician or IT staff");

        String number = tickets.nextTicketNumber(t.type());
        Instant created = Instant.now();
        Ticket row = db.persist(new Ticket(Db.env(), Ids.newId()).setNumber(number).setType(t.type()).setShortDescription(t.shortDescription())
                .setDescription(t.description()).setCategory(t.category()).setSubcategory(t.subcategory()).setPriority(t.priority()).setImpact(t.impact())
                .setUrgency(t.urgency()).setRequestingEmployeeId(t.requestingEmployeeId()).setAffectedDeviceId(t.affectedDeviceId())
                .setAffectedAssetId(t.affectedAssetId()).setResolutionCheck(t.resolutionCheck())
                .setSlaDeadline(now.plusMillis(ScenarioSupport.SLA_HOURS.get(t.priority()) * 3_600_000L)).setSource(t.source()).setSessionId(sessionId)
                .setScenarioId(scenarioId).setScenarioDataJson(json(built.data())).setDifficulty(tier).setMajorIncidentId(majorIncidentId)
                .setCreatedAt(created).setUpdatedAt(created));
        Employee requester = db.require(Employee.class, t.requestingEmployeeId(), "Employee");
        tickets.addActivity(row.getId(), actor.displayName(), "CREATED", "Ticket " + number + " created (scenario: " + scenarioTitle + ")");
        db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(row.getId()).setAuthorType("EMPLOYEE").setAuthorName(requester.getDisplayName())
                .setBody(t.employeeVoiceComment()).setVisibility("CUSTOMER"));
        if (t.monitoringNote() != null) tickets.addActivity(row.getId(), "System Monitoring", "AUTO_DETECTED", t.monitoringNote());
        db.persist(new AuditEvent(Db.env(), Ids.newId(), actor.id(), actor.displayName(), "CREATE_TICKET", "Ticket", row.getId(), number + " (" + scenarioId + ")", true,
                null));
        db.flush();
        return row;
    }

    public record GenerateOptions(SimActor actor, String sessionId, Rng rng, Map<String, Double> tierWeights, List<String> scenarioIds, boolean respectTiers) {
    }

    public Ticket generateScenarioTicket(GenerateOptions o) {
        Rng rng = o.rng() != null ? o.rng() : new Rng(Rng.randomSeed());
        Map<String, Double> tierWeights = o.tierWeights() != null ? o.tierWeights() : Map.of("BASIC", 50.0, "INTERMEDIATE", 38.0, "ADVANCED", 12.0);
        List<ScenarioDef> pool = o.scenarioIds() != null ? registry.generated().stream().filter(s -> o.scenarioIds().contains(s.id())).toList() : registry.generated();
        boolean unweighted = o.scenarioIds() != null && !o.respectTiers();
        Set<String> busy = busyResourceIds();
        busy.addAll(excludedRequesterIds(o.sessionId()));
        History history = unweighted ? null : sessionHistory(o.sessionId());
        List<ScenarioDef> candidates = orderScenarios(rng, unweighted ? Map.of("BASIC", 1.0, "INTERMEDIATE", 1.0, "ADVANCED", 1.0) : tierWeights, pool, history);
        for (ScenarioDef s : candidates) {
            Ticket ticket = attempt(s, rng, busy, o.actor(), o.sessionId());
            if (ticket != null) return ticket;
        }
        return null;
    }

    /** One candidate in its own transaction; a rejection rolls back the fault. */
    public Ticket attempt(ScenarioDef s, Rng rng, Set<String> busy, SimActor actor, String sessionId) {
        try {
            Ticket t = tx.execute(status -> {
                Instant now = Instant.now();
                BuiltScenario built = s.create(new ScenarioContext(rng, busy, now, actor));
                // No eligible resources: like legacy, whatever create() already did (ensured rows) commits.
                if (built == null) return null;
                return writeScenarioTicket(built, s.id(), s.title(), s.tier(), actor, sessionId, null, now);
            });
            if (t != null) {
                try {
                    mapper.readTree(t.getScenarioDataJson()).properties().forEach(e -> busy.add(e.getValue().asString()));
                } catch (RuntimeException ignored) {
                    // written by us just above
                }
                busy.add(t.getRequestingEmployeeId());
            }
            return t;
        } catch (ScenarioRejected rejected) {
            log.warn("[scenarios] {} — rolled back, trying another scenario", rejected.getMessage());
            return null;
        }
    }
}
