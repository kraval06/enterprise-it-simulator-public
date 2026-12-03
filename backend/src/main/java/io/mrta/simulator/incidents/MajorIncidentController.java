package io.mrta.simulator.incidents;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.simidentity.SimActor;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/major-incidents and /api/major-incidents/[id]. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/major-incidents")
class MajorIncidentController {

    private final MajorIncidentService incidents;

    MajorIncidentController(MajorIncidentService incidents) {
        this.incidents = incidents;
    }

    /** JavaScript String(v ?? ""). */
    private static String jsString(JsonNode v) {
        if (v == null || v.isNull() || v.isMissingNode()) return "";
        if (v.isString()) return v.asString();
        if (v.isNumber()) return LegacyFormat.jsNumber(v.asDouble());
        if (v.isBoolean()) return String.valueOf(v.asBoolean());
        if (v.isArray()) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < v.size(); i++) {
                if (i > 0) sb.append(',');
                JsonNode x = v.get(i);
                sb.append(x == null || x.isNull() ? "" : jsString(x));
            }
            return sb.toString();
        }
        return "[object Object]";
    }

    /** `${v}` (undefined prints as "undefined"). */
    private static String template(JsonNode v) {
        if (v == null || v.isMissingNode()) return "undefined";
        if (v.isNull()) return "null";
        return jsString(v);
    }

    @GetMapping
    Map<String, Object> list(SimActor actor, @RequestParam(required = false) String scope) {
        return Map.of("incidents", incidents.list("all".equals(scope)));
    }

    @GetMapping("/{id}")
    Map<String, Object> get(SimActor actor, @PathVariable String id) {
        return Map.of("incident", incidents.get(id));
    }

    /** { action: "own" | "note" | "identify" | "status" | "communicate", ... }; any failure is a 400 { error }. */
    @PostMapping("/{id}")
    Map<String, Object> act(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        JsonNode a = b == null ? null : b.get("action");
        String action = a != null && a.isString() ? a.asString() : "";
        String message = "Saved.";
        Boolean correct = null;
        try {
            switch (action) {
                case "own" -> {
                    incidents.takeOwnership(id, actor);
                    message = "You own this incident.";
                }
                case "note" -> incidents.addInvestigationNote(id, jsString(b.get("body")), actor);
                case "identify" -> {
                    JsonNode ex = b.get("explanation");
                    var r = incidents.identifyRootCause(id, jsString(b.get("resourceId")), jsString(b.get("component")), ex != null && ex.isString() ? ex.asString() : null,
                            ex != null && !ex.isNull() && !ex.isString(), actor);
                    message = r.message();
                    correct = r.correct();
                }
                case "status" -> {
                    JsonNode s = b.get("status");
                    incidents.setStatus(id, s != null && s.isString() ? s.asString() : null, template(s), actor);
                    message = "Status changed to " + template(s) + ".";
                }
                case "communicate" -> {
                    int n = incidents.publishCommunication(id, jsString(b.get("body")), actor);
                    message = "Update sent to " + n + " employee(s).";
                }
                default -> throw ApiException.status(400, "Unknown action");
            }
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("message", message);
        if (correct != null) out.put("correct", correct);
        out.put("incident", incidents.get(id));
        return out;
    }
}
