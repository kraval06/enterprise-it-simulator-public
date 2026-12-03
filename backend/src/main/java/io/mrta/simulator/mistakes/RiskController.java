package io.mrta.simulator.mistakes;

import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.simidentity.SimActor;
import java.util.ArrayList;
import java.util.List;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Legacy /api/risk: what the confirmation dialog says before a risky change. Changes nothing. */
@RestController
class RiskController {

    private final MistakeService mistakes;

    RiskController(MistakeService mistakes) {
        this.mistakes = mistakes;
    }

    /** JavaScript String(v). */
    private static String jsString(JsonNode v) {
        if (v.isNull()) return "null";
        if (v.isString()) return v.asString();
        if (v.isNumber()) return LegacyFormat.jsNumber(v.asDouble());
        if (v.isBoolean()) return String.valueOf(v.asBoolean());
        if (v.isArray()) {
            List<String> parts = new ArrayList<>();
            v.forEach(x -> parts.add(x.isNull() ? "" : jsString(x)));
            return String.join(",", parts);
        }
        return "[object Object]";
    }

    @PostMapping("/api/v1/environments/{environmentId}/risk")
    ObjectNode assess(SimActor actor, @RequestBody(required = false) JsonNode body) {
        JsonNode b = body != null && body.isObject() ? body : null;
        JsonNode action = b == null ? null : b.get("action");
        String a = action == null || action.isNull() ? "" : jsString(action);
        JsonNode ids = b == null ? null : b.get("targetIds");
        List<String> targetIds = new ArrayList<>();
        if (ids != null && ids.isArray()) ids.forEach(x -> targetIds.add(jsString(x)));
        return mistakes.assessAction(a, targetIds);
    }
}
