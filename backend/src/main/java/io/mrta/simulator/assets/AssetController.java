package io.mrta.simulator.assets;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import java.util.List;
import java.util.Map;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/assets, /api/assets/[id], /actions and /lifecycle. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/assets")
class AssetController {

    static final List<String> VALID_ACTIONS = List.of("check-out", "check-in", "transfer", "retire", "repair", "repair-complete");

    private final AssetService assets;
    private final TransactionTemplate tx;

    AssetController(AssetService assets, PlatformTransactionManager txm) {
        this.assets = assets;
        this.tx = new TransactionTemplate(txm);
    }

    @GetMapping
    Map<String, Object> list(SimActor actor, @RequestParam(required = false) String q, @RequestParam(required = false) String category,
            @RequestParam(required = false) String status) {
        return Map.of("assets", assets.list(q == null ? null : q.strip(), category, status));
    }

    @GetMapping("/{id}")
    Map<String, Object> get(SimActor actor, @PathVariable String id) {
        var a = assets.detail(id);
        if (a == null) throw ApiException.status(404, "Asset not found");
        return Map.of("asset", a);
    }

    @GetMapping("/{id}/lifecycle")
    Map<String, Object> lifecycle(SimActor actor, @PathVariable String id) {
        return Map.of("lifecycle", assets.lifecycle(id));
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

    @PostMapping("/{id}/actions")
    Map<String, Object> act(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        String action = b != null && b.path("action").isString() ? b.path("action").asString() : null;
        if (action == null || !VALID_ACTIONS.contains(action)) throw ApiException.status(400, "action must be one of: " + String.join(", ", VALID_ACTIONS));
        String notes = text(b, "notes");
        String employeeId = text(b, "employeeId");
        try {
            Object asset = switch (action) {
                case "check-out" -> {
                    if (!truthy(b.get("employeeId"))) throw ApiException.status(400, "employeeId is required");
                    yield assets.checkOut(id, employeeId, actor, notes);
                }
                case "check-in" -> assets.checkIn(id, actor, notes);
                case "transfer" -> {
                    if (!truthy(b.get("employeeId"))) throw ApiException.status(400, "employeeId is required");
                    yield assets.transfer(id, employeeId, actor, notes);
                }
                case "retire" -> assets.retire(id, actor, notes);
                case "repair" -> {
                    if (!truthy(b.get("notes"))) throw ApiException.status(400, "notes describing the fault are required");
                    yield assets.markInRepair(id, actor, notes);
                }
                default -> assets.markRepaired(id, actor, notes);
            };
            return Map.of("asset", asset);
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
    }
}
