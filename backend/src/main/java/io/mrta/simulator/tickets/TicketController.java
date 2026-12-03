package io.mrta.simulator.tickets;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/tickets and /api/tickets/[id]. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/tickets")
class TicketController {

    private static final List<String> REQUIRED = List.of("type", "shortDescription", "description", "category", "priority", "impact", "urgency", "requestingEmployeeId");

    private final TicketService tickets;
    private final TicketQueryService queries;
    private final io.mrta.simulator.knowledge.TicketArticleService articles;
    private final io.mrta.simulator.conversations.ConversationService conversations;

    TicketController(TicketService tickets, TicketQueryService queries, io.mrta.simulator.knowledge.TicketArticleService articles,
            io.mrta.simulator.conversations.ConversationService conversations) {
        this.conversations = conversations;
        this.tickets = tickets;
        this.queries = queries;
        this.articles = articles;
    }

    private static Map<String, Object> m(Object... kv) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) out.put((String) kv[i], kv[i + 1]);
        return out;
    }

    private static boolean truthy(Object o) {
        return o != null && !Boolean.FALSE.equals(o) && !"".equals(o) && !(o instanceof Number n && n.doubleValue() == 0);
    }

    private static String str(Map<String, Object> b, String k) {
        Object v = b.get(k);
        return v == null ? null : String.valueOf(v);
    }

    private static String blankToNull(String s) {
        return s == null || s.isEmpty() ? null : s;
    }

    @GetMapping
    Map<String, Object> queue(SimActor actor, @RequestParam(required = false) String q, @RequestParam(required = false) String status,
            @RequestParam(required = false) String priority, @RequestParam(required = false) String category,
            @RequestParam(required = false) String requestingEmployeeId, @RequestParam(required = false) String assignedTechnicianId,
            @RequestParam(required = false) String session) {
        return m("tickets", queries.queue(new TicketQueryService.QueueFilters(q, status, blankToNull(priority), blankToNull(category), blankToNull(requestingEmployeeId),
                blankToNull(assignedTechnicianId), "all".equals(session))));
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(SimActor actor, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = b == null ? Map.of() : b;
        for (String f : REQUIRED) if (!truthy(x.get(f))) throw ApiException.status(400, f + " is required");
        String check = str(x, "resolutionCheck");
        if (truthy(x.get("resolutionCheck")) && !ResolutionValidator.isSupportedCheck(check)) throw ApiException.status(400, "resolutionCheck is not a supported check");
        Object sla = x.get("slaHours");
        var session = tickets.activeSession();
        var t = tickets.createTicket(new TicketService.NewTicket(str(x, "type"), str(x, "shortDescription"), str(x, "description"), str(x, "category"),
                str(x, "subcategory"), str(x, "priority"), str(x, "impact"), str(x, "urgency"), str(x, "requestingEmployeeId"), str(x, "affectedDeviceId"),
                str(x, "affectedAssetId"), str(x, "location"), check, sla instanceof Number n ? n.doubleValue() : 24, null, session == null ? null : session.getId()), actor);
        return m("ticket", t);
    }

    @GetMapping("/{id}")
    Object detail(SimActor actor, @PathVariable String id) {
        var d = queries.detail(id);
        if (d == null) throw ApiException.status(404, "Ticket not found");
        return d;
    }

    /** { assignedTechnicianId } or { status, resolution | resolutionNotes }. Every failure is a 400 (as in legacy). */
    @PatchMapping("/{id}")
    Map<String, Object> update(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = b == null ? Map.of() : b;
        try {
            if (x.containsKey("assignedTechnicianId")) return m("ticket", queries.withTechnician(tickets.assignTicket(id, str(x, "assignedTechnicianId"), actor)));
            if (truthy(x.get("status"))) {
                Object resolution = x.get("resolution") != null ? x.get("resolution") : x.get("resolutionNotes");
                return m("ticket", tickets.changeStatus(id, str(x, "status"), actor, resolution));
            }
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
        throw ApiException.status(400, "No recognized update fields provided");
    }

    /** Automatic resolve/reopen/close transitions since {@code since} (default: the last 10 seconds). */
    @GetMapping("/events")
    Map<String, Object> events(SimActor actor, @RequestParam(required = false) String since) {
        java.time.Instant from;
        if (since == null || since.isEmpty()) from = java.time.Instant.now().minusSeconds(10);
        else {
            try {
                from = java.time.Instant.parse(since);
            } catch (java.time.format.DateTimeParseException e) {
                throw ApiException.status(400, "Invalid since");
            }
        }
        return m("now", io.mrta.simulator.common.json.JsonConfig.JS_ISO.format(java.time.Instant.now()), "events", queries.recentLifecycleEvents(from));
    }

    /** INTERNAL = work note. CUSTOMER = a message to the requester, who replies on their own (scheduled server-side). */
    @PostMapping("/{id}/comments")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> comment(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = b == null ? Map.of() : b;
        if (!truthy(x.get("body"))) throw ApiException.status(400, "body is required");
        if ("CUSTOMER".equals(x.get("visibility"))) {
            var r = conversations.sendMessageToRequester(id, String.valueOf(x.get("body")), actor, Boolean.TRUE.equals(x.get("awaitReply")), java.time.Instant.now(), Math::random);
            Map<String, Object> out = new java.util.LinkedHashMap<>();
            out.put("comment", r.comment());
            out.put("replyExpected", r.reply() != null);
            out.put("noReplyReason", r.noReplyReason());
            return out;
        }
        tickets.ticket(id);
        return m("comment", tickets.addComment(id, "TECHNICIAN", actor.displayName(), str(x, "body"), "INTERNAL", actor));
    }

    @PostMapping("/{id}/kb-links")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> link(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = b == null ? Map.of() : b;
        if (!truthy(x.get("articleId"))) throw ApiException.status(400, "articleId is required");
        return m("link", articles.link(id, str(x, "articleId"), actor));
    }

    @org.springframework.web.bind.annotation.DeleteMapping("/{id}/kb-links")
    Map<String, Object> unlink(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = b == null ? Map.of() : b;
        if (!truthy(x.get("articleId"))) throw ApiException.status(400, "articleId is required");
        articles.unlink(id, str(x, "articleId"), actor);
        return m("ok", true);
    }

    @PostMapping("/{id}/convert-to-article")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> convert(SimActor actor, @PathVariable String id) {
        return m("article", articles.row(articles.convertTicketToDraftArticle(id, actor)));
    }
}
