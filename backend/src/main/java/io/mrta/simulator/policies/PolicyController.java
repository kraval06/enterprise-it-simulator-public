package io.mrta.simulator.policies;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/** Legacy /api/gpos/**, /api/ous/[id]/gpupdate and /api/configuration-policies/**. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class PolicyController {

    private final PolicyService policies;
    private final SimSessionService sessions;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;

    PolicyController(PolicyService policies, SimSessionService sessions, ObjectMapper mapper, PlatformTransactionManager txm) {
        this.policies = policies;
        this.sessions = sessions;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
    }

    private void admin(SimActor actor, String what) {
        tx.executeWithoutResult(s -> sessions.requireAdmin(actor, what));
    }

    private static boolean truthy(JsonNode v) {
        if (v == null || v.isNull() || v.isMissingNode()) return false;
        if (v.isBoolean()) return v.asBoolean();
        if (v.isNumber()) return v.asDouble() != 0;
        if (v.isString()) return !v.asString().isEmpty();
        return true;
    }

    private static String text(JsonNode b, String key) {
        JsonNode v = b == null ? null : b.get(key);
        return v == null || v.isNull() || v.isMissingNode() ? null : v.isString() ? v.asString() : v.toString();
    }

    /** body.settings ? JSON.parse(body.settings) : {} — a JSON string, or a number/boolean that parses as itself. */
    private JsonNode parseSettings(JsonNode raw) {
        if (!truthy(raw)) return mapper.createObjectNode();
        if (raw.isNumber() || raw.isBoolean()) return raw;
        if (!raw.isString()) throw ApiException.status(400, "settings must be valid JSON");
        try {
            JsonNode parsed = mapper.readTree(raw.asString());
            if (parsed == null || parsed.isMissingNode()) throw ApiException.status(400, "settings must be valid JSON");
            return parsed;
        } catch (RuntimeException e) {
            if (e instanceof ApiException a) throw a;
            throw ApiException.status(400, "settings must be valid JSON");
        }
    }

    // ── GPOs ──

    @GetMapping("/gpos")
    Map<String, Object> gpos(SimActor actor) {
        return Map.of("gpos", policies.listGpos());
    }

    @PostMapping("/gpos")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> createGpo(SimActor actor, @RequestBody(required = false) JsonNode b) {
        admin(actor, "create a GPO");
        if (b == null || !truthy(b.get("name"))) throw ApiException.status(400, "name is required");
        JsonNode settings = parseSettings(b.get("settings"));
        return Map.of("gpo", policies.createGpo(text(b, "name"), text(b, "description"), settings, actor));
    }

    @GetMapping("/gpos/{id}/drives")
    Map<String, Object> drives(SimActor actor, @PathVariable String id) {
        return tx.execute(s -> Map.of("drives", policies.driveMaps(id)));
    }

    @PutMapping("/gpos/{id}/drives")
    Map<String, Object> setDrives(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        if (b == null || !b.path("drives").isArray()) throw ApiException.status(400, "drives must be a list");
        try {
            return Map.of("drives", policies.setDriveMaps(id, b.get("drives"), actor));
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
    }

    @PostMapping("/gpos/{id}/links")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> link(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        admin(actor, "link a GPO");
        if (b == null || !truthy(b.get("ouId"))) throw ApiException.status(400, "ouId is required");
        try {
            return Map.of("link", policies.link(id, text(b, "ouId"), actor));
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
    }

    @DeleteMapping("/gpos/{id}/links")
    Map<String, Object> unlink(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        admin(actor, "unlink a GPO");
        if (b == null || !truthy(b.get("ouId"))) throw ApiException.status(400, "ouId is required");
        try {
            policies.unlink(id, text(b, "ouId"), actor);
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
        return Map.of("ok", true);
    }

    @PostMapping("/ous/{id}/gpupdate")
    Map<String, Object> gpupdate(SimActor actor, @PathVariable String id) {
        return tx.execute(s -> Map.of("report", policies.gpupdate(id)));
    }

    // ── Intune configuration policies ──

    @GetMapping("/configuration-policies")
    Map<String, Object> list(SimActor actor) {
        return tx.execute(s -> Map.of("policies", policies.listPolicies()));
    }

    @PostMapping("/configuration-policies")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(SimActor actor, @RequestBody(required = false) JsonNode b) {
        admin(actor, "create a configuration policy");
        if (b == null || !truthy(b.get("name")) || !truthy(b.get("type"))) throw ApiException.status(400, "name and type are required");
        JsonNode settings = parseSettings(b.get("settings"));
        return Map.of("policy", policies.createPolicy(text(b, "name"), text(b, "type"), text(b, "description"), settings, text(b, "assignedGroup"), actor));
    }

    @PatchMapping("/configuration-policies/{id}")
    Map<String, Object> update(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        admin(actor, "change a configuration policy");
        JsonNode raw = b == null ? null : b.get("settings");
        JsonNode settings = raw;
        if (raw != null && raw.isString()) {
            try {
                settings = mapper.readTree(raw.asString());
            } catch (RuntimeException e) {
                throw ApiException.status(400, "settings must be valid JSON");
            }
            if (settings == null || settings.isMissingNode()) throw ApiException.status(400, "settings must be valid JSON");
        }
        return Map.of("policy", policies.updatePolicySettings(id, settings, actor));
    }

    @DeleteMapping("/configuration-policies/{id}")
    Map<String, Object> delete(SimActor actor, @PathVariable String id) {
        admin(actor, "delete a configuration policy");
        policies.deletePolicy(id, actor);
        return Map.of("ok", true);
    }
}
