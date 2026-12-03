package io.mrta.simulator.automation;

import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.AutomationRun;
import java.time.Instant;
import java.util.List;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/** automationService.automationStatus(): the read model of a ticket's automation run (null when there is none). */
@Service
public class AutomationStatusService {

    public static final List<String> ACTIVE = List.of("QUEUED", "RUNNING");

    private final Db db;
    private final ObjectMapper mapper;

    public AutomationStatusService(Db db, ObjectMapper mapper) {
        this.db = db;
        this.mapper = mapper;
    }

    private static String iso(Instant i) {
        return i == null ? null : JsonConfig.JS_ISO.format(i);
    }

    /** Call inside a transaction. */
    public ObjectNode automationStatus(String ticketId) {
        AutomationRun run = db.first("from AutomationRun r where r.environmentId = :env and r.ticketId = :t", AutomationRun.class, "t", ticketId).orElse(null);
        if (run == null) return null;
        JsonNode steps = mapper.readTree(run.getPlanJson()).path("steps");
        ObjectNode o = mapper.createObjectNode();
        o.put("id", run.getId());
        o.put("status", run.getStatus());
        o.put("workflow", run.getWorkflow());
        o.put("step", Math.min(run.getStepIndex() + 1, steps.size()));
        o.put("totalSteps", steps.size());
        JsonNode current = steps.path(run.getStepIndex()).path("type");
        o.put("currentStep", current.isMissingNode() || current.isNull() ? null : current.asString());
        o.put("failureReason", run.getFailureReason());
        o.put("takenOverByName", run.getTakenOverByName());
        o.put("attempts", run.getAttempts());
        o.put("nextStepAt", iso(run.getNextStepAt()));
        o.put("startedAt", iso(run.getStartedAt()));
        o.put("finishedAt", iso(run.getFinishedAt()));
        o.set("findings", mapper.readTree(run.getFindingsJson()));
        o.set("actions", mapper.readTree(run.getActionsJson()));
        o.put("canTakeOver", ACTIVE.contains(run.getStatus()));
        return o;
    }
}
