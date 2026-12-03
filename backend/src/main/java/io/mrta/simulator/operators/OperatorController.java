package io.mrta.simulator.operators;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimRole;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.Supplier;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/operators, /api/operators/[id], [id]/impact, [id]/lifecycle, [id]/password and linkable-employees (admin only). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/operators")
class OperatorController {

    private final OperatorService operators;
    private final SimSessionService sessions;

    OperatorController(OperatorService operators, SimSessionService sessions) {
        this.operators = operators;
        this.sessions = sessions;
    }

    private static String str(JsonNode body, String field) {
        JsonNode v = body == null ? null : body.get(field);
        return v != null && v.isString() ? v.asString() : null;
    }

    /** The legacy `str()`: a non-blank string, trimmed, else absent. */
    private static String trimmed(JsonNode body, String field) {
        String s = str(body, field);
        return s != null && !s.strip().isEmpty() ? s.strip() : null;
    }

    /** Legacy routes answer any service error with this status. */
    private static <T> T as(int status, Supplier<T> call) {
        try {
            return call.get();
        } catch (ApiException e) {
            if (e.status().value() == status) throw e;
            throw ApiException.status(status, e.getMessage());
        }
    }

    @GetMapping
    Map<String, Object> list(SimActor actor) {
        sessions.requireAdmin(actor, "list operators");
        Map<String, Object> titles = new LinkedHashMap<>();
        titles.put("TECHNICIAN", StaffProvisioningService.STAFF_JOB_TITLES.get(SimRole.TECHNICIAN));
        titles.put("ADMIN", StaffProvisioningService.STAFF_JOB_TITLES.get(SimRole.ADMIN));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("operators", operators.listOperators());
        out.put("jobTitles", titles);
        return out;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(SimActor actor, @RequestBody(required = false) JsonNode body) {
        sessions.requireAdmin(actor, "create operator");
        String username = str(body, "username");
        String password = str(body, "password");
        if (username == null || password == null || username.isEmpty() || password.isEmpty()) throw ApiException.status(400, "username and password are required");
        SimRole role = "ADMIN".equals(str(body, "role")) ? SimRole.ADMIN : SimRole.TECHNICIAN;
        var input = new OperatorService.CreateInput(username, password, role, trimmed(body, "firstName"), trimmed(body, "lastName"), trimmed(body, "linkEmployeeId"),
                trimmed(body, "jobTitle"), trimmed(body, "displayName"));
        return Map.of("operator", as(400, () -> operators.createOperator(input, actor)));
    }

    @GetMapping("/linkable-employees")
    Map<String, Object> linkable(SimActor actor) {
        sessions.requireAdmin(actor, "list linkable employees");
        return Map.of("employees", operators.linkableEmployees());
    }

    @PatchMapping("/{id}")
    Map<String, Object> setRole(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode body) {
        sessions.requireAdmin(actor, "change operator role");
        String role = str(body, "role");
        if (!"ADMIN".equals(role) && !"TECHNICIAN".equals(role)) throw ApiException.status(400, "role must be ADMIN or TECHNICIAN");
        return Map.of("operator", as(400, () -> operators.setOperatorRole(id, SimRole.valueOf(role), actor)));
    }

    @DeleteMapping("/{id}")
    Map<String, Object> delete(SimActor actor, @PathVariable String id) {
        sessions.requireAdmin(actor, "delete operator");
        OperatorService.Archived r = as(400, () -> operators.deleteOperator(id, actor));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("returnedTickets", r.returnedTickets());
        out.put("incidents", r.incidents());
        out.put("sessionsEnded", r.sessionsEnded());
        return out;
    }

    @GetMapping("/{id}/impact")
    Map<String, Object> impact(SimActor actor, @PathVariable String id) {
        sessions.requireAdmin(actor, "view deletion impact");
        return as(404, () -> operators.deletionImpact(id));
    }

    @GetMapping("/{id}/lifecycle")
    Map<String, Object> lifecycleImpact(SimActor actor, @PathVariable String id, @RequestParam(required = false) String deleteIdentity) {
        sessions.requireAdmin(actor, "view account lifecycle");
        try {
            return operators.permanentDeletionImpact(id, actor, "1".equals(deleteIdentity));
        } catch (ApiException e) {
            if (e.status().value() == 409) throw ApiException.status(404, e.getMessage());
            throw e;
        }
    }

    @PostMapping("/{id}/lifecycle")
    Map<String, Object> lifecycle(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode body) {
        sessions.requireAdmin(actor, "change account lifecycle");
        String action = str(body, "action");
        if ("disable".equals(action)) return operators.disableAccount(id, actor);
        if ("reactivate".equals(action)) return operators.reactivateAccount(id, actor);
        if ("permanent-delete".equals(action)) {
            JsonNode di = body.get("deleteIdentity");
            JsonNode cu = body.get("confirmUsername");
            String confirm = cu == null || cu.isNull() ? "" : cu.isString() ? cu.asString() : cu.toString();
            return operators.permanentlyDeleteAccount(id, actor, di != null && di.isBoolean() && di.asBoolean(), confirm);
        }
        throw ApiException.status(400, "Unknown action");
    }

    @PostMapping("/{id}/password")
    Map<String, Object> resetPassword(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode body) {
        sessions.requireAdmin(actor, "reset operator password");
        String password = str(body, "password");
        if (password == null || password.isEmpty()) throw ApiException.status(400, "password is required");
        int ended = as(400, () -> operators.resetOperatorPassword(id, password, actor));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("sessionsEnded", ended);
        return out;
    }
}
