package io.mrta.simulator.shares;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/file-servers, /api/file-servers/[name], POST /api/file-shares and /api/file-shares/[id] (File Server Manager). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class FileServerController {

    private final FileServerAdminService admin;
    private final SimSessionService sessions;
    private final ApiJson json;

    FileServerController(FileServerAdminService admin, SimSessionService sessions, ApiJson json) {
        this.admin = admin;
        this.sessions = sessions;
        this.json = json;
    }

    private static JsonNode field(JsonNode body, String name) {
        JsonNode v = body == null ? null : body.get(name);
        return v == null || v.isMissingNode() ? null : v;
    }

    /** JavaScript String(v ?? ""). */
    static String jsString(JsonNode v) {
        if (v == null || v.isNull()) return "";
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

    /** JavaScript Number(v) for a present JSON value (undefined → NaN). */
    static double jsNumber(JsonNode v) {
        if (v == null) return Double.NaN;
        if (v.isNull()) return 0;
        if (v.isNumber()) return v.asDouble();
        if (v.isBoolean()) return v.asBoolean() ? 1 : 0;
        if (v.isString()) {
            String s = v.asString().strip();
            if (s.isEmpty()) return 0;
            try {
                if (s.matches("[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?")) return Double.parseDouble(s);
                if (s.matches("0[xX][0-9a-fA-F]+")) return Long.parseLong(s.substring(2), 16);
                if (s.equals("Infinity") || s.equals("+Infinity")) return Double.POSITIVE_INFINITY;
                if (s.equals("-Infinity")) return Double.NEGATIVE_INFINITY;
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
            return Double.NaN;
        }
        return Double.NaN;
    }

    private static boolean truthy(JsonNode v) {
        if (v == null || v.isNull()) return false;
        if (v.isBoolean()) return v.asBoolean();
        if (v.isNumber()) return v.asDouble() != 0 && !Double.isNaN(v.asDouble());
        if (v.isString()) return !v.asString().isEmpty();
        return true;
    }

    /** access: null, "" or absent → remove the entry; anything else → String(v). */
    private static String access(JsonNode v) {
        if (v == null || v.isNull() || (v.isString() && v.asString().isEmpty())) return null;
        return jsString(v);
    }

    @GetMapping("/file-servers")
    Map<String, Object> servers(SimActor actor) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("servers", admin.fileServers());
        out.put("groups", admin.securityGroupsForPicker());
        out.put("dns", admin.dnsRecords());
        return out;
    }

    @GetMapping("/file-servers/{name}")
    Map<String, Object> server(SimActor actor, @PathVariable String name) {
        return admin.serverDetail(name);
    }

    /** { action: "capacity", capacityGB } | { action: "cleanup" } | { action: "dns", ip } | { action: "power-on" } */
    @PostMapping("/file-servers/{name}")
    Map<String, Object> serverAction(SimActor actor, @PathVariable String name, @RequestBody(required = false) JsonNode b) {
        JsonNode a = field(b, "action");
        String action = a != null && a.isString() ? a.asString() : null;
        if ("capacity".equals(action)) {
            admin.setVolumeCapacity(name, jsNumber(field(b, "capacityGB")), actor);
        } else if ("cleanup".equals(action)) {
            admin.cleanupVolume(name, actor);
        } else if ("dns".equals(action) || "power-on".equals(action)) {
            String rid = admin.resourceIdNamed(name);
            if (rid == null) throw ApiException.status(404, "Server not found");
            if ("dns".equals(action)) admin.setDnsRecord(rid, jsString(field(b, "ip")), actor);
            else admin.startServer(rid, actor);
        } else {
            throw ApiException.status(400, "Unknown action");
        }
        return Map.of("ok", true);
    }

    /** New share (administrators). */
    @PostMapping("/file-shares")
    Map<String, Object> createShare(SimActor actor, @RequestBody(required = false) JsonNode b) {
        sessions.requireAdmin(actor, "create file share");
        JsonNode q = field(b, "quotaMB");
        Double quota = q == null || q.isNull() || (q.isString() && q.asString().isEmpty()) ? null : jsNumber(q);
        JsonNode desc = field(b, "description");
        JsonNode local = field(b, "localPath");
        JsonNode owner = field(b, "ownerEmployeeId");
        var input = new FileServerAdminService.NewShare(jsString(field(b, "server")), jsString(field(b, "name")), desc != null && desc.isString() ? desc.asString() : null,
                local != null && local.isString() ? local.asString() : null, truthy(owner) ? jsString(owner) : null, quota);
        return Map.of("share", json.row(admin.createShare(input, actor)));
    }

    @GetMapping("/file-shares/{id}")
    Map<String, Object> share(SimActor actor, @PathVariable String id) {
        return admin.shareDetail(id);
    }

    /** Renaming, disabling and changing settings is for administrators; permission changes are help desk work. */
    @PatchMapping("/file-shares/{id}")
    Map<String, Object> patchShare(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode b) {
        JsonNode a = field(b, "action");
        String action = a != null && a.isString() ? a.asString() : "";
        String type = "DENY".equals(jsonText(field(b, "type"))) ? "DENY" : "ALLOW";
        switch (action) {
            case "rename" -> {
                String name = jsString(field(b, "name"));
                sessions.requireAdmin(actor, "rename file share");
                admin.renameShare(id, name, actor);
            }
            case "update" -> {
                JsonNode q = field(b, "quotaMB");
                Double quota = q == null || q.isNull() || (q.isString() && q.asString().isEmpty()) ? null : jsNumber(q);
                JsonNode owner = field(b, "ownerEmployeeId");
                JsonNode enabled = field(b, "enabled");
                JsonNode desc = field(b, "description");
                JsonNode local = field(b, "localPath");
                var update = new FileServerAdminService.ShareUpdate(desc != null && desc.isString() ? desc.asString() : null,
                        local != null && local.isString() ? local.asString() : null, owner != null, truthy(owner) ? jsString(owner) : null, q != null, quota,
                        enabled != null && enabled.isBoolean() ? enabled.asBoolean() : null);
                sessions.requireAdmin(actor, "update file share");
                admin.updateShare(id, update, actor);
            }
            case "share-permission" -> admin.setSharePermission(id, jsString(field(b, "groupId")), access(field(b, "access")), actor);
            case "ntfs-permission" -> admin.setNtfsPermission(id, jsString(field(b, "groupId")), access(field(b, "access")), type, actor);
            case "folder-permission" -> admin.setFolderPermission(jsString(field(b, "itemId")), jsString(field(b, "groupId")), access(field(b, "access")), type, actor);
            case "inheritance" -> {
                JsonNode copy = field(b, "copy");
                admin.setFolderInheritance(jsString(field(b, "itemId")), truthy(field(b, "inherit")), !(copy != null && copy.isBoolean() && !copy.asBoolean()), actor);
            }
            default -> throw ApiException.status(400, "Unknown action");
        }
        return admin.shareDetail(id);
    }

    private static String jsonText(JsonNode v) {
        return v != null && v.isString() ? v.asString() : null;
    }
}
