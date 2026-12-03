package io.mrta.simulator.shares;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.simidentity.SimActor;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/tickets/[id]/access-request (Service Desk side panel). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/tickets/{id}/access-request")
class AccessRequestController {

    private final AccessRequestService requests;

    AccessRequestController(AccessRequestService requests) {
        this.requests = requests;
    }

    @GetMapping
    Map<String, Object> get(SimActor actor, @PathVariable String id) {
        return requests.staffView(id, actor);
    }

    /** { action: "approve" | "deny", note } | { action: "fulfill" }. */
    @PostMapping
    Map<String, Object> post(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode body) {
        AccessRequest r = requests.requestForTicket(id);
        if (r == null) throw ApiException.status(404, "This ticket isn't an access request.");
        JsonNode action = body == null ? null : body.get("action");
        String a = action != null && action.isString() ? action.asString() : null;
        JsonNode note = body == null ? null : body.get("note");
        Map<String, Object> out = new LinkedHashMap<>();
        if ("approve".equals(a) || "deny".equals(a)) {
            requests.decideAccessRequest(r.getId(), "approve".equals(a) ? "APPROVE" : "DENY",
                    note == null || note.isNull() || note.isMissingNode() ? null : note.isString() ? note.asString() : note.toString(), actor);
        } else if ("fulfill".equals(a)) {
            var res = requests.fulfillAccessRequest(r.getId(), actor);
            out.put("request", requests.staffPanel(id, actor));
            out.put("result", res);
            return out;
        } else throw ApiException.status(400, "Unknown action");
        out.put("request", requests.staffPanel(id, actor));
        return out;
    }
}
