package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.simidentity.SimActor;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/entra/** and the read side of /api/file-shares. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class EntraController {

    private final EntraAccessService entra;
    private final ShareAccessService shares;
    EntraController(EntraAccessService entra, ShareAccessService shares) {
        this.entra = entra;
        this.shares = shares;
    }

    private static Map<String, Object> body(Map<String, Object> b) {
        return b == null ? Map.of() : b;
    }

    /** JS `x || undefined` for an id: empty or missing → null. */
    private static String id(Object o) {
        return o == null || Boolean.FALSE.equals(o) || "".equals(o) ? null : o.toString();
    }

    @GetMapping("/entra/roles")
    Map<String, Object> roles(SimActor actor) {
        return Map.of("roles", entra.listRoles());
    }

    @PostMapping("/entra/roles")
    Map<String, Object> assignRole(SimActor actor, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        return Map.of("assignment", entra.assignRole(String.valueOf(x.getOrDefault("employeeId", "")), String.valueOf(x.getOrDefault("roleName", "")), actor));
    }

    @DeleteMapping("/entra/roles/{id}")
    Map<String, Object> removeRole(SimActor actor, @PathVariable String id) {
        entra.removeRole(id, actor);
        return Map.of("ok", true);
    }

    @GetMapping("/entra/apps")
    Map<String, Object> apps(SimActor actor) {
        return Map.of("apps", entra.listEnterpriseApps());
    }

    @PatchMapping("/entra/apps/{id}")
    Map<String, Object> updateApp(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Boolean> input = new LinkedHashMap<>();
        for (String k : List.of("assignmentRequired", "requireCompliantDevice", "enabled")) {
            if (body(b).get(k) instanceof Boolean v) input.put(k, v);
        }
        if (input.isEmpty()) throw ApiException.badRequest("validation", "Provide assignmentRequired, requireCompliantDevice or enabled (boolean)");
        return Map.of("app", entra.updateEnterpriseApp(id, input, actor));
    }

    @PostMapping("/entra/apps/{id}/assignments")
    Map<String, Object> assignApp(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        return Map.of("assignment", entra.assignApp(id, id(body(b).get("employeeId")), id(body(b).get("groupId")), actor));
    }

    @DeleteMapping("/entra/app-assignments/{id}")
    Map<String, Object> unassignApp(SimActor actor, @PathVariable String id) {
        entra.unassignApp(id, actor);
        return Map.of("ok", true);
    }

    @PatchMapping("/entra/devices/{id}")
    Map<String, Object> device(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        if (!(body(b).get("enabled") instanceof Boolean enabled)) throw ApiException.badRequest("validation", "enabled must be a boolean");
        return Map.of("device", entra.setEntraDeviceEnabled(id, enabled, actor));
    }

    @PostMapping("/entra/what-if")
    Map<String, Object> whatIf(SimActor actor, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        if (id(x.get("employeeId")) == null || id(x.get("appId")) == null) throw ApiException.badRequest("validation", "employeeId and appId are required");
        return Map.of("evaluation", entra.evaluateSignIn(x.get("employeeId").toString(), x.get("appId").toString(), id(x.get("deviceId"))));
    }

    @GetMapping("/file-shares")
    Map<String, Object> fileShares(SimActor actor) {
        return Map.of("shares", shares.listFileShares());
    }

    @GetMapping("/file-shares/{id}/effective-access")
    Map<String, Object> effectiveAccess(SimActor actor, @PathVariable String id, @RequestParam(required = false) String employeeId) {
        if (employeeId == null || employeeId.isEmpty()) throw ApiException.badRequest("validation", "employeeId is required");
        return shares.effectiveAccessView(id, employeeId);
    }
}
