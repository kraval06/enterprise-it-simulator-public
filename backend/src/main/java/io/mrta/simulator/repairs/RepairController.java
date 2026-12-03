package io.mrta.simulator.repairs;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.devices.HardwareService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.TicketService;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/parts, /api/repairs and /api/repairs/[id]. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class RepairController {

    private final RepairService repairs;
    private final HardwareService hardware;
    private final TicketService tickets;
    private final TransactionTemplate tx;

    RepairController(RepairService repairs, HardwareService hardware, TicketService tickets, PlatformTransactionManager txm) {
        this.repairs = repairs;
        this.hardware = hardware;
        this.tickets = tickets;
        this.tx = new TransactionTemplate(txm);
    }

    /** JS String(x ?? ""). */
    private static String str(JsonNode b, String key) {
        JsonNode v = b == null ? null : b.get(key);
        if (v == null || v.isNull() || v.isMissingNode()) return "";
        if (v.isString()) return v.asString();
        if (v.isNumber()) return io.mrta.simulator.common.text.LegacyFormat.jsNumber(v.asDouble());
        if (v.isBoolean()) return String.valueOf(v.asBoolean());
        return v.isArray() ? "" : "[object Object]";
    }

    @GetMapping("/parts")
    Map<String, Object> parts(SimActor actor) {
        return Map.of("parts", repairs.listSpareParts());
    }

    @PostMapping("/parts")
    Map<String, Object> order(SimActor actor, @RequestBody(required = false) JsonNode b) {
        var r = repairs.orderPart(str(b, "partId"), actor);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("message", r.message());
        out.put("parts", repairs.listSpareParts());
        return out;
    }

    @GetMapping("/repairs")
    Map<String, Object> list(SimActor actor, @RequestParam(required = false) String scope, @RequestParam(required = false) String ticketId,
            @RequestParam(required = false) String deviceId) {
        boolean scoped = !"all".equals(scope) && (ticketId == null || ticketId.isEmpty()) && (deviceId == null || deviceId.isEmpty());
        return tx.execute(s -> {
            var session = scoped ? tickets.activeSession() : null;
            return Map.of("workOrders", repairs.listWorkOrders(session != null ? session.getId() : null, deviceId, null, ticketId));
        });
    }

    @PostMapping("/repairs")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(SimActor actor, @RequestBody(required = false) JsonNode b) {
        JsonNode t = b == null ? null : b.get("ticketId");
        String ticketId = t == null || t.isNull() || t.isMissingNode() ? null : t.isString() ? t.asString() : t.toString();
        String repairType = b != null && "SERVICE".equals(b.path("repairType").asString(null)) ? "SERVICE" : "REPLACE";
        try {
            var wo = repairs.createWorkOrder(new RepairService.NewWorkOrder(str(b, "deviceId"), ticketId, str(b, "componentKind"), repairType, str(b, "faultDescription")), actor);
            return Map.of("workOrder", wo);
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
    }

    @GetMapping("/repairs/{id}")
    Map<String, Object> get(SimActor actor, @PathVariable String id) {
        return tx.execute(s -> {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("workOrder", repairs.getWorkOrder(id));
            out.put("parts", repairs.partsForWorkOrder(id));
            return out;
        });
    }

    /** { action: "diagnostics" | "diagnose" | "reserve" | "repair" | "verify" | "cancel", ... } — failures are 400s. */
    @PostMapping("/repairs/{id}")
    Map<String, Object> act(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        String action = b != null && b.path("action").isString() ? b.path("action").asString() : "";
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            String message;
            Boolean passed = null;
            switch (action) {
                case "diagnostics" -> {
                    var run = tx.execute(s -> hardware.runHardwareDiagnostics(repairs.deviceIdOf(id), actor, id));
                    message = run.path("passed").asBoolean() ? "Diagnostics passed." : "Diagnostics found problems.";
                }
                case "diagnose" -> {
                    repairs.recordDiagnosis(id, str(b, "findings"), actor);
                    message = "Diagnosis recorded.";
                }
                case "reserve" -> {
                    repairs.reservePart(id, str(b, "partId"), actor);
                    message = "Part reserved.";
                }
                case "repair" -> {
                    repairs.performOnSiteRepair(id, actor);
                    message = "On-site repair done. Run post-repair diagnostics.";
                }
                case "verify" -> {
                    var r = repairs.verifyRepair(id, actor);
                    message = r.message();
                    passed = r.passed();
                }
                case "cancel" -> {
                    repairs.cancelWorkOrder(id, actor);
                    message = "Work order cancelled.";
                }
                default -> throw ApiException.status(400, "Unknown action");
            }
            out.put("message", message);
            if (passed != null) out.put("passed", passed);
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
        return tx.execute(s -> {
            out.put("workOrder", repairs.getWorkOrder(id));
            out.put("parts", repairs.partsForWorkOrder(id));
            return out;
        });
    }
}
