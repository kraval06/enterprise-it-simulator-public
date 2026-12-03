package io.mrta.simulator.automation;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import java.util.HashMap;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/tickets/[id]/automation. GET: the ticket's Automated Support run. POST { action: "take-over" }. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/tickets/{id}/automation")
class AutomationController {

    private final AutomationService automation;

    AutomationController(AutomationService automation) {
        this.automation = automation;
    }

    private static Map<String, Object> wrap(Object status) {
        Map<String, Object> out = new HashMap<>();
        out.put("automation", status);
        return out;
    }

    @GetMapping
    Map<String, Object> get(SimActor actor, @PathVariable String id) {
        return wrap(automation.statusOf(id));
    }

    @PostMapping
    Map<String, Object> post(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode body) {
        JsonNode action = body == null ? null : body.get("action");
        if (action == null || !action.isString() || !"take-over".equals(action.asString())) throw ApiException.status(400, "Unknown action");
        return wrap(automation.takeOver(id, actor));
    }
}
