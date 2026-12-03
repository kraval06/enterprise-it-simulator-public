package io.mrta.simulator.tickets;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.tenancy.MutationSweep;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.domain.model.MajorIncident;
import io.mrta.simulator.domain.model.MajorIncidentUpdate;
import io.mrta.simulator.domain.model.ResolutionAttempt;
import io.mrta.simulator.domain.model.SparePart;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.stream.Collectors;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Port of ticketLifecycleService.ts: automatic transitions driven entirely by each ticket's resolution check over live state.
 *
 * <pre>
 *   open-ish  ──check passes──▶  RESOLVED (autoCloseAt = now + 60s, work note lists the satisfied conditions)
 *   RESOLVED  ──check fails───▶  REOPENED (closure cancelled, reason recorded)
 *   RESOLVED  ──autoCloseAt passed AND check still passes──▶  CLOSED
 * </pre>
 *
 * Runs after every state-changing request ({@link MutationSweep}) and on the heartbeat. Every transition is a conditional
 * update on the status it was decided from, in its own transaction with its activity/comment/audit rows, so it happens once
 * even when two sweeps race. Tickets of an ENDED session are frozen; archived tickets are ignored.
 */
@Service
@Order(20)
public class TicketLifecycleService implements MutationSweep {

    public static final String AUTO_ACTOR = "Resolution Monitor";
    static final List<String> OPEN_STATUSES = List.of("NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL");
    private static final List<String> OPEN_INCIDENT = List.of("INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING");

    public record SweepResult(List<String> resolved, List<String> reopened, List<String> closed) {
    }

    private final Db db;
    private final TransactionTemplate tx;
    private final ResolutionValidator validator;
    private final TicketResolutionService resolution;
    private final SystemOperators systemOperators;
    private final SimAuditService audit;
    private final InfrastructureService infra;

    private final org.springframework.beans.factory.ObjectProvider<io.mrta.simulator.incidents.MajorIncidentGenerator> incidentReports;

    public TicketLifecycleService(Db db, PlatformTransactionManager txm, ResolutionValidator validator, TicketResolutionService resolution,
            SystemOperators systemOperators, SimAuditService audit, InfrastructureService infra,
            org.springframework.beans.factory.ObjectProvider<io.mrta.simulator.incidents.MajorIncidentGenerator> incidentReports) {
        this.incidentReports = incidentReports;
        this.db = db;
        this.tx = new TransactionTemplate(txm);
        this.validator = validator;
        this.resolution = resolution;
        this.systemOperators = systemOperators;
        this.audit = audit;
        this.infra = infra;
    }

    @Override
    public void afterMutation(UUID environmentId) {
        runLifecycleSweep(Instant.now());
    }

    /** One sweep. Concurrent sweeps are safe: every transition re-checks the status it saw. */
    public SweepResult runLifecycleSweep(Instant now) {
        SweepResult result = new SweepResult(new ArrayList<>(), new ArrayList<>(), new ArrayList<>());
        // Outages, incidents and part deliveries move first, so tickets are judged on the latest state.
        tx.executeWithoutResult(s -> infra.syncInfrastructure(now));
        tx.executeWithoutResult(s -> syncMajorIncidents(now));
        incidentReports.ifAvailable(g -> g.lateReports(now));
        tx.executeWithoutResult(s -> receiveDueParts(now));
        List<Ticket> tickets = tx.execute(s -> db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status in :st"
                + " and (t.sessionId is null or exists (select 1 from SimulationSession x where x.environmentId = :env and x.id = t.sessionId and x.status <> 'ENDED'))"
                + " order by t.createdAt, t.id", Ticket.class, "st", concat(OPEN_STATUSES, "RESOLVED")));
        if (tickets == null || tickets.isEmpty()) return result;
        SimActor system = tx.execute(s -> systemOperators.system());
        for (Ticket t : tickets) {
            if (t.getStatus().equals("RESOLVED")) {
                if (!TicketService.blank(t.getResolutionCheck())) {
                    var check = tx.execute(s -> validator.validateResolution(t.getResolutionCheck()));
                    if (!check.ok()) {
                        if (Boolean.TRUE.equals(tx.execute(s -> autoReopen(t, check.reason(), system, now)))) result.reopened().add(t.getNumber());
                        continue;
                    }
                }
                if (t.getAutoCloseAt() == null) {
                    // Resolved before automatic closure existed: start its countdown now.
                    tx.executeWithoutResult(s -> db.update("update Ticket t set t.autoCloseAt = :at, t.updatedAt = :now where t.environmentId = :env and t.id = :id"
                            + " and t.status = 'RESOLVED' and t.autoCloseAt is null", "at", now.plusMillis(TicketService.AUTO_CLOSE_DELAY_MS), "now", now, "id", t.getId()));
                } else if (!t.getAutoCloseAt().isAfter(now)) {
                    if (Boolean.TRUE.equals(tx.execute(s -> autoClose(t, system, now)))) result.closed().add(t.getNumber());
                }
            } else if (automationRunning(t.getId())) {
                // Automated Support is working this ticket: its own verification step resolves it.
                continue;
            } else if (!TicketService.blank(t.getResolutionCheck()) && !t.isAutoResolveSuspended()) {
                var check = tx.execute(s -> validator.validateResolution(t.getResolutionCheck()));
                if (check.ok()) {
                    List<String> satisfied = check.conditions().stream().map(ResolutionValidator.ConditionResult::reason).toList();
                    if (Boolean.TRUE.equals(tx.execute(s -> autoResolve(t, satisfied, system, now, null)))) result.resolved().add(t.getNumber());
                }
            }
        }
        return result;
    }

    private static List<String> concat(List<String> a, String b) {
        List<String> out = new ArrayList<>(a);
        out.add(b);
        return out;
    }

    private boolean automationRunning(String ticketId) {
        return Boolean.TRUE.equals(tx.execute(s -> db.count("select count(r) from AutomationRun r where r.environmentId = :env and r.ticketId = :t and r.status = 'RUNNING'",
                "t", ticketId) > 0));
    }

    public record ResolutionOverride(String notes, String resolvedByType, String resolvedByName, String notesBy) {
    }

    /** Automated Support's verification passed: the same transition the sweep uses, with the run's notes. Re-validates first. */
    public boolean resolveAfterAutomation(String ticketId, String notes, Instant now) {
        return Boolean.TRUE.equals(tx.execute(s -> {
            Ticket t = db.find(Ticket.class, ticketId);
            if (t == null || !OPEN_STATUSES.contains(t.getStatus()) || TicketService.blank(t.getResolutionCheck())) return false;
            var check = validator.validateResolution(t.getResolutionCheck());
            if (!check.ok()) return false;
            return autoResolve(t, check.conditions().stream().map(ResolutionValidator.ConditionResult::reason).toList(), systemOperators.system(), now,
                    new ResolutionOverride(notes, "AUTOMATION", SystemOperators.AUTOMATION_NAME, SystemOperators.AUTOMATION_NAME));
        }));
    }

    private void activity(String ticketId, String action, String details, Instant at) {
        db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(ticketId).setActor(AUTO_ACTOR).setAction(action).setDetails(details).setTimestamp(at));
    }

    private void workNote(String ticketId, String body, Instant at) {
        db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(ticketId).setAuthorType("SYSTEM").setAuthorName(AUTO_ACTOR).setVisibility("INTERNAL").setBody(body)
                .setCreatedAt(at));
    }

    private boolean autoResolve(Ticket t, List<String> satisfied, SimActor system, Instant now, ResolutionOverride override) {
        // Notes from what actually happened: the validated state and the audited actions since work (re)started.
        var actions = resolution.correctiveActionsFor(t, resolution.workStartedAt(t.getId(), t.getCreatedAt()), now);
        var fixer = actions.isEmpty() ? null : actions.get(0);
        AccessRequest req = resolution.accessRequestFor(t.getId());
        if (req != null && "APPROVED".equals(req.getStatus())) {
            req.setStatus("FULFILLED").setFulfilledAt(now).setFulfilledByName(fixer != null ? fixer.actorName() : override != null ? override.resolvedByName() : AUTO_ACTOR)
                    .setUpdatedAt(now);
            db.flush();
        }
        String accessNotes = req != null ? resolution.accessRequestNotes(t.getId(), override != null ? override.resolvedByName()
                : fixer != null ? fixer.actorName() : TicketResolutionService.SYSTEM_RESOLVER) : null;
        String notes = accessNotes != null ? accessNotes : override != null ? override.notes() : resolution.automaticResolutionNote(t.getScenarioId(), satisfied, actions, now);
        int count = db.update("update Ticket t set t.status = 'RESOLVED', t.resolvedAt = :now, t.resolutionVerified = true, t.autoCloseAt = :close,"
                + " t.resolutionNotes = :notes, t.resolutionNotesBy = :notesBy, t.resolvedByType = :type, t.resolvedByName = :name, t.resolvedByOperatorId = null,"
                + " t.correctiveActionByName = :fixName, t.correctiveActionById = :fixId, t.updatedAt = :now"
                + " where t.environmentId = :env and t.id = :id and t.status = :seen",
                "now", now, "close", now.plusMillis(TicketService.AUTO_CLOSE_DELAY_MS), "notes", notes,
                "notesBy", override != null ? override.notesBy() : AUTO_ACTOR, "type", override != null ? override.resolvedByType() : "SYSTEM",
                "name", override != null ? override.resolvedByName() : TicketResolutionService.SYSTEM_RESOLVER,
                "fixName", fixer != null ? fixer.actorName() : null, "fixId", fixer != null ? fixer.actorId() : null, "id", t.getId(), "seen", t.getStatus());
        if (count == 0) return false;
        activity(t.getId(), "AUTO_RESOLVED", "Resolution check passed — " + String.join(" ", satisfied), now);
        workNote(t.getId(), "Automatically resolved — the underlying issue is fixed:\n" + satisfied.stream().map(s -> "• " + s).collect(Collectors.joining("\n"))
                + "\nThe ticket will close automatically in 60 seconds if the fix holds.", now);
        db.persist(new ResolutionAttempt(Db.env(), Ids.newId()).setTicketId(t.getId()).setSessionId(t.getSessionId()).setSuccess(true).setAutomatic(true)
                .setReason(String.join(" ", satisfied)).setActorName(AUTO_ACTOR).setCreatedAt(now));
        audit.log(system, "TICKET_AUTO_RESOLVED", "Ticket", t.getId(), t.getNumber() + ": " + t.getStatus() + " -> RESOLVED");
        return true;
    }

    private boolean autoReopen(Ticket t, String reason, SimActor system, Instant now) {
        int count = db.update("update Ticket t set t.status = 'REOPENED', t.autoCloseAt = null, t.resolvedAt = null, t.resolutionVerified = false,"
                + " t.reopenCount = t.reopenCount + 1, t.resolutionNotes = null, t.resolvedByType = null, t.resolvedByName = null, t.resolvedByOperatorId = null,"
                + " t.correctiveActionByName = null, t.correctiveActionById = null, t.resolutionNotesBy = null, t.updatedAt = :now"
                + " where t.environmentId = :env and t.id = :id and t.status = 'RESOLVED'", "now", now, "id", t.getId());
        if (count == 0) return false;
        if (!TicketService.blank(t.getResolutionNotes())) {
            activity(t.getId(), "RESOLUTION_WITHDRAWN", "Previous resolution notes (no longer valid):\n" + t.getResolutionNotes(), now);
        }
        activity(t.getId(), "AUTO_REOPENED", "Issue recurred before closure — " + reason, now);
        workNote(t.getId(), "Automatically reopened — the issue came back before the ticket closed: " + reason + " The pending automatic closure was cancelled.", now);
        audit.log(system, "TICKET_AUTO_REOPENED", "Ticket", t.getId(), t.getNumber() + ": RESOLVED -> REOPENED (" + reason + ")");
        return true;
    }

    private boolean autoClose(Ticket t, SimActor system, Instant now) {
        // Never close unless the conditions still pass at the moment of closing.
        if (!TicketService.blank(t.getResolutionCheck()) && !validator.validateResolution(t.getResolutionCheck()).ok()) return false;
        int count = db.update("update Ticket t set t.status = 'CLOSED', t.closedAt = :now, t.autoCloseAt = null, t.updatedAt = :now"
                + " where t.environmentId = :env and t.id = :id and t.status = 'RESOLVED' and t.autoCloseAt <= :now", "now", now, "id", t.getId());
        if (count == 0) return false;
        activity(t.getId(), "AUTO_CLOSED", "Closed automatically 60 seconds after resolution — the fix held.", now);
        audit.log(system, "TICKET_AUTO_CLOSED", "Ticket", t.getId(), t.getNumber() + ": RESOLVED -> CLOSED");
        return true;
    }

    /** hardwareService.receiveDueParts: ordered parts whose delivery time has passed go into stock. */
    public int receiveDueParts(Instant now) {
        List<SparePart> due = db.list("from SparePart p where p.environmentId = :env and p.expectedAt <= :now order by p.id", SparePart.class, "now", now);
        for (SparePart p : due) p.setQuantity(p.getQuantity() + p.getOnOrderQty()).setOnOrderQty(0).setExpectedAt(null);
        db.flush();
        return due.size();
    }

    /**
     * The restore/recurrence half of majorIncidentService.syncMajorIncidents; the late-arriving reports ("more people
     * notice") follow in MajorIncidentGenerator.lateReports, each in its own transaction.
     */
    public int syncMajorIncidents(Instant now) {
        List<MajorIncident> open = db.list("from MajorIncident i where i.environmentId = :env and i.status in :st order by i.id", MajorIncident.class, "st", OPEN_INCIDENT);
        for (MajorIncident inc : open) {
            boolean restored = validator.validateResolution(inc.getRootCheck()).ok();
            if (restored && inc.getRestoredAt() == null) {
                inc.setStatus("MONITORING").setRestoredAt(now);
                incidentUpdate(inc.getId(), "Service checks are passing. Moved to Monitoring: resolve it when you're satisfied it's stable.");
            } else if (!restored && inc.getRestoredAt() != null) {
                inc.setStatus(inc.getIdentifiedAt() != null ? "IDENTIFIED" : "INVESTIGATING").setRestoredAt(null).setRecurrences(inc.getRecurrences() + 1);
                incidentUpdate(inc.getId(), "Service checks are failing again: the problem has come back.");
            }
        }
        db.flush();
        return open.size();
    }

    private void incidentUpdate(String incidentId, String body) {
        db.persist(new MajorIncidentUpdate(Db.env(), Ids.newId()).setIncidentId(incidentId).setKind("SYSTEM").setBody(body).setAuthorName("Service Desk"));
    }
}
