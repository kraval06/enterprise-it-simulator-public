package io.mrta.simulator.sessions;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Legacy /api/simulation/** and /api/admin/ticket-generator/**. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class SimulationController {

    private final SimulationService simulation;
    private final TicketGeneratorService generator;
    private final SimSessionService sessions;
    private final TransactionTemplate tx;

    private final SessionDetailsService details;

    SimulationController(SimulationService simulation, TicketGeneratorService generator, SimSessionService sessions, PlatformTransactionManager txm,
            SessionDetailsService details) {
        this.details = details;
        this.simulation = simulation;
        this.generator = generator;
        this.sessions = sessions;
        this.tx = new TransactionTemplate(txm);
    }

    private static boolean confirmed(JsonNode body) {
        return body != null && body.path("confirm").isBoolean() && body.path("confirm").asBoolean();
    }

    private static String text(JsonNode body, String key) {
        JsonNode v = body == null ? null : body.get(key);
        return v == null || v.isNull() || !v.isString() ? null : v.asString();
    }

    @GetMapping("/simulation")
    ObjectNode status(SimActor actor) {
        return simulation.status();
    }

    @PostMapping("/simulation/start")
    ResponseEntity<Object> start(SimActor actor, @RequestBody(required = false) JsonNode body) {
        String difficulty = text(body, "difficulty");
        if (difficulty == null || !Workload.DIFFICULTIES.contains(difficulty)) throw ApiException.status(400, "difficulty must be EASY, MEDIUM, or HARD");
        ObjectNode summary = simulation.startSession(actor, difficulty, null, null);
        return ResponseEntity.status(HttpStatus.CREATED).body(Map.of("summary", summary));
    }

    @PostMapping("/simulation/end")
    Map<String, Object> end(SimActor actor, @RequestBody(required = false) JsonNode body) {
        if (!confirmed(body)) throw ApiException.status(400, "Ending a session requires explicit confirmation (confirm: true).");
        return Map.of("stats", simulation.endSession(actor));
    }

    @PostMapping("/simulation/pause")
    Map<String, Object> pause(SimActor actor) {
        return Map.of("session", simulation.pauseSession(actor));
    }

    @PostMapping("/simulation/resume")
    Map<String, Object> resume(SimActor actor) {
        return Map.of("session", simulation.resumeSession(actor));
    }

    @PostMapping("/simulation/restart")
    Map<String, Object> restart(SimActor actor, @RequestBody(required = false) JsonNode body) {
        tx.executeWithoutResult(x -> sessions.requireAdmin(actor, "restart the simulation"));
        if (!confirmed(body)) throw ApiException.status(400, "Restarting requires explicit confirmation (confirm: true).");
        JsonNode count = body.get("ticketCount");
        Object raw = count == null || count.isNull() ? null : count.isNumber() ? (Object) count.asDouble() : count.isBoolean() ? (Object) count.asBoolean()
                : count.isString() ? (Object) count.asString() : (Object) Double.NaN;
        return Map.of("summary", simulation.restartSimulation(actor, raw, text(body, "difficulty")));
    }

    @GetMapping("/simulation/sessions")
    Map<String, Object> list(SimActor actor) {
        return Map.of("sessions", simulation.listSessions());
    }

    @GetMapping("/simulation/sessions/{id}")
    Map<String, Object> results(SimActor actor, @PathVariable String id) {
        return Map.of("stats", simulation.results(id));
    }

    /** The End Session "detailed results" (legacy rendered it server-side from sessionDetailsService). */
    @GetMapping("/simulation/sessions/{id}/details")
    tools.jackson.databind.node.ObjectNode details(SimActor actor, @PathVariable String id) {
        return details.details(id);
    }

    // ── admin: incoming tickets ──

    private ObjectNode generatorBody() {
        return simulation.generatorStatus();
    }

    @GetMapping("/admin/ticket-generator")
    ObjectNode generatorStatus(SimActor actor) {
        tx.executeWithoutResult(x -> sessions.requireAdmin(actor, "view the ticket generator"));
        return generatorBody();
    }

    @PatchMapping("/admin/ticket-generator")
    ObjectNode updateGenerator(SimActor actor, @RequestBody(required = false) JsonNode body) {
        tx.executeWithoutResult(x -> sessions.requireAdmin(actor, "change the ticket generator"));
        if (body == null || !body.isObject()) throw ApiException.status(400, "Invalid JSON body");
        if (body.path("enabled").isBoolean()) generator.setEnabled(body.path("enabled").asBoolean(), actor);
        if (truthy(body.get("difficulty")) && truthy(body.get("settings"))) {
            Workload.Settings settings;
            try {
                settings = Workload.fromRequest(body.get("settings"));
            } catch (IllegalArgumentException e) {
                throw ApiException.status(400, "Update failed");
            }
            String problem = generator.setWorkloadSettings(body.get("difficulty").asString(""), settings, actor);
            if (problem != null) throw ApiException.status(400, problem);
        }
        if (body.path("resetWorkload").isBoolean() && body.path("resetWorkload").asBoolean()) generator.resetWorkloadSettings(actor);
        return generatorBody();
    }

    private static boolean truthy(JsonNode v) {
        if (v == null || v.isNull() || v.isMissingNode()) return false;
        if (v.isBoolean()) return v.asBoolean();
        if (v.isNumber()) return v.asDouble() != 0;
        if (v.isString()) return !v.asString().isEmpty();
        return true;
    }

    @PostMapping("/admin/ticket-generator/generate-now")
    Map<String, Object> generateNow(SimActor actor) {
        tx.executeWithoutResult(x -> sessions.requireAdmin(actor, "generate a ticket"));
        var ticket = generator.generateNow(actor);
        if (ticket == null) {
            return Map.of("ok", false, "message",
                    "No eligible scenario right now — every fault precondition is already broken or there's no matching employee/device/asset available. Try again shortly.");
        }
        return Map.of("ok", true, "ticket", simulation.ticketRow(ticket.getId()));
    }
}
