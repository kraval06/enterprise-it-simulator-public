package io.mrta.simulator.monitoring;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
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
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/** Legacy /api/monitoring, /api/monitoring/topology, /api/monitoring/targets and /api/monitoring/sensors/[id]. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/monitoring")
class MonitoringController {

    private final MonitoringService monitoring;
    private final SimSessionService sessions;
    private final ObjectMapper mapper;

    MonitoringController(MonitoringService monitoring, SimSessionService sessions, ObjectMapper mapper) {
        this.monitoring = monitoring;
        this.sessions = sessions;
        this.mapper = mapper;
    }

    /** JavaScript String(v ?? ""). */
    private static String str(JsonNode v) {
        if (v == null || v.isNull() || v.isMissingNode()) return "";
        if (v.isString()) return v.asString();
        if (v.isNumber()) return LegacyFormat.jsNumber(v.asDouble());
        if (v.isBoolean()) return String.valueOf(v.asBoolean());
        if (v.isArray()) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < v.size(); i++) {
                if (i > 0) sb.append(',');
                JsonNode x = v.get(i);
                sb.append(x == null || x.isNull() ? "" : str(x));
            }
            return sb.toString();
        }
        return "[object Object]";
    }

    /** `v ?? null` for a value used as text (null and absent are null). */
    private static String optional(JsonNode v) {
        return v == null || v.isNull() || v.isMissingNode() ? null : str(v);
    }

    /** JavaScript truthiness of a body value, as text. */
    private static String truthy(JsonNode v) {
        if (v == null || v.isNull() || v.isMissingNode()) return null;
        if (v.isString() && v.asString().isEmpty()) return null;
        if (v.isBoolean() && !v.asBoolean()) return null;
        if (v.isNumber() && (v.asDouble() == 0 || Double.isNaN(v.asDouble()))) return null;
        return str(v);
    }

    /** num(v): null, "" and undefined are null; anything else is Number(v) (NaN when it isn't one). */
    private static Double num(JsonNode v) {
        if (v == null || v.isNull() || v.isMissingNode()) return null;
        if (v.isNumber()) return v.asDouble();
        if (v.isBoolean()) return v.asBoolean() ? 1.0 : 0.0;
        if (v.isString()) {
            String s = v.asString();
            if (s.isEmpty()) return null;
            String t = s.strip();
            if (t.isEmpty()) return 0.0;
            try {
                if (t.matches("[+-]?(\\d+\\.?\\d*([eE][+-]?\\d+)?|\\.\\d+([eE][+-]?\\d+)?|Infinity)")) return Double.parseDouble(t);
                if (t.matches("0[xX][0-9a-fA-F]+")) return (double) Long.parseLong(t.substring(2), 16);
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
            return Double.NaN;
        }
        return Double.NaN;
    }

    @GetMapping
    ObjectNode dashboard(SimActor actor) {
        return monitoring.monitoringDashboard();
    }

    @GetMapping("/topology")
    ObjectNode topology(SimActor actor) {
        return monitoring.topologyView();
    }

    @GetMapping("/targets")
    Map<String, Object> targets(SimActor actor, @RequestParam(required = false) String alerts, @RequestParam(required = false) String targetId,
            @RequestParam(required = false) String deviceKind) {
        if (alerts != null && !alerts.isEmpty()) return Map.of("alerts", monitoring.listAlerts("all".equals(alerts) ? null : alerts));
        if (targetId != null && !targetId.isEmpty()) return Map.of("sensors", monitoring.supportedSensorsJson(deviceKind != null ? deviceKind : "", targetId));
        return Map.of("targets", monitoring.unmonitoredTargets());
    }

    @GetMapping("/sensors/{id}")
    ObjectNode sensor(SimActor actor, @PathVariable String id, @RequestParam(required = false) String hours) {
        Double h = 6.0;
        if (hours != null) {
            h = num(mapper.getNodeFactory().stringNode(hours));
            if (h == null) h = 0.0; // Number("") is 0
        }
        double v = Double.isFinite(h) ? h : 6;
        return monitoring.sensorDetail(id, Math.round(Math.min(6, Math.max(0.25, v)) * 3_600_000));
    }

    @PostMapping
    Map<String, Object> post(SimActor actor, @RequestBody(required = false) JsonNode body) {
        JsonNode b = body != null && body.isObject() ? body : mapper.createObjectNode();
        String action = str(b.get("action"));
        if ("ack".equals(action)) {
            monitoring.acknowledgeAlert(str(b.get("alertId")), optional(b.get("note")), actor);
            return Map.of("ok", true);
        }
        if ("ticket".equals(action)) return Map.of("ticket", monitoring.ticketFromAlert(str(b.get("alertId")), actor));
        sessions.requireAdmin(actor, "monitoring configuration");
        switch (action) {
            case "discover" -> {
                return Map.of("added", monitoring.discover());
            }
            case "add-device" -> {
                return Map.of("device", monitoring.addMonitoredDevice(str(b.get("kind")), str(b.get("targetId")), actor));
            }
            case "remove-device" -> monitoring.removeMonitoredDevice(str(b.get("deviceId")), actor);
            case "add-sensor" -> monitoring.addSensor(str(b.get("deviceId")), str(b.get("type")), optional(b.get("target")), actor);
            case "remove-sensor" -> monitoring.removeSensor(str(b.get("sensorId")), actor);
            case "pause", "resume" -> monitoring.setPaused(truthy(b.get("sensorId")), truthy(b.get("deviceId")), "pause".equals(action), optional(b.get("reason")), actor);
            case "thresholds" -> monitoring.setSensorThresholds(str(b.get("sensorId")), num(b.get("warn")), num(b.get("crit")), actor);
            default -> throw ApiException.status(400, "Unknown action");
        }
        Map<String, Object> ok = new LinkedHashMap<>();
        ok.put("ok", true);
        return ok;
    }
}
