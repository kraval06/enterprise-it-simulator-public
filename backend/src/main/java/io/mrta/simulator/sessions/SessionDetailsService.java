package io.mrta.simulator.sessions;

import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.HintReveal;
import io.mrta.simulator.domain.model.ResolutionAttempt;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.simaudit.AuditEvent;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of sessionDetailsService.getSessionDetails, the End Session "detailed results": the session statistics plus,
 * per ticket, its recorded history clipped at the session's end (activity, notes, resolution attempts, hint reveals),
 * and every administrative action taken while the session ran.
 */
@Service
public class SessionDetailsService {

    private static final Map<String, String> TONE = Map.of("AUTO_RESOLVED", "good", "AUTO_CLOSED", "good", "RESOLUTION_VERIFIED", "good", "AUTO_REOPENED", "bad",
            "HINT_REVEALED", "info");

    private final Db db;
    private final SimulationService simulation;
    private final Catalogs catalogs;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;

    public SessionDetailsService(Db db, SimulationService simulation, Catalogs catalogs, ObjectMapper mapper, PlatformTransactionManager txm) {
        this.db = db;
        this.simulation = simulation;
        this.catalogs = catalogs;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
    }

    private static String iso(Instant i) {
        return i == null ? null : JsonConfig.JS_ISO.format(i);
    }

    private String scenarioTitle(String scenarioId) {
        if (scenarioId == null) return null;
        for (JsonNode s : catalogs.current().path("scenarios")) if (s.path("id").asString().equals(scenarioId)) return s.path("title").asString();
        return null;
    }

    private record Event(String at, String kind, String actor, String title, String detail, String tone) {
    }

    /** 404 (via SimulationService.results) when the session doesn't exist. */
    public ObjectNode details(String sessionId) {
        ObjectNode stats = simulation.results(sessionId);
        return tx.execute(x -> {
            SimulationSession session = db.require(SimulationSession.class, sessionId, "Session");
            Instant end = session.getEndedAt() != null ? session.getEndedAt() : Instant.now();
            List<Ticket> tickets = db.list("from Ticket t where t.environmentId = :env and t.sessionId = :s order by t.createdAt, t.id", Ticket.class, "s", sessionId);
            Map<String, JsonNode> outcomeById = new HashMap<>();
            for (JsonNode o : stats.path("tickets")) outcomeById.put(o.path("id").asString(), o);

            ArrayNode details = mapper.createArrayNode();
            for (Ticket t : tickets) {
                List<TicketActivity> activity = db.list("from TicketActivity a where a.environmentId = :env and a.ticketId = :t and a.timestamp <= :end order by a.timestamp, a.id",
                        TicketActivity.class, "t", t.getId(), "end", end);
                List<TicketComment> comments = db.list("from TicketComment c where c.environmentId = :env and c.ticketId = :t and c.createdAt <= :end order by c.createdAt, c.id",
                        TicketComment.class, "t", t.getId(), "end", end);
                List<ResolutionAttempt> attempts = db.list("from ResolutionAttempt r where r.environmentId = :env and r.ticketId = :t and r.createdAt <= :end order by r.createdAt, r.id",
                        ResolutionAttempt.class, "t", t.getId(), "end", end);
                List<HintReveal> hints = db.list("from HintReveal h where h.environmentId = :env and h.ticketId = :t and h.revealedAt <= :end order by h.revealedAt, h.id",
                        HintReveal.class, "t", t.getId(), "end", end);

                ObjectNode out;
                JsonNode known = outcomeById.get(t.getId());
                if (known != null) out = (ObjectNode) known.deepCopy();
                else {
                    out = mapper.createObjectNode();
                    out.put("id", t.getId());
                    out.put("number", t.getNumber());
                    out.put("shortDescription", t.getShortDescription());
                    String title = scenarioTitle(t.getScenarioId());
                    out.put("scenario", title != null ? title : t.getCategory());
                    out.put("tier", t.getDifficulty());
                    out.put("priority", t.getPriority());
                    out.put("status", t.getStatus());
                    out.put("createdAt", iso(t.getCreatedAt()));
                    out.putNull("resolvedAt");
                    out.putNull("resolutionMs");
                    out.putNull("firstResponseMs");
                    ArrayNode lv = out.putArray("hintLevels");
                    hints.forEach(h -> lv.add(h.getLevel()));
                    out.put("failedAttempts", attempts.stream().filter(a -> !a.isSuccess() && !a.isAutomatic()).count());
                    out.put("reopenCount", t.getReopenCount());
                    out.put("sla", "pending");
                }

                List<Event> timeline = new ArrayList<>();
                for (TicketActivity a : activity) {
                    if (a.getAction().equals("HINT_REVEALED") || a.getAction().equals("RESOLUTION_VERIFIED")) continue;
                    timeline.add(new Event(iso(a.getTimestamp()), "activity", a.getActor(), a.getAction().replace("_", " ").toLowerCase(Locale.ROOT), a.getDetails(),
                            TONE.getOrDefault(a.getAction(), "neutral")));
                }
                for (TicketComment c : comments)
                    timeline.add(new Event(iso(c.getCreatedAt()), "note", c.getAuthorName(),
                            "EMPLOYEE".equals(c.getAuthorType()) ? "employee message" : "SYSTEM".equals(c.getAuthorType()) ? "system work note" : "work note", c.getBody(), "neutral"));
                for (ResolutionAttempt r : attempts)
                    timeline.add(new Event(iso(r.getCreatedAt()), "attempt", r.getActorName(),
                            (r.isAutomatic() ? "automatic" : "manual") + " resolution " + (r.isSuccess() ? "verified" : "rejected"), r.getReason(), r.isSuccess() ? "good" : "bad"));
                for (HintReveal h : hints)
                    timeline.add(new Event(iso(h.getRevealedAt()), "hint", h.getOperatorName(), "hint level " + h.getLevel() + " revealed", null, "info"));
                timeline.sort(Comparator.comparing(Event::at)); // stable, as Array.prototype.sort

                out.put("category", t.getCategory());
                out.put("requester", db.first("select e.displayName from Employee e where e.environmentId = :env and e.id = :id", String.class, "id", t.getRequestingEmployeeId())
                        .orElse(null));
                out.put("device", t.getAffectedDeviceId() == null ? null
                        : db.first("select d.hostname from Device d where d.environmentId = :env and d.id = :id", String.class, "id", t.getAffectedDeviceId()).orElse(null));
                out.put("slaDeadline", iso(t.getSlaDeadline()));
                out.put("closedAt", t.getClosedAt() != null && !t.getClosedAt().isAfter(end) ? iso(t.getClosedAt()) : null);
                out.put("archived", t.isArchived());
                out.put("resolutionCheck", t.getResolutionCheck());
                out.put("automaticResolutions", attempts.stream().filter(a -> a.isAutomatic() && a.isSuccess()).count());
                ArrayNode tl = out.putArray("timeline");
                for (Event e : timeline)
                    tl.addObject().put("at", e.at()).put("kind", e.kind()).put("actor", e.actor()).put("title", e.title()).put("detail", e.detail()).put("tone", e.tone());
                details.add(out);
            }

            // Administrative actions: everything audited while it ran, except by system pseudo-operators. Like Prisma's
            // notIn, a row with no actor is left out (unless there are no system operators at all).
            List<String> system = db.list("select o.id from SimOperator o where o.environmentId = :env and o.system = true", String.class);
            List<AuditEvent> audits = system.isEmpty()
                    ? db.list("from AuditEvent a where a.environmentId = :env and a.timestamp >= :from and a.timestamp <= :end order by a.timestamp, a.id", AuditEvent.class, "from",
                            session.getStartedAt(), "end", end)
                    : db.list("from AuditEvent a where a.environmentId = :env and a.timestamp >= :from and a.timestamp <= :end and a.actorId not in :sys order by a.timestamp, a.id",
                            AuditEvent.class, "from", session.getStartedAt(), "end", end, "sys", system);
            ArrayNode adminActions = mapper.createArrayNode();
            Map<String, int[]> counts = new LinkedHashMap<>();
            for (AuditEvent a : audits) {
                if (SessionStatsService.NON_ACTION_AUDITS.contains(a.getAction())) continue;
                adminActions.addObject().put("id", a.getId()).put("at", iso(a.getTimestamp())).put("actor", a.getActorName()).put("action", a.getAction())
                        .put("targetType", a.getTargetType()).put("details", a.getDetails()).put("success", a.isSuccess());
                int[] c = counts.computeIfAbsent(a.getAction(), k -> new int[2]);
                c[0]++;
                if (!a.isSuccess()) c[1]++;
            }
            List<Map.Entry<String, int[]>> sorted = new ArrayList<>(counts.entrySet());
            sorted.sort((p, q) -> q.getValue()[0] - p.getValue()[0]);
            ArrayNode actionCounts = mapper.createArrayNode();
            for (var e : sorted) actionCounts.addObject().put("action", e.getKey()).put("count", e.getValue()[0]).put("failed", e.getValue()[1]);

            ArrayNode sla = mapper.createArrayNode();
            for (String p : List.of("P1", "P2", "P3", "P4")) {
                int met = 0, breached = 0, pending = 0;
                for (JsonNode o : stats.path("tickets")) {
                    if (!p.equals(o.path("priority").asString())) continue;
                    switch (o.path("sla").asString()) {
                        case "met" -> met++;
                        case "breached" -> breached++;
                        case "pending" -> pending++;
                        default -> {
                        }
                    }
                }
                sla.addObject().put("priority", p).put("met", met).put("breached", breached).put("pending", pending);
            }

            ObjectNode result = mapper.createObjectNode();
            result.set("stats", stats);
            result.set("tickets", details);
            result.set("adminActions", adminActions);
            result.set("actionCounts", actionCounts);
            result.set("slaByPriority", sla);
            return result;
        });
    }
}
