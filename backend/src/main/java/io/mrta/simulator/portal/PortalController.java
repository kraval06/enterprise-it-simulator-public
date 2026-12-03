package io.mrta.simulator.portal;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.shares.AccessRequestService;
import io.mrta.simulator.shares.ExplorerService;
import io.mrta.simulator.simidentity.AllowPendingPasswordChange;
import io.mrta.simulator.simidentity.PortalActor;
import io.mrta.simulator.simidentity.SimSessionService;
import io.mrta.simulator.timeline.TimelineStreams;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/** Legacy /api/portal/* (the employee persona). Every route takes a {@link PortalActor} (legacy requireEmployee()). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/portal")
class PortalController {

    private static final List<String> FILE_OPS = List.of("create", "write", "rename", "delete", "copy", "move", "reconnect");

    private final PortalService portal;
    private final AccessRequestService requests;
    private final ExplorerService explorer;
    private final SimSessionService sessions;
    private final TimelineStreams streams;
    private final ObjectMapper mapper;

    PortalController(PortalService portal, AccessRequestService requests, ExplorerService explorer, SimSessionService sessions, TimelineStreams streams,
            ObjectMapper mapper) {
        this.portal = portal;
        this.requests = requests;
        this.explorer = explorer;
        this.sessions = sessions;
        this.streams = streams;
        this.mapper = mapper;
    }

    private static boolean absent(JsonNode v) {
        return v == null || v.isNull() || v.isMissingNode();
    }

    /** String(v ?? ""). */
    private static String str(JsonNode v) {
        if (absent(v)) return "";
        if (v.isString()) return v.asString();
        if (v.isNumber()) return LegacyFormat.jsNumber(v.asDouble());
        if (v.isBoolean()) return String.valueOf(v.asBoolean());
        return v.isArray() ? v.toString().replaceAll("^\\[|\\]$", "").replace("\"", "") : "[object Object]";
    }

    /** A body value used with .trim() / comparisons: only strings count (others would throw or never match in legacy). */
    private static String text(JsonNode v) {
        return v != null && v.isString() ? v.asString() : null;
    }

    private static JsonNode body(JsonNode b) {
        return b != null && b.isObject() ? b : null;
    }

    private static JsonNode get(JsonNode b, String k) {
        return b == null ? null : b.get(k);
    }

    @GetMapping("/me")
    Object me(@AllowPendingPasswordChange PortalActor me) {
        return portal.me(me);
    }

    @PostMapping("/password")
    Map<String, Object> password(@AllowPendingPasswordChange PortalActor me, @RequestBody(required = false) JsonNode raw, HttpServletRequest req) {
        JsonNode b = body(raw);
        Instant revokedAt = portal.changePortalPassword(me.actor(), str(get(b, "currentPassword")), str(get(b, "newPassword")));
        sessions.keepCurrent(io.mrta.simulator.simidentity.HttpSessions.writing(req), revokedAt);
        return Map.of("ok", true);
    }

    @GetMapping("/tickets")
    Map<String, Object> tickets(PortalActor me) {
        return Map.of("tickets", portal.listOwnTickets(me.employee().getId()));
    }

    @PostMapping("/tickets")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(PortalActor me, @RequestBody(required = false) JsonNode raw) {
        JsonNode b = body(raw);
        JsonNode confirm = get(b, "confirmTopic");
        JsonNode device = get(b, "deviceId");
        var in = new PortalService.NewReport(text(get(b, "type")), text(get(b, "shortDescription")), text(get(b, "description")), text(get(b, "category")),
                text(get(b, "urgency")), absent(device) || (device.isString() && device.asString().isEmpty()) ? null : str(device),
                !(confirm != null && confirm.isBoolean() && !confirm.asBoolean()));
        return Map.of("ticket", portal.createPortalTicket(me, in));
    }

    @PostMapping("/tickets/classify")
    Map<String, Object> classify(PortalActor me, @RequestBody(required = false) JsonNode raw) {
        JsonNode b = body(raw);
        return PortalIntakeService.describeClassification(str(get(b, "category")), str(get(b, "shortDescription")), str(get(b, "description")));
    }

    @GetMapping("/tickets/{id}")
    Map<String, Object> ticket(PortalActor me, @PathVariable String id) {
        return Map.of("ticket", portal.getOwnTicket(me.employee().getId(), id));
    }

    @PostMapping("/tickets/{id}/comments")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> comment(PortalActor me, @PathVariable String id, @RequestBody(required = false) JsonNode raw) {
        return Map.of("ticket", portal.addPortalComment(me, id, str(get(body(raw), "body"))));
    }

    @PostMapping("/tickets/{id}/reopen")
    Map<String, Object> reopen(PortalActor me, @PathVariable String id, @RequestBody(required = false) JsonNode raw) {
        return Map.of("ticket", portal.reopenPortalTicket(me, id, str(get(body(raw), "reason"))));
    }

    /** Number(x) || 0. */
    private static long cursor(String raw) {
        if (raw == null || raw.isBlank()) return 0;
        try {
            double d = Double.parseDouble(raw.strip());
            return Double.isFinite(d) ? (long) d : 0;
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    @GetMapping("/tickets/{id}/activity")
    Object activity(PortalActor me, @PathVariable String id, @RequestParam(required = false) String after) {
        return portal.ownTicketTimeline(me.employee().getId(), id, cursor(after));
    }

    /** SSE for the employee's own ticket: ownership checked first and on every poll; the sign-in is re-checked periodically. */
    @GetMapping(value = "/tickets/{id}/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    ResponseEntity<SseEmitter> stream(PortalActor me, @PathVariable String id, @RequestParam(required = false) String after,
            @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId, HttpServletRequest req) {
        String employeeId = me.employee().getId();
        portal.ownTicketTimeline(employeeId, id, Long.MAX_VALUE);
        long start = cursor(lastEventId != null ? lastEventId : after);
        var session = io.mrta.simulator.simidentity.HttpSessions.reading(req);
        SseEmitter emitter = streams.open(me.actor().environmentId(), start, a -> {
            try {
                return portal.ownTicketTimeline(employeeId, id, a);
            } catch (ApiException e) {
                return null;
            }
        }, () -> sessions.currentSigned(session).filter(s -> s.actor().id().equals(me.actor().id())).isPresent());
        return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-cache, no-transform").header("X-Accel-Buffering", "no").body(emitter);
    }

    @GetMapping("/access-requests")
    Map<String, Object> shares(PortalActor me) {
        return Map.of("shares", requests.requestableSharesFor(me.employee().getId()));
    }

    @PostMapping("/access-requests")
    Map<String, Object> request(PortalActor me, @RequestBody(required = false) JsonNode raw) {
        JsonNode b = body(raw);
        JsonNode dd = get(b, "durationDays");
        Double duration = null;
        boolean truthy = !absent(dd) && !(dd.isBoolean() && !dd.asBoolean()) && !(dd.isString() && dd.asString().isEmpty())
                && !(dd.isNumber() && (dd.asDouble() == 0 || Double.isNaN(dd.asDouble())));
        if (truthy) duration = dd.isNumber() ? dd.asDouble() : dd.isBoolean() ? 1.0 : jsNumber(str(dd));
        var r = requests.submitAccessRequest(me.actor(), me.employee(),
                new AccessRequestService.Submission(text(get(b, "justification")), text(get(b, "comments")), text(get(b, "level")), text(get(b, "shareId")), duration));
        Map<String, Object> out = new HashMap<>();
        out.put("ticket", r == null ? null : r.path("ticket").path("number").asString());
        out.put("ticketId", r == null ? null : r.path("ticket").path("id").asString());
        out.put("status", r == null ? null : r.path("status").asString());
        return out;
    }

    /** Number(s) for a string. */
    private static double jsNumber(String s) {
        String t = s.strip();
        if (t.isEmpty()) return 0;
        try {
            if (t.matches("[+-]?(\\d+\\.?\\d*([eE][+-]?\\d+)?|\\.\\d+([eE][+-]?\\d+)?|Infinity)")) return Double.parseDouble(t);
        } catch (NumberFormatException e) {
            return Double.NaN;
        }
        return Double.NaN;
    }

    @GetMapping("/notifications")
    Map<String, Object> notifications(PortalActor me) {
        return Map.of("notifications", portal.notificationsFor(me.employee().getId()));
    }

    @PostMapping("/notifications")
    Map<String, Object> markRead(PortalActor me, @RequestBody(required = false) JsonNode raw) {
        portal.markNotificationRead(str(get(body(raw), "id")), me.employee().getId());
        return Map.of("notifications", portal.notificationsFor(me.employee().getId()));
    }

    /** Requests waiting for this employee's decision as a share owner. */
    @GetMapping("/approvals")
    Map<String, Object> approvals(PortalActor me) {
        return Map.of("approvals", requests.pendingApprovals(me.actor()));
    }

    @PostMapping("/approvals")
    Map<String, Object> decide(PortalActor me, @RequestBody(required = false) JsonNode raw) {
        JsonNode b = body(raw);
        String decision = text(get(b, "decision"));
        if (!"APPROVE".equals(decision) && !"DENY".equals(decision)) throw ApiException.status(400, "decision must be APPROVE or DENY");
        JsonNode note = get(b, "note");
        requests.decideAccessRequest(str(get(b, "requestId")), decision, absent(note) ? null : text(note), me.actor());
        return Map.of("approvals", requests.pendingApprovals(me.actor()));
    }

    /** My Files: the employee's drives and shares, from their own computer (what Windows would show, not the cause). */
    @GetMapping("/files")
    Object files(PortalActor me, @RequestParam(required = false) String path, @RequestParam(required = false) String file) {
        var who = explorer.identityForEmployee(me.employee().getId());
        if (file != null && !file.isEmpty()) return Map.of("file", explorer.open(who, file));
        if (path != null && !path.isEmpty()) return Map.of("listing", explorer.browse(who, path));
        return explorer.thisPc(who, false);
    }

    @PostMapping("/files")
    Object fileAction(PortalActor me, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> body = b == null ? Map.of() : b;
        if (!FILE_OPS.contains(body.get("op"))) throw ApiException.forbidden("Not available from the portal.");
        Map<String, Object> out = explorer.action(explorer.identityForEmployee(me.employee().getId()), body, me.actor());
        return out == null ? new LinkedHashMap<>() : out;
    }
}
