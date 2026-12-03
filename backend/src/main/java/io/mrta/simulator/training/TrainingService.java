package io.mrta.simulator.training;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TrainingAttempt;
import io.mrta.simulator.domain.model.TrainingScenario;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.ResolutionValidator;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of trainingService.ts and the /training routes. Scoring is a simple checklist: the real root cause fixed (the
 * same validateResolution the Service Desk enforces), work notes documented, the ticket not left reopened.
 */
@Service
public class TrainingService {

    private final Db db;
    private final ApiJson json;
    private final ResolutionValidator validator;
    private final SimAuditService audit;
    private final ObjectMapper mapper;

    public TrainingService(Db db, ApiJson json, ResolutionValidator validator, SimAuditService audit, ObjectMapper mapper) {
        this.db = db;
        this.json = json;
        this.validator = validator;
        this.audit = audit;
        this.mapper = mapper;
    }

    /** Scenarios by difficulty, each with the actor's 5 latest attempts and its related ticket. */
    @Transactional(readOnly = true)
    public ArrayNode listScenarios(SimActor actor) {
        List<TrainingScenario> scenarios = db.list("from TrainingScenario s where s.environmentId = :env order by s.difficulty, s.id", TrainingScenario.class);
        List<String> ticketIds = scenarios.stream().map(TrainingScenario::getRelatedTicketId).filter(id -> id != null).toList();
        Map<String, ObjectNode> tickets = new HashMap<>();
        if (!ticketIds.isEmpty())
            for (Ticket t : db.list("from Ticket t where t.environmentId = :env and t.id in :ids", Ticket.class, "ids", ticketIds))
                tickets.put(t.getId(), json.pick(t, "id", "number", "shortDescription", "status"));
        ArrayNode out = mapper.createArrayNode();
        for (TrainingScenario s : scenarios) {
            ObjectNode o = json.row(s);
            ArrayNode attempts = o.putArray("attempts");
            db.top(5, "from TrainingAttempt a where a.environmentId = :env and a.scenarioId = :s and a.operatorId = :o order by a.startedAt desc, a.id", TrainingAttempt.class,
                    "s", s.getId(), "o", actor.id()).forEach(a -> attempts.add(json.row(a)));
            if (s.getRelatedTicketId() == null || !tickets.containsKey(s.getRelatedTicketId())) o.putNull("relatedTicket");
            else o.set("relatedTicket", tickets.get(s.getRelatedTicketId()));
            out.add(o);
        }
        return out;
    }

    @Transactional
    public TrainingAttempt startAttempt(String scenarioId, SimActor actor) {
        TrainingScenario scenario = db.require(TrainingScenario.class, scenarioId, "Training scenario");
        TrainingAttempt attempt = db.persist(new TrainingAttempt(Db.env(), Ids.newId()).setScenarioId(scenarioId).setOperatorId(actor.id())
                .setTicketId(scenario.getRelatedTicketId()).setStartedAt(Instant.now().truncatedTo(ChronoUnit.MILLIS)));
        audit.log(actor, "TRAINING_ATTEMPT_STARTED", "TrainingScenario", scenarioId, actor.displayName() + " started \"" + scenario.getTitle() + "\"");
        return attempt;
    }

    public record Completed(TrainingAttempt attempt, ArrayNode checks) {
    }

    private void check(ArrayNode checks, String label, boolean passed, int weight, String detail) {
        checks.addObject().put("label", label).put("passed", passed).put("weight", weight).put("detail", detail);
    }

    /** Legacy wraps every failure here in a 400 with the error's message. */
    @Transactional
    public Completed completeAttempt(String attemptId, SimActor actor) {
        TrainingAttempt attempt = db.find(TrainingAttempt.class, attemptId);
        if (attempt == null) throw ApiException.status(400, "No TrainingAttempt found");
        TrainingScenario scenario = db.require(TrainingScenario.class, attempt.getScenarioId(), "Training scenario");
        if (!attempt.getOperatorId().equals(actor.id()) && !actor.isAdmin()) throw ApiException.status(400, "You can only complete your own training attempts.");
        if (attempt.getCompletedAt() != null) throw ApiException.status(400, "This attempt has already been completed.");

        ArrayNode checks = mapper.createArrayNode();
        if (attempt.getTicketId() == null) {
            check(checks, "Root cause resolved", false, 100, "No ticket is linked to this scenario; cannot evaluate automatically.");
        } else {
            Ticket ticket = db.find(Ticket.class, attempt.getTicketId());
            if (ticket == null) {
                check(checks, "Root cause resolved", false, 100, "The linked ticket no longer exists.");
            } else {
                ResolutionValidator.ValidationResult resolution = validator.validateResolution(ticket.getResolutionCheck());
                boolean resolved = ticket.isResolutionVerified() && resolution.ok();
                check(checks, "Resolved the real root cause", resolved, 50,
                        resolved ? "Ticket's resolution check passed and the ticket was marked Resolved." : "Not yet resolved: " + resolution.reason());
                long notes = db.count("select count(c) from TicketComment c where c.environmentId = :env and c.ticketId = :t", "t", ticket.getId());
                check(checks, "Documented work notes", notes > 0, 30, notes > 0 ? notes + " work note(s) recorded." : "No work notes were added to the ticket.");
                boolean notReopened = !"REOPENED".equals(ticket.getStatus());
                check(checks, "Did not leave the ticket reopened", notReopened, 20, notReopened ? "Ticket was not reopened." : "Ticket is currently in a Reopened state.");
            }
        }
        int score = 0;
        for (var c : checks) if (c.path("passed").asBoolean()) score += c.path("weight").asInt();
        boolean passed = score >= 70;
        attempt.setCompletedAt(Instant.now().truncatedTo(ChronoUnit.MILLIS)).setScore(score).setPassed(passed).setRubricNotes(mapper.writeValueAsString(checks));
        audit.log(actor, "TRAINING_ATTEMPT_COMPLETED", "TrainingScenario", attempt.getScenarioId(),
                actor.displayName() + " scored " + score + "/100 on \"" + scenario.getTitle() + "\" (" + (passed ? "passed" : "did not pass") + ")");
        return new Completed(attempt, checks);
    }
}
