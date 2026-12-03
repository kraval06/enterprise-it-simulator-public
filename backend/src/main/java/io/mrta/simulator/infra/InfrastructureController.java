package io.mrta.simulator.infra;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/infrastructure and /api/network-resources/**. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class InfrastructureController {

    private final InfrastructureService infra;
    private final SimSessionService sessions;

    InfrastructureController(InfrastructureService infra, SimSessionService sessions) {
        this.infra = infra;
        this.sessions = sessions;
    }

    @GetMapping("/infrastructure")
    Map<String, Object> list(SimActor actor) {
        return Map.of("resources", infra.listInfrastructure(), "fixes", infra.fixes());
    }

    /** { action: "start" | "stop", serviceId } | { action: "maintain", resourceId, fixId } | { action: "renew", certificateId }. */
    @PostMapping("/infrastructure")
    Map<String, Object> act(SimActor actor, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> body = b == null ? Map.of() : b;
        Object action = body.get("action");
        String message;
        if ("start".equals(action) || "stop".equals(action)) {
            message = infra.setInfraServiceRunning(str(body.get("serviceId")), "start".equals(action), actor);
        } else if ("maintain".equals(action)) {
            message = infra.applyInfraFix(str(body.get("resourceId")), str(body.get("fixId")), actor);
        } else if ("renew".equals(action)) {
            message = infra.renewCertificate(str(body.get("certificateId")), actor);
        } else {
            throw ApiException.badRequest("validation", "Unknown action");
        }
        return Map.of("message", message, "resources", infra.listInfrastructure());
    }

    private static String str(Object o) {
        return o == null ? "" : o.toString();
    }

    @GetMapping("/network-resources")
    Map<String, Object> resources(SimActor actor) {
        return Map.of("resources", infra.listResources());
    }

    @PostMapping("/network-resources/restore-all")
    Map<String, Object> restoreAll(SimActor actor) {
        sessions.requireAdmin(actor, "restore all network resources");
        return infra.restoreAll(actor);
    }

    @PatchMapping("/network-resources/{id}")
    Map<String, Object> setStatus(SimActor actor, @PathVariable String id, @RequestBody Map<String, Object> body) {
        sessions.requireAdmin(actor, "change network resource status");
        Object status = body.get("status");
        if (!List.of("Online", "Offline", "Degraded").contains(status)) {
            throw ApiException.badRequest("validation", "status must be Online, Offline, or Degraded");
        }
        return Map.of("resource", infra.setNetworkResourceStatus(id, (String) status, actor));
    }
}
