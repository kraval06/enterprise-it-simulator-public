package io.mrta.simulator.conversations;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.conversations.ReplyEngine.Reply;
import io.mrta.simulator.conversations.SituationService.Situation;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EmployeeReply;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.domain.model.TicketGeneratorState;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.sessions.Workload;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.SystemOperators;
import io.mrta.simulator.tickets.TicketService;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.DoubleSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;

/**
 * Port of employeeConversationService.ts + employeeChat/generator.ts. A technician's public message schedules an
 * EmployeeReply row with a persisted due time; {@link #processEmployeeReplies} (heartbeat) claims due rows
 * conditionally and posts the reply. Replies only report state: the lifecycle sweep still decides Resolved/Closed.
 */
@Service
public class ConversationService {

    private static final Logger log = LoggerFactory.getLogger(ConversationService.class);
    static final List<String> OPEN_STATUSES = List.of("NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED");

    private final Db db;
    private final TicketService tickets;
    private final ScenarioEngine engine;
    private final SituationService situations;
    private final DeviceService devices;
    private final SystemOperators systemOperators;
    private final SimAuditService audit;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;

    public ConversationService(Db db, TicketService tickets, ScenarioEngine engine, SituationService situations, DeviceService devices, SystemOperators systemOperators,
            SimAuditService audit, ObjectMapper mapper, PlatformTransactionManager txm) {
        this.db = db;
        this.tickets = tickets;
        this.engine = engine;
        this.situations = situations;
        this.devices = devices;
        this.systemOperators = systemOperators;
        this.audit = audit;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
        this.tx.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRED);
    }

    public record SendResult(TicketComment comment, EmployeeReply reply, String noReplyReason) {
    }

    /** Why this ticket's requester won't answer automatically (null = they will). Call inside a transaction. */
    String noReplyReason(String ticketId) {
        Ticket t = db.find(Ticket.class, ticketId);
        if (t.isArchived()) return "the ticket is archived";
        if ("CLOSED".equals(t.getStatus())) return "the ticket is closed";
        SimulationSession session = t.getSessionId() == null ? null : db.find(SimulationSession.class, t.getSessionId());
        if (session != null && "ENDED".equals(session.getStatus())) return "the simulation session has ended";
        if (db.count("select count(o) from SimOperator o where o.environmentId = :env and o.employeeId = :e", "e", t.getRequestingEmployeeId()) > 0) {
            return "the requester answers through the self-service portal";
        }
        if (engine.excludedRequesterIds(t.getSessionId()).contains(t.getRequestingEmployeeId())) return "the requester is the technician working this session";
        return null;
    }

    double delaySecondsFor(String ticketId, DoubleSupplier rand) {
        Ticket t = db.find(Ticket.class, ticketId);
        SimulationSession session = t.getSessionId() == null ? null : db.find(SimulationSession.class, t.getSessionId());
        String difficulty = session != null && session.getDifficulty() != null ? session.getDifficulty() : t.getDifficulty() != null ? t.getDifficulty() : "MEDIUM";
        TicketGeneratorState state = db.first("from TicketGeneratorState s where s.environmentId = :env order by s.id", TicketGeneratorState.class).orElse(null);
        Workload.Settings settings = Workload.resolve(state != null ? state.getWorkloadConfigJson() : null).get(difficulty);
        double[] range = settings != null ? settings.replyDelaySec() : new double[] {5, 20};
        Employee e = db.find(Employee.class, t.getRequestingEmployeeId());
        Department d = e.getDepartmentId() == null ? null : db.find(Department.class, e.getDepartmentId());
        Persona persona = Persona.of(e.getId(), e.getFirstName(), e.getJobTitle(), d != null ? d.getName() : null);
        double raw = (range[0] + rand.getAsDouble() * (range[1] - range[0])) * persona.speedFactor();
        return Math.min(range[1], Math.max(range[0], raw));
    }

    /** Idempotent through the unique pending key: an existing pending reply simply stays. */
    EmployeeReply schedule(String ticketId, String kind, Instant dueAt, String contextJson) {
        String pendingKey = ticketId + ":" + kind;
        var existing = db.first("from EmployeeReply r where r.environmentId = :env and r.pendingKey = :k", EmployeeReply.class, "k", pendingKey);
        if (existing.isPresent()) return existing.get();
        db.em().createNativeQuery("insert into employee_reply (environment_id, id, ticket_id, kind, pending_key, status, due_at, context_json, created_at, updated_at) "
                + "values (?1, ?2, ?3, ?4, ?5, 'PENDING', ?6, ?7, now(), now()) on conflict (environment_id, pending_key) do nothing")
                .setParameter(1, Db.env()).setParameter(2, Ids.newId()).setParameter(3, ticketId).setParameter(4, kind).setParameter(5, pendingKey).setParameter(6, dueAt)
                .setParameter(7, contextJson).executeUpdate();
        return db.first("from EmployeeReply r where r.environmentId = :env and r.pendingKey = :k", EmployeeReply.class, "k", pendingKey).orElseThrow();
    }

    /** The technician writes to the requester (customer-visible); with awaitReply an actionable ticket moves to Pending User. */
    public SendResult sendMessageToRequester(String ticketId, String body, SimActor actor, boolean awaitReply, Instant now, DoubleSupplier rand) {
        String text = body.strip();
        if (text.isEmpty()) throw ApiException.status(400, "Write a message first.");
        if (text.length() > 4000) throw ApiException.status(400, "Messages are limited to 4000 characters.");
        return tx.execute(x -> {
            Ticket ticket = tickets.ticket(ticketId);
            if (ticket.isArchived()) throw ApiException.status(400, "Archived tickets are read-only.");
            String status = ticket.getStatus();
            TicketComment comment = tickets.addComment(ticketId, "TECHNICIAN", actor.displayName(), text, "CUSTOMER", actor);
            String reason = noReplyReason(ticketId);
            EmployeeReply reply = null;
            if (reason == null) {
                double delay = delaySecondsFor(ticketId, rand);
                reply = schedule(ticketId, "ANSWER", now.plusMillis(Math.round(delay * 1000)), null);
                if (awaitReply && OPEN_STATUSES.contains(status)) {
                    tickets.changeStatus(ticketId, "PENDING_USER", actor, null);
                    tickets.addActivity(ticketId, actor.displayName(), "AWAITING_REQUESTER", "Waiting for the requester's reply");
                }
            }
            return new SendResult(comment, reply, reason);
        });
    }

    /** A ReentrantLock, not synchronized: on Java 21 a virtual thread that blocks inside synchronized (here: waiting for a
     * transaction slot, then JDBC) pins its carrier, and a few pinned waiters stall every request (ConcurrentTraineesIT). */
    private final ReentrantLock chain = new ReentrantLock();

    /** Posts every due reply in the current environment. Each row is claimed conditionally, so it is sent at most once. */
    public int processEmployeeReplies(Instant now, DoubleSupplier rand) {
        chain.lock();
        try {
            List<EmployeeReply> due = tx.execute(x -> db.top(25, "from EmployeeReply r where r.environmentId = :env and r.status = 'PENDING' and r.dueAt <= :now order by r.dueAt, r.id",
                    EmployeeReply.class, "now", now));
            int sent = 0;
            for (EmployeeReply r : due) {
                String id = r.getId();
                String outcome = tx.execute(x -> {
                    String reason = noReplyReason(r.getTicketId());
                    if (reason != null) {
                        db.update("update EmployeeReply r set r.status = 'CANCELLED', r.pendingKey = null, r.cancelReason = :reason, r.updatedAt = :now "
                                + "where r.environmentId = :env and r.id = :id and r.status = 'PENDING'", "reason", reason, "now", Instant.now(), "id", id);
                        return "cancelled";
                    }
                    Ticket t = db.find(Ticket.class, r.getTicketId());
                    SimulationSession session = t.getSessionId() == null ? null : db.find(SimulationSession.class, t.getSessionId());
                    if (session != null && "PAUSED".equals(session.getStatus())) return "held";
                    int claimed = db.update("update EmployeeReply r set r.status = 'SENDING', r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.status = 'PENDING'",
                            "now", Instant.now(), "id", id);
                    return claimed == 0 ? "taken" : "claimed";
                });
                if (!"claimed".equals(outcome)) continue;
                try {
                    deliver(id, r.getTicketId(), r.getKind(), now, rand);
                    sent++;
                } catch (RuntimeException e) {
                    tx.executeWithoutResult(x -> db.update("update EmployeeReply r set r.status = 'PENDING', r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.status = 'SENDING'",
                            "now", Instant.now(), "id", id));
                    log.error("[employeeConversation] reply failed", e);
                }
            }
            return sent;
        } finally {
            chain.unlock();
        }
    }

    /** Validates a generated reply against the facts (port of validateReply). */
    List<String> validateReply(Reply reply, Situation s) {
        List<String> problems = new java.util.ArrayList<>();
        java.util.Set<String> known = new java.util.HashSet<>();
        if (s.device() != null) known.add(s.device().hostname().toUpperCase(java.util.Locale.ROOT));
        s.otherDeviceHostnames().forEach(h -> known.add(h.toUpperCase(java.util.Locale.ROOT)));
        Pattern hosts = workstationNamePattern();
        Matcher m = hosts.matcher(reply.text());
        while (m.find()) if (!known.contains(m.group().toUpperCase(java.util.Locale.ROOT))) problems.add("mentions unknown device " + m.group());
        for (var a : reply.actions()) {
            if (!"restart_device".equals(a.type()) || s.device() == null || !a.deviceId().equals(s.device().id())) problems.add("unsupported action " + a);
        }
        if (reply.text().isBlank()) problems.add("empty reply");
        return problems;
    }

    private Pattern workstationNamePattern() {
        var org = situations.org();
        String alt = org.allHostnamePrefixes().stream().map(Pattern::quote).collect(Collectors.joining("|"));
        return Pattern.compile("\\b(?:" + alt + ")-[A-Z]{2}\\d{3,}\\b", Pattern.CASE_INSENSITIVE);
    }

    /** Port of generateEmployeeReply: only the rule-based generator exists; any invalid output would fall back to it. */
    public record Generated(Reply reply, Situation situation) {
    }

    public Generated generateEmployeeReply(String ticketId, String kind) {
        Situation situation = situations.buildSituation(ticketId);
        Reply reply = "ANSWER".equals(kind) ? ReplyEngine.reply(situation) : ReplyEngine.followUp(situation, "after_restart");
        List<String> problems = validateReply(reply, situation);
        if (!problems.isEmpty()) log.debug("[employeeChat] rule-based reply flagged: {}", problems);
        return new Generated(reply, situation);
    }

    private void deliver(String replyId, String ticketId, String kind, Instant now, DoubleSupplier rand) {
        Generated g = tx.execute(x -> generateEmployeeReply(ticketId, kind));
        Reply reply = g.reply();
        Situation situation = g.situation();
        SimActor system = tx.execute(x -> systemOperators.system());

        for (var a : reply.actions()) {
            if ("restart_device".equals(a.type())) {
                tx.executeWithoutResult(x -> {
                    devices.restartDevice(a.deviceId(), system);
                    audit.log(system, "EMPLOYEE_ACTION", "Device", a.deviceId(), situation.employee().displayName() + " restarted "
                            + (situation.device() != null ? situation.device().hostname() : null) + " at the technician's request (" + situation.ticketNumber() + ")");
                });
            }
        }

        tx.executeWithoutResult(x -> {
            Ticket ticket = db.find(Ticket.class, ticketId);
            String name = situation.employee().displayName();
            TicketComment comment = db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(ticketId).setAuthorType("EMPLOYEE").setAuthorName(name).setBody(reply.text())
                    .setVisibility("CUSTOMER"));
            tickets.addActivity(ticketId, name, "EMPLOYEE_REPLIED", name + " replied");
            if ("PENDING_USER".equals(ticket.getStatus())) {
                String next = ticket.getAssignedTechnicianId() != null ? "IN_PROGRESS" : "NEW";
                int moved = db.update("update Ticket t set t.status = :next, t.updatedAt = :now where t.environmentId = :env and t.id = :id and t.status = 'PENDING_USER'", "next", next,
                        "now", Instant.now(), "id", ticketId);
                if (moved > 0) tickets.addActivity(ticketId, name, "STATUS_CHANGED", "Pending User → " + ("IN_PROGRESS".equals(next) ? "In Progress" : "New") + " (requester replied)");
            }
            db.flush();
            db.update("update EmployeeReply r set r.status = 'SENT', r.pendingKey = null, r.sentCommentId = :c, r.updatedAt = :now where r.environmentId = :env and r.id = :id", "c",
                    comment.getId(), "now", Instant.now(), "id", replyId);
        });

        if (reply.followUp() != null) {
            tx.executeWithoutResult(x -> {
                double delay = Math.min(120, Math.max(15, delaySecondsFor(ticketId, rand) * 2));
                String ctx = mapper.writeValueAsString(Map.of("reason", reply.followUp().reason(), "deviceId", reply.followUp().deviceId()));
                schedule(ticketId, "FOLLOW_UP", now.plusMillis(Math.round(delay * 1000)), ctx);
            });
        }
    }
}
