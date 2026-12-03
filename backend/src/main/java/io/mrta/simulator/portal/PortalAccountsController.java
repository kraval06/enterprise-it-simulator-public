package io.mrta.simulator.portal;

import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/admin/portal-accounts and /api/admin/portal-accounts/[id] (administrators). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/admin/portal-accounts")
class PortalAccountsController {

    private final PortalService portal;
    private final SimSessionService sessions;

    PortalAccountsController(PortalService portal, SimSessionService sessions) {
        this.portal = portal;
        this.sessions = sessions;
    }

    /** String(v ?? ""). */
    private static String str(JsonNode b, String k) {
        JsonNode v = b == null || !b.isObject() ? null : b.get(k);
        if (v == null || v.isNull() || v.isMissingNode()) return "";
        if (v.isString()) return v.asString();
        if (v.isNumber()) return LegacyFormat.jsNumber(v.asDouble());
        if (v.isBoolean()) return String.valueOf(v.asBoolean());
        return v.isArray() ? v.toString() : "[object Object]";
    }

    @GetMapping
    Map<String, Object> list(SimActor actor) {
        sessions.requireAdmin(actor, "portal accounts");
        return Map.of("accounts", portal.listPortalAccounts());
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(SimActor actor, @RequestBody(required = false) JsonNode b) {
        sessions.requireAdmin(actor, "portal accounts");
        return Map.of("account", portal.createPortalAccount(str(b, "employeeId"), str(b, "password"), actor));
    }

    /** { password }: a temporary password the employee must change at next sign-in. */
    @PatchMapping("/{id}")
    Map<String, Object> reset(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        sessions.requireAdmin(actor, "portal accounts");
        portal.resetPortalPassword(id, str(b, "password"), actor);
        return Map.of("ok", true);
    }

    @DeleteMapping("/{id}")
    Map<String, Object> delete(SimActor actor, @PathVariable String id) {
        sessions.requireAdmin(actor, "portal accounts");
        portal.deletePortalAccount(id, actor);
        return Map.of("ok", true);
    }
}
