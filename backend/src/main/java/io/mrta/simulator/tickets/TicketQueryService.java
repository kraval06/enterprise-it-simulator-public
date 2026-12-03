package io.mrta.simulator.tickets;

import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.json.Like;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EmployeeReply;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.domain.model.TicketKnowledgeLink;
import io.mrta.simulator.knowledge.KnowledgeArticle;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimOperatorRepository;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of ticketQueueService.ts (the Service Desk queue) and the ticket detail read (GET /api/tickets/[id]). */
@Service
@Transactional(readOnly = true)
public class TicketQueryService {

    static final List<String> PRIORITY_ORDER = List.of("P1", "P2", "P3", "P4");

    private final Db db;
    private final ApiJson json;
    private final SimOperatorRepository operators;
    private final ResolutionValidator validator;
    private final TicketService tickets;
    private final io.mrta.simulator.knowledge.TicketArticleService articles;

    public TicketQueryService(Db db, ApiJson json, SimOperatorRepository operators, ResolutionValidator validator, TicketService tickets,
            io.mrta.simulator.knowledge.TicketArticleService articles) {
        this.articles = articles;
        this.db = db;
        this.json = json;
        this.operators = operators;
        this.validator = validator;
        this.tickets = tickets;
    }

    public static int statusRank(String status) {
        int i = TicketService.STATUS_ORDER.indexOf(status);
        return i == -1 ? TicketService.STATUS_ORDER.size() : i;
    }

    /** Status order, then priority (P1 first), then oldest first (src/lib/ticketOrdering.ts). Stable. */
    public static final Comparator<Ticket> QUEUE_ORDER = Comparator.<Ticket>comparingInt(t -> statusRank(t.getStatus()))
            .thenComparingInt(t -> PRIORITY_ORDER.indexOf(t.getPriority()))
            .thenComparing(t -> t.getCreatedAt().toEpochMilli());

    public record QueueFilters(String q, String status, String priority, String category, String requestingEmployeeId, String assignedTechnicianId, boolean allSessions) {
    }

    private ObjectNode technician(String id) {
        if (id == null) return null;
        SimOperator op = operators.findByEnvironmentIdAndId(Db.env(), id).orElse(null);
        return op == null ? null : json.object().put("id", op.getId()).put("displayName", op.getDisplayName());
    }

    /** The ticket row with {@code assignedTechnician: {id, displayName}} (assignTicket's include). */
    public ObjectNode withTechnician(Ticket t) {
        ObjectNode o = json.row(t);
        o.set("assignedTechnician", technician(t.getAssignedTechnicianId()));
        return o;
    }

    public ArrayNode queue(QueueFilters f) {
        String q = f.q() == null ? null : f.q().strip();
        String status = f.status() == null ? "" : f.status();
        SimulationSession session = f.allSessions() ? null : tickets.activeSession();
        StringBuilder jpql = new StringBuilder("select t from Ticket t left join Employee e on e.environmentId = t.environmentId and e.id = t.requestingEmployeeId"
                + " where t.environmentId = :env");
        List<Object> params = new ArrayList<>();
        if (q != null && !q.isEmpty()) {
            jpql.append(" and (lower(t.number) like :q escape '\\' or lower(t.shortDescription) like :q escape '\\' or lower(t.category) like :q escape '\\'"
                    + " or lower(e.displayName) like :q escape '\\')");
            params.add("q");
            params.add(Like.contains(q));
        }
        switch (status) {
            case "ARCHIVED" -> jpql.append(" and t.archived = true");
            case "ALL" -> jpql.append(" and t.archived = false");
            case "" -> jpql.append(" and t.archived = false and t.status <> 'CLOSED'");
            default -> {
                jpql.append(" and t.archived = false and t.status = :status");
                params.add("status");
                params.add(status);
            }
        }
        if (f.priority() != null) {
            jpql.append(" and t.priority = :priority");
            params.add("priority");
            params.add(f.priority());
        }
        if (f.category() != null) {
            jpql.append(" and t.category = :category");
            params.add("category");
            params.add(f.category());
        }
        if (f.requestingEmployeeId() != null) {
            jpql.append(" and t.requestingEmployeeId = :req");
            params.add("req");
            params.add(f.requestingEmployeeId());
        }
        if ("unassigned".equals(f.assignedTechnicianId())) jpql.append(" and t.assignedTechnicianId is null");
        else if (f.assignedTechnicianId() != null) {
            jpql.append(" and t.assignedTechnicianId = :tech");
            params.add("tech");
            params.add(f.assignedTechnicianId());
        }
        // While a session runs, the queue is that session's tickets (plus pre-session tickets never archived).
        if (session != null) {
            jpql.append(" and (t.sessionId = :sid or t.sessionId is null)");
            params.add("sid");
            params.add(session.getId());
        }
        jpql.append(" order by t.id");
        List<Ticket> rows = new ArrayList<>(db.top(500, jpql.toString(), Ticket.class, params.toArray()));
        rows.sort(QUEUE_ORDER);
        ArrayNode out = json.arrayNode();
        for (Ticket t : rows) {
            ObjectNode o = json.row(t);
            Employee e = t.getRequestingEmployeeId() == null ? null : db.find(Employee.class, t.getRequestingEmployeeId());
            if (e == null) o.putNull("requestingEmployee");
            else {
                ObjectNode re = o.putObject("requestingEmployee").put("id", e.getId()).put("displayName", e.getDisplayName());
                Department d = e.getDepartmentId() == null ? null : db.find(Department.class, e.getDepartmentId());
                if (d == null) re.putNull("department");
                else re.putObject("department").put("name", d.getName());
            }
            o.set("assignedTechnician", technician(t.getAssignedTechnicianId()));
            Device dev = t.getAffectedDeviceId() == null ? null : db.find(Device.class, t.getAffectedDeviceId());
            o.set("affectedDevice", dev == null ? null : json.object().put("id", dev.getId()).put("hostname", dev.getHostname()));
            Asset a = t.getAffectedAssetId() == null ? null : db.find(Asset.class, t.getAffectedAssetId());
            o.set("affectedAsset", a == null ? null : json.object().put("id", a.getId()).put("assetTag", a.getAssetTag()));
            out.add(o);
        }
        return out;
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    /** GET /api/tickets/[id]: the ticket with its people, device, asset, conversation, activity, KB links; null if missing. */
    /** Automatic transitions (and requester replies) since {@code since}, for the desktop's notification poller. */
    public ArrayNode recentLifecycleEvents(Instant since) {
        ArrayNode out = json.arrayNode();
        for (TicketActivity a : db.top(50, "from TicketActivity a where a.environmentId = :env and a.action in ('AUTO_RESOLVED', 'AUTO_REOPENED', 'AUTO_CLOSED', 'EMPLOYEE_REPLIED')"
                + " and a.timestamp > :since order by a.timestamp, a.id", TicketActivity.class, "since", since)) {
            Ticket t = db.find(Ticket.class, a.getTicketId());
            ObjectNode o = out.addObject().put("id", a.getId()).put("action", a.getAction()).put("details", a.getDetails()).put("timestamp", iso(a.getTimestamp()));
            o.set("ticket", t == null ? null : json.object().put("id", t.getId()).put("number", t.getNumber()).put("shortDescription", t.getShortDescription()));
        }
        return out;
    }

    public ObjectNode detail(String id) {
        Ticket t = db.find(Ticket.class, id);
        if (t == null) return null;
        ObjectNode o = json.row(t);
        Employee e = t.getRequestingEmployeeId() == null ? null : db.find(Employee.class, t.getRequestingEmployeeId());
        o.set("requestingEmployee", e == null ? null : json.row(e));
        SimOperator tech = t.getAssignedTechnicianId() == null ? null : operators.findByEnvironmentIdAndId(Db.env(), t.getAssignedTechnicianId()).orElse(null);
        // Never the whole operator row: it carries the password hash.
        o.set("assignedTechnician", tech == null ? null : json.object().put("id", tech.getId()).put("username", tech.getUsername())
                .put("displayName", tech.getDisplayName()).put("role", tech.getRole().name()));
        Device dev = t.getAffectedDeviceId() == null ? null : db.find(Device.class, t.getAffectedDeviceId());
        o.set("affectedDevice", dev == null ? null : json.row(dev));
        Asset a = t.getAffectedAssetId() == null ? null : db.find(Asset.class, t.getAffectedAssetId());
        o.set("affectedAsset", a == null ? null : json.row(a));
        o.set("comments", json.array(db.list("from TicketComment c where c.environmentId = :env and c.ticketId = :t order by c.createdAt, c.id", TicketComment.class,
                "t", id), json::row));
        o.set("activity", json.array(db.list("from TicketActivity a where a.environmentId = :env and a.ticketId = :t order by a.timestamp, a.id", TicketActivity.class,
                "t", id), json::row));
        ArrayNode links = o.putArray("kbLinks");
        for (TicketKnowledgeLink l : db.list("from TicketKnowledgeLink l where l.environmentId = :env and l.ticketId = :t order by l.id", TicketKnowledgeLink.class, "t", id)) {
            ObjectNode lo = json.row(l);
            KnowledgeArticle art = db.find(KnowledgeArticle.class, l.getArticleId());
            lo.set("article", art == null ? null : articles.row(art));
            links.add(lo);
        }
        Ticket linked = t.getLinkedTicketId() == null ? null : db.find(Ticket.class, t.getLinkedTicketId());
        o.set("linkedTicket", linked == null ? null : json.object().put("id", linked.getId()).put("number", linked.getNumber()).put("status", linked.getStatus()));
        ObjectNode out = json.object();
        out.set("ticket", o);
        out.set("resolutionPreview", json.mapper().valueToTree(validator.validateResolution(t.getResolutionCheck())));
        ArrayNode replies = out.putArray("pendingReplies");
        for (EmployeeReply r : db.list("from EmployeeReply r where r.environmentId = :env and r.ticketId = :t and r.status in ('PENDING', 'SENDING') order by r.dueAt, r.id",
                EmployeeReply.class, "t", id)) {
            replies.addObject().put("id", r.getId()).put("kind", r.getKind()).put("dueAt", iso(r.getDueAt()));
        }
        return out;
    }
}
