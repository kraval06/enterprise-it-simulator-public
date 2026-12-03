package io.mrta.simulator.tickets;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.tenancy.EnvironmentCounters;
import io.mrta.simulator.domain.model.AutomationRun;
import io.mrta.simulator.domain.model.ResolutionAttempt;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimOperatorRepository;
import io.mrta.simulator.simidentity.SimRole;
import java.time.Instant;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Port of ticketService.ts: create, assign, comment, and the manual status change (validated). */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class TicketService {

    private static final Logger log = LoggerFactory.getLogger(TicketService.class);

    public static final List<String> STATUS_ORDER = List.of("NEW", "ASSIGNED", "REOPENED", "IN_PROGRESS", "RESOLVED", "PENDING_USER", "PENDING_APPROVAL",
            "PENDING_VENDOR", "CLOSED");
    public static final long AUTO_CLOSE_DELAY_MS = 60_000;

    private final Db db;
    private final EnvironmentCounters counters;
    private final SimAuditService audit;
    private final ResolutionValidator validator;
    private final TicketResolutionService resolution;
    private final SimOperatorRepository operators;
    private final org.springframework.beans.factory.ObjectProvider<io.mrta.simulator.automation.AutomationService> automation;

    public TicketService(Db db, EnvironmentCounters counters, SimAuditService audit, ResolutionValidator validator, TicketResolutionService resolution,
            SimOperatorRepository operators, org.springframework.beans.factory.ObjectProvider<io.mrta.simulator.automation.AutomationService> automation) {
        this.automation = automation;
        this.db = db;
        this.counters = counters;
        this.audit = audit;
        this.validator = validator;
        this.resolution = resolution;
        this.operators = operators;
    }

    public TicketActivity addActivity(String ticketId, String actor, String action, String details) {
        return db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(ticketId).setActor(actor).setAction(action).setDetails(details));
    }

    /** INC0001001, REQ0001001: one counter per type, seeded from the highest existing number (legacy: latest + 1, from 1001). */
    public String nextTicketNumber(String type) {
        String seed = "SELECT coalesce(max(substring(number from 4)::bigint), 1000) FROM ticket WHERE environment_id = ? AND type = '" + type
                + "' AND number ~ '^" + type + "[0-9]+$'";
        long n = counters.next(Db.env(), "TICKET_" + type, seed);
        return type + String.format("%07d", n);
    }

    public SimulationSession activeSession() {
        return db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.startedAt desc, s.id",
                SimulationSession.class).orElse(null);
    }

    public record NewTicket(String type, String shortDescription, String description, String category, String subcategory, String priority, String impact,
            String urgency, String requestingEmployeeId, String affectedDeviceId, String affectedAssetId, String location, String resolutionCheck, double slaHours,
            String source, String sessionId) {
    }

    public Ticket createTicket(NewTicket in, SimActor actor) {
        if (!List.of("INC", "REQ").contains(in.type())) throw ApiException.status(400, "type must be INC or REQ");
        String number = nextTicketNumber(in.type());
        Instant now = Instant.now();
        Ticket t = db.persist(new Ticket(Db.env(), Ids.newId()).setNumber(number).setType(in.type()).setShortDescription(in.shortDescription())
                .setDescription(in.description()).setCategory(in.category()).setSubcategory(in.subcategory()).setPriority(in.priority()).setImpact(in.impact())
                .setUrgency(in.urgency()).setRequestingEmployeeId(in.requestingEmployeeId()).setAffectedDeviceId(in.affectedDeviceId())
                .setAffectedAssetId(in.affectedAssetId()).setLocation(in.location()).setResolutionCheck(in.resolutionCheck())
                .setSlaDeadline(now.plusMillis((long) (in.slaHours() * 3_600_000))).setSource(in.source() != null ? in.source() : "MANUAL").setSessionId(in.sessionId())
                .setCreatedAt(now).setUpdatedAt(now));
        addActivity(t.getId(), actor.displayName(), "CREATED", "Ticket " + number + " created");
        audit.log(actor, "CREATE_TICKET", "Ticket", t.getId(), number);
        db.flush();
        return t;
    }

    public Ticket ticket(String id) {
        Ticket t = id == null ? null : db.find(Ticket.class, id);
        if (t == null) throw ApiException.status(400, "Ticket not found");
        return t;
    }

    public Ticket assignTicket(String id, String technicianId, SimActor actor) {
        SimOperator tech = null;
        if (technicianId != null && !technicianId.isEmpty()) {
            tech = operators.findByEnvironmentIdAndId(Db.env(), technicianId).orElse(null);
            if (tech == null || tech.getRole() == SimRole.EMPLOYEE || tech.isSystem() || tech.getDeletedAt() != null || tech.getDisabledAt() != null) {
                throw ApiException.status(400, "Tickets can only be assigned to an active technician or administrator.");
            }
        }
        Ticket t = ticket(id);
        boolean assigning = technicianId != null && !technicianId.isEmpty();
        t.setAssignedTechnicianId(assigning ? technicianId : null).setStatus(assigning ? "ASSIGNED" : "NEW").setUpdatedAt(Instant.now());
        addActivity(id, actor.displayName(), "ASSIGNED", assigning ? "Assigned to " + tech.getDisplayName() : "Unassigned");
        AutomationRun run = db.first("from AutomationRun r where r.environmentId = :env and r.ticketId = :t", AutomationRun.class, "t", id).orElse(null);
        db.flush();
        if (run != null && List.of("QUEUED", "RUNNING").contains(run.getStatus()) && !isSystem(actor)) {
            // A person assigning (or unassigning) a ticket Automated Support is working is a takeover: the run stops
            // before its next change and hands over its findings.
            automation.getObject().takeOverOnAssign(id, actor, assigning ? io.mrta.simulator.tickets.SystemOperators.actor(tech) : actor, !assigning);
        }
        return t;
    }

    private boolean isSystem(SimActor actor) {
        return operators.findByEnvironmentIdAndId(Db.env(), actor.id()).map(SimOperator::isSystem).orElse(false);
    }

    public TicketComment addComment(String id, String authorType, String authorName, String body, String visibility, SimActor actor) {
        TicketComment c = db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(id).setAuthorType(authorType).setAuthorName(authorName).setBody(body)
                .setVisibility(visibility));
        addActivity(id, actor.displayName(), "COMMENT_ADDED", "INTERNAL".equals(visibility) ? "Work note added" : "Customer comment added");
        db.flush();
        return c;
    }

    /**
     * Manual status change. Resolving runs the validator and records the attempt (failed attempts count against session
     * accuracy); closing an automated ticket also requires its check to pass. See ticketService.ts changeStatus.
     */
    public Ticket changeStatus(String id, String status, SimActor actor, Object resolutionInput) {
        Ticket ticket = ticket(id);
        if (ticket.isArchived()) throw ApiException.status(400, "Archived tickets are read-only.");
        if (!STATUS_ORDER.contains(status)) throw ApiException.status(400, "Invalid status " + status);
        if (status.equals("PENDING_APPROVAL") && !ticket.getStatus().equals("PENDING_APPROVAL")) {
            throw ApiException.status(400, "Pending Approval is set by the access request workflow, not by hand.");
        }
        if (ticket.getStatus().equals("PENDING_APPROVAL") && !status.equals("PENDING_APPROVAL")) {
            audit.log(actor, "TICKET_STATUS_CHANGE", "Ticket", id, ticket.getNumber() + ": refused PENDING_APPROVAL -> " + status + " (approval required)", false, null);
            throw ApiException.status(400, "This request is waiting for approval. The share owner (or an administrator, with a reason) must approve or deny it in the Access Request panel; changing the status doesn't approve it.");
        }
        String manualNotes = TicketResolutionService.composeManualNotes(resolutionInput);
        boolean resolving = status.equals("RESOLVED") && !ticket.getStatus().equals("RESOLVED");
        boolean closingWithoutNotes = status.equals("CLOSED") && blank(ticket.getResolutionNotes());
        if ((resolving || closingWithoutNotes) && blank(ticket.getResolutionCheck()) && manualNotes == null) {
            throw ApiException.status(400, "Cannot " + (status.equals("RESOLVED") ? "resolve" : "close")
                    + " ticket: this ticket is manually triaged, so resolution notes are required — record the cause (or that it is unknown), the action performed, and how the fix was verified.");
        }
        List<String> satisfied = List.of();
        if (status.equals("RESOLVED") || (status.equals("CLOSED") && !blank(ticket.getResolutionCheck()))) {
            var check = validator.validateResolution(ticket.getResolutionCheck());
            if (status.equals("RESOLVED")) {
                db.persist(new ResolutionAttempt(Db.env(), Ids.newId()).setTicketId(id).setSessionId(ticket.getSessionId()).setSuccess(check.ok()).setAutomatic(false)
                        .setReason(check.reason()).setActorName(actor.displayName()));
            }
            if (!check.ok()) {
                db.flush();
                throw ApiException.status(400, "Cannot " + (status.equals("RESOLVED") ? "resolve" : "close") + " ticket: " + check.reason());
            }
            satisfied = check.conditions().stream().map(ResolutionValidator.ConditionResult::reason).toList();
            if (status.equals("RESOLVED")) addActivity(id, actor.displayName(), "RESOLUTION_VERIFIED", check.reason());
        }

        Instant now = Instant.now();
        boolean notesRecorded = false;
        String previousStatus = ticket.getStatus();
        if (resolving || closingWithoutNotes) {
            var actions = resolution.correctiveActionsFor(ticket, resolution.workStartedAt(id, ticket.getCreatedAt()), now);
            var fixer = actions.isEmpty() ? null : actions.get(0);
            String notes = manualNotes != null ? manualNotes : resolution.automaticResolutionNote(ticket.getScenarioId(), satisfied, actions, now);
            ticket.setResolutionNotes(notes).setResolutionNotesBy(manualNotes != null ? actor.displayName() : TicketResolutionService.SYSTEM_RESOLVER + ", on " + actor.displayName() + "'s resolve")
                    .setResolvedByType("TECHNICIAN").setResolvedByName(actor.displayName()).setResolvedByOperatorId(actor.id())
                    .setCorrectiveActionByName(fixer != null ? fixer.actorName() : null).setCorrectiveActionById(fixer != null ? fixer.actorId() : null)
                    .setAutoResolveSuspended(false);
            notesRecorded = manualNotes != null;
        } else if (status.equals("RESOLVED") && manualNotes != null) {
            ticket.setResolutionNotes(manualNotes).setResolutionNotesBy(actor.displayName());
            notesRecorded = true;
        } else if (!status.equals("RESOLVED") && !status.equals("CLOSED") && previousStatus.equals("RESOLVED")) {
            String old = ticket.getResolutionNotes();
            TicketResolutionService.clearResolution(ticket);
            if (!blank(old)) addActivity(id, actor.displayName(), "RESOLUTION_WITHDRAWN", "Previous resolution notes (no longer valid):\n" + old);
        }

        ticket.setStatus(status)
                .setResolutionVerified(status.equals("RESOLVED") || (!status.equals("REOPENED") && ticket.isResolutionVerified()))
                .setResolvedAt(status.equals("RESOLVED") ? now : status.equals("REOPENED") ? null : ticket.getResolvedAt())
                .setClosedAt(status.equals("CLOSED") ? now : ticket.getClosedAt())
                .setAutoCloseAt(status.equals("RESOLVED") ? now.plusMillis(AUTO_CLOSE_DELAY_MS) : null)
                .setUpdatedAt(now);
        if (status.equals("REOPENED") && !previousStatus.equals("REOPENED")) ticket.setReopenCount(ticket.getReopenCount() + 1);
        addActivity(id, actor.displayName(), "STATUS_CHANGED", "Status -> " + status + (notesRecorded ? " (resolution notes recorded)" : ""));
        audit.log(actor, "TICKET_STATUS_CHANGE", "Ticket", id, previousStatus + " -> " + status);
        db.flush();
        return ticket;
    }

    static boolean blank(String s) {
        return s == null || s.isEmpty();
    }
}
