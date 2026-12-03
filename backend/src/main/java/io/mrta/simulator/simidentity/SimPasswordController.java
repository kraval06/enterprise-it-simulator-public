package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.operators.OperatorService;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.Map;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/auth/password: Start menu > Password, the signed-in operator changes their own password. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/auth/password")
class SimPasswordController {

    private final OperatorService operators;
    private final SimSessionService sessions;

    SimPasswordController(OperatorService operators, SimSessionService sessions) {
        this.operators = operators;
        this.sessions = sessions;
    }

    @PostMapping
    Map<String, Object> change(SimActor actor, @RequestBody(required = false) JsonNode body, HttpServletRequest req) {
        JsonNode cur = body == null ? null : body.get("currentPassword");
        JsonNode next = body == null ? null : body.get("newPassword");
        if (cur == null || !cur.isString() || next == null || !next.isString()) throw ApiException.status(400, "currentPassword and newPassword are required");
        Instant revokedAt;
        try {
            revokedAt = operators.changeOwnPassword(actor, cur.asString(), next.asString());
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
        sessions.keepCurrent(HttpSessionAttributes.writing(req), revokedAt);
        return Map.of("ok", true);
    }
}
