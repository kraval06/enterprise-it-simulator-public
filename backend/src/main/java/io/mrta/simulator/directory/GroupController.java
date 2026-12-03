package io.mrta.simulator.directory;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/groups/**. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/groups")
class GroupController {

    private final GroupService groups;
    private final SimSessionService sessions;

    GroupController(GroupService groups, SimSessionService sessions) {
        this.groups = groups;
        this.sessions = sessions;
    }

    private static String str(Map<String, Object> body, String key) {
        Object v = body == null ? null : body.get(key);
        return v == null ? null : v.toString();
    }

    @GetMapping
    Map<String, Object> list(SimActor actor) {
        return groups.list();
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(SimActor actor, @RequestBody(required = false) Map<String, Object> body) {
        String name = str(body, "name");
        if (name == null || name.isEmpty()) {
            throw ApiException.badRequest("validation", "name is required");
        }
        String type = "DISTRIBUTION".equals(str(body, "type")) ? "DISTRIBUTION" : "SECURITY";
        return Map.of("group", groups.create(name, type, str(body, "description"), actor));
    }

    @GetMapping("/{id}")
    Map<String, Object> get(SimActor actor, @PathVariable String id) {
        return groups.get(id);
    }

    @DeleteMapping("/{id}")
    Map<String, Object> delete(SimActor actor, @PathVariable String id) {
        sessions.requireAdmin(actor, "delete group");
        groups.delete(id, actor);
        return Map.of("ok", true);
    }

    @PostMapping("/{id}/members")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> addMember(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> body) {
        String employeeId = str(body, "employeeId");
        if (employeeId == null || employeeId.isEmpty()) {
            throw ApiException.badRequest("validation", "employeeId is required");
        }
        return Map.of("membership", groups.addMember(id, employeeId, actor));
    }

    @DeleteMapping("/{id}/members")
    Map<String, Object> removeMember(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> body) {
        String employeeId = str(body, "employeeId");
        if (employeeId == null || employeeId.isEmpty()) {
            throw ApiException.badRequest("validation", "employeeId is required");
        }
        groups.removeMember(id, employeeId, actor);
        return Map.of("ok", true);
    }

    /** { childGroupId, action: "add" | "remove" }. */
    @PostMapping("/{id}/nested")
    Map<String, Object> nested(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> body) {
        String child = str(body, "childGroupId");
        if ("remove".equals(str(body, "action"))) {
            groups.removeNested(id, child == null ? "" : child, actor);
        } else {
            groups.addNested(id, child == null ? "" : child, actor);
        }
        return Map.of("ok", true);
    }
}
