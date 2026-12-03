package io.mrta.simulator.hints;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Legacy /api/tickets/[id]/hints: GET the revealed levels, POST {level} to reveal the next one. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/tickets/{id}/hints")
class HintController {

    private final TicketHintService hints;

    HintController(TicketHintService hints) {
        this.hints = hints;
    }

    @GetMapping
    ObjectNode get(SimActor actor, @PathVariable String id) {
        if (!hints.ticketExists(id)) throw ApiException.status(404, "Ticket not found");
        return hints.respond(id);
    }

    @PostMapping
    ObjectNode reveal(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode body) {
        if (!hints.ticketExists(id)) throw ApiException.status(404, "Ticket not found");
        try {
            hints.revealHint(id, jsNumber(body == null ? null : body.get("level")), actor);
        } catch (IllegalArgumentException e) {
            throw ApiException.status(400, e.getMessage());
        }
        return hints.respond(id);
    }

    /** Number(body.level). */
    static double jsNumber(JsonNode v) {
        if (v == null || v.isMissingNode()) return Double.NaN;
        if (v.isNull()) return 0;
        if (v.isNumber()) return v.asDouble();
        if (v.isBoolean()) return v.asBoolean() ? 1 : 0;
        if (v.isString()) {
            String t = v.asString().trim();
            if (t.isEmpty()) return 0;
            try {
                return Double.parseDouble(t);
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
        }
        return Double.NaN;
    }
}
