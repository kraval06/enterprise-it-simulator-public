package io.mrta.simulator.shares;

import io.mrta.simulator.automation.AutomationService;
import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.directory.GroupService;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimRole;
import io.mrta.simulator.tickets.TicketResolutionService;
import io.mrta.simulator.tickets.TicketResolutionService.Verification;
import io.mrta.simulator.tickets.TicketService;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of accessRequestService.ts: Employee Portal → Service Desk ticket → approval → fulfillment → verification. Only
 * Read or Modify can be requested; the share owner approves (otherwise administrative review); nobody approves their
 * own request; an administrator may decide anyway with a reason (an override). The ticket's check
 * (access_request_fulfilled) passes only for an approved request whose requester has exactly the requested access.
 */
@Service
public class AccessRequestService {

    public static final List<String> REQUESTABLE_LEVELS = List.of("READ", "MODIFY");
    private static final List<String> OPEN_REQUEST = List.of("PENDING_APPROVAL", "PENDING_ADMIN_REVIEW", "APPROVED");

    private final Db db;
    private final ApiJson json;
    private final ShareAccessService access;
    private final GroupService groups;
    private final TicketService tickets;
    private final TicketResolutionService resolution;
    private final ScenarioEngine engine;
    private final AutomationService automation;
    private final SimAuditService audit;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;
    private final io.mrta.simulator.tickets.SystemOperators systemOperators;

    public AccessRequestService(Db db, ApiJson json, ShareAccessService access, GroupService groups, TicketService tickets, TicketResolutionService resolution,
            ScenarioEngine engine, AutomationService automation, SimAuditService audit, ObjectMapper mapper, PlatformTransactionManager txm,
            io.mrta.simulator.tickets.SystemOperators systemOperators) {
        this.systemOperators = systemOperators;
        this.db = db;
        this.json = json;
        this.access = access;
        this.groups = groups;
        this.tickets = tickets;
        this.resolution = resolution;
        this.engine = engine;
        this.automation = automation;
        this.audit = audit;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
    }

    private static String label(String level) {
        String l = level == null ? null : ShareAccessService.ACCESS_LABEL.get(level);
        return l == null ? "undefined" : l;
    }

    private void activity(String ticketId, String actor, String action, String details, Instant at) {
        db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(ticketId).setActor(actor).setAction(action).setDetails(details).setTimestamp(at));
    }

    private static Instant now() {
        return Instant.now().truncatedTo(ChronoUnit.MILLIS);
    }

    private static String human(String status) {
        return status.replace("_", " ").toLowerCase(Locale.ROOT);
    }

    /** Shares the employee can ask for, with their current access and any open request. Call inside a transaction. */
    public ArrayNode requestableShares(String employeeId) {
        List<FileShare> shares = new ArrayList<>(db.list("from FileShare s where s.environmentId = :env and s.enabled = true order by s.id", FileShare.class));
        shares.sort(Comparator.comparing(FileShare::getName));
        List<AccessRequest> open = db.list("from AccessRequest r where r.environmentId = :env and r.employeeId = :e and r.status in :st order by r.id", AccessRequest.class,
                "e", employeeId, "st", OPEN_REQUEST);
        ArrayNode out = mapper.createArrayNode();
        for (FileShare s : shares) {
            var a = access.effectiveShareAccess(employeeId, s.getId());
            AccessRequest pending = open.stream().filter(o -> o.getShareId().equals(s.getId())).findFirst().orElse(null);
            Employee owner = s.getOwnerEmployeeId() != null ? db.find(Employee.class, s.getOwnerEmployeeId()) : null;
            ObjectNode o = out.addObject().put("id", s.getId()).put("name", s.getName()).put("uncPath", s.getUncPath()).put("description", s.getDescription())
                    .put("owner", owner != null ? owner.getDisplayName() : null).put("access", a.level()).put("accessLabel", label(a.level()));
            if (pending == null) o.putNull("pending");
            else {
                Ticket t = db.find(Ticket.class, pending.getTicketId());
                o.putObject("pending").put("level", pending.getLevel()).put("status", pending.getStatus()).put("ticket", t != null ? t.getNumber() : null);
            }
        }
        return out;
    }

    private Employee designatedApprover(String shareOwnerId, String requesterId) {
        if (shareOwnerId == null || shareOwnerId.equals(requesterId)) return null;
        Employee owner = db.find(Employee.class, shareOwnerId);
        if (owner == null || owner.getDeletedAt() != null || !owner.isAdEnabled() || !"ACTIVE".equals(owner.getEmploymentStatus())) return null;
        return owner;
    }

    public record Submission(String justification, String comments, String level, String shareId, Double durationDays) {
    }

    /** Portal submission. {@code durationDays} is legacy `b.durationDays ? Number(b.durationDays) : null` (may be NaN). */
    public ObjectNode submitAccessRequest(SimActor actor, Employee employee, Submission in) {
        String level = in.level() == null ? "" : in.level().toUpperCase(Locale.ROOT);
        if (level.equals("FULL_CONTROL") || level.equals("FULL"))
            throw ApiException.status(400, "Full Control can't be requested through the portal. Ask the Service Desk if you believe you need administrative rights.");
        if (!REQUESTABLE_LEVELS.contains(level)) throw ApiException.status(400, "Choose Read or Modify access.");
        String justification = in.justification() == null ? "" : in.justification().strip();
        if (justification.length() < 10) throw ApiException.status(400, "Give a business justification (at least 10 characters).");
        if (justification.length() > 1000) throw ApiException.status(400, "Keep the justification under 1000 characters.");
        String comments = in.comments() == null || in.comments().strip().isEmpty() ? null : in.comments().strip();
        Double d = in.durationDays() == null || in.durationDays() == 0 ? null : Math.floor(in.durationDays());
        if (d != null && (!Double.isFinite(d) || d < 1 || d > 365)) throw ApiException.status(400, "Temporary access must be between 1 and 365 days.");
        Integer durationDays = d == null ? null : d.intValue();
        String ticketId = tx.execute(s -> {
            FileShare share = in.shareId() != null && !in.shareId().isEmpty() ? db.find(FileShare.class, in.shareId()) : null;
            if (share == null || !share.isEnabled()) throw ApiException.status(400, "Choose a shared drive from the list.");
            var current = access.effectiveShareAccess(employee.getId(), share.getId());
            if (ShareAccessService.ACCESS_RANK.get(current.level()) >= ShareAccessService.ACCESS_RANK.get(level))
                throw ApiException.status(400, "You already have " + label(current.level()) + " access to " + share.getName() + ".");
            if (db.count("select count(r) from AccessRequest r where r.environmentId = :env and r.employeeId = :e and r.shareId = :s and r.status in :st", "e", employee.getId(),
                    "s", share.getId(), "st", OPEN_REQUEST) > 0)
                throw ApiException.status(400, "You already have an open request for " + share.getName() + ".");
            Employee approver = designatedApprover(share.getOwnerEmployeeId(), employee.getId());
            String status = approver != null ? "PENDING_APPROVAL" : "PENDING_ADMIN_REVIEW";
            SimulationSession session = db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.id", SimulationSession.class)
                    .orElse(null);
            Instant now = now();
            String number = tickets.nextTicketNumber("REQ");
            ObjectNode data = mapper.createObjectNode().put("employeeId", employee.getId()).put("shareId", share.getId());
            Ticket t = db.persist(new Ticket(Db.env(), Ids.newId()).setNumber(number).setType("REQ")
                    .setShortDescription("Shared drive access: " + label(level) + " on " + share.getName())
                    .setDescription(employee.getDisplayName() + " (" + employee.getUsername() + ") requests " + label(level) + " access to " + share.getUncPath()
                            + (durationDays != null ? " for " + durationDays + " day(s)" : "") + ".\n\nBusiness justification: " + justification
                            + (comments != null ? "\n\nComments: " + comments : ""))
                    .setCategory("File Shares").setSubcategory("Access Request").setPriority("P4").setImpact("Individual").setUrgency("Low").setStatus("PENDING_APPROVAL")
                    .setRequestingEmployeeId(employee.getId()).setLocation(employee.getOfficeLocation()).setSlaDeadline(now.plusMillis(72 * 3_600_000L)).setSource("PORTAL")
                    .setSessionId(session != null ? session.getId() : null).setScenarioId("share_access_request").setScenarioDataJson(mapper.writeValueAsString(data))
                    .setCreatedAt(now).setUpdatedAt(now));
            AccessRequest req = db.persist(new AccessRequest(Db.env(), Ids.newId()).setTicketId(t.getId()).setEmployeeId(employee.getId()).setShareId(share.getId())
                    .setLevel(level).setJustification(justification).setComments(comments).setStatus(status).setApproverEmployeeId(approver != null ? approver.getId() : null)
                    .setDurationDays(durationDays).setCreatedAt(now).setUpdatedAt(now));
            t.setResolutionCheck("access_request_fulfilled:" + req.getId()).setUpdatedAt(now());
            activity(t.getId(), employee.getDisplayName(), "CREATED", "Ticket " + number + " submitted through the employee portal", now);
            activity(t.getId(), employee.getDisplayName(), "ACCESS_REQUEST_SUBMITTED", label(level) + " on " + share.getUncPath(), now);
            activity(t.getId(), "Service Desk", approver != null ? "AWAITING_APPROVAL" : "AWAITING_ADMIN_REVIEW",
                    approver != null ? "Waiting for " + approver.getDisplayName() + " (share owner) to approve"
                            : "No share owner can approve this request; waiting for administrative review", now);
            audit.log(actor, "ACCESS_REQUEST_SUBMIT", "AccessRequest", req.getId(), number + ": " + employee.getUsername() + " requests " + level + " on " + share.getUncPath() + "; "
                    + (approver != null ? "approver " + approver.getUsername() : "administrative review"), true, employee.getId());
            db.flush();
            return t.getId();
        });
        return tx.execute(s -> byTicket(ticketId));
    }

    private ObjectNode person(String id) {
        Employee e = id != null ? db.find(Employee.class, id) : null;
        return e == null ? null : mapper.createObjectNode().put("id", e.getId()).put("displayName", e.getDisplayName()).put("username", e.getUsername());
    }

    /** getAccessRequestByTicket. Call inside a transaction. */
    public ObjectNode byTicket(String ticketId) {
        AccessRequest r = resolution.accessRequestFor(ticketId);
        if (r == null) return null;
        ObjectNode o = json.row(r);
        FileShare share = db.find(FileShare.class, r.getShareId());
        o.set("share", share == null ? null : mapper.createObjectNode().put("id", share.getId()).put("name", share.getName()).put("uncPath", share.getUncPath()));
        o.set("employee", person(r.getEmployeeId()));
        o.set("approver", person(r.getApproverEmployeeId()));
        Ticket t = db.find(Ticket.class, r.getTicketId());
        o.set("ticket", t == null ? null : mapper.createObjectNode().put("id", t.getId()).put("number", t.getNumber()).put("status", t.getStatus()));
        return o;
    }

    public record Rights(boolean ok, String mode, String reason) {
    }

    private String employeeOf(SimActor actor) {
        SimOperator op = db.find(SimOperator.class, actor.id());
        return op != null ? engine.employeeIdForOperator(op) : null;
    }

    /** Whether this login may decide the request, and in what capacity (OWNER, ADMIN_REVIEW, OVERRIDE). */
    public Rights decisionRights(SimActor actor, AccessRequest req) {
        if (!List.of("PENDING_APPROVAL", "PENDING_ADMIN_REVIEW").contains(req.getStatus()))
            return new Rights(false, null, "This request has already been " + human(req.getStatus()) + ".");
        String me = employeeOf(actor);
        if (me != null && me.equals(req.getEmployeeId())) return new Rights(false, null, "You can't approve or deny your own access request.");
        if ("PENDING_APPROVAL".equals(req.getStatus()) && me != null && me.equals(req.getApproverEmployeeId())) return new Rights(true, "OWNER", null);
        if (actor.role() == SimRole.ADMIN) return new Rights(true, "PENDING_ADMIN_REVIEW".equals(req.getStatus()) ? "ADMIN_REVIEW" : "OVERRIDE", null);
        return new Rights(false, null,
                "PENDING_ADMIN_REVIEW".equals(req.getStatus()) ? "This request is waiting for administrative review." : "Only the share owner can approve this request.");
    }

    /** Requests waiting for this login's decision (the share owner, or admin review for admins). Call inside a transaction. */
    public ArrayNode pendingApprovalsFor(SimActor actor) {
        String me = employeeOf(actor);
        List<String> or = new ArrayList<>();
        if (me != null) or.add("(r.status = 'PENDING_APPROVAL' and r.approverEmployeeId = :me)");
        if (actor.role() == SimRole.ADMIN) or.add("r.status = 'PENDING_ADMIN_REVIEW'");
        ArrayNode out = mapper.createArrayNode();
        if (or.isEmpty()) return out;
        String q = "from AccessRequest r where r.environmentId = :env and (" + String.join(" or ", or) + ")" + (me != null ? " and r.employeeId <> :me" : "")
                + " order by r.createdAt, r.id";
        List<AccessRequest> rows = me != null ? db.list(q, AccessRequest.class, "me", me) : db.list(q, AccessRequest.class);
        for (AccessRequest r : rows) {
            FileShare share = db.find(FileShare.class, r.getShareId());
            Employee e = db.find(Employee.class, r.getEmployeeId());
            Ticket t = db.find(Ticket.class, r.getTicketId());
            out.addObject().put("id", r.getId()).put("ticket", t.getNumber()).put("share", share.getName()).put("uncPath", share.getUncPath()).put("level", r.getLevel())
                    .put("levelLabel", label(r.getLevel())).put("requester", e.getDisplayName()).put("requesterTitle", e.getJobTitle()).put("justification", r.getJustification())
                    .put("comments", r.getComments()).put("durationDays", r.getDurationDays()).put("status", r.getStatus())
                    .put("createdAt", io.mrta.simulator.common.json.JsonConfig.JS_ISO.format(r.getCreatedAt()));
        }
        return out;
    }

    /** Approve or deny: a conditional update on the pending status, so two approvers can't both decide. */
    public ObjectNode decideAccessRequest(String requestId, String decision, String note, SimActor actor) {
        String ticketId = tx.execute(s -> {
            AccessRequest req = db.find(AccessRequest.class, requestId);
            if (req == null) throw ApiException.status(404, "Access request not found.");
            FileShare share = db.find(FileShare.class, req.getShareId());
            Employee employee = db.find(Employee.class, req.getEmployeeId());
            Ticket ticket = db.find(Ticket.class, req.getTicketId());
            Rights rights = decisionRights(actor, req);
            if (!rights.ok()) {
                audit.logIndependently(actor, "ACCESS_REQUEST_DECISION_REFUSED", "AccessRequest", req.getId(), ticket.getNumber() + ": " + rights.reason(), false,
                        req.getEmployeeId());
                throw ApiException.status(403, rights.reason());
            }
            String reason = note == null ? "" : note.strip();
            if (!"OWNER".equals(rights.mode()) && reason.length() < 5)
                throw ApiException.status(400, "OVERRIDE".equals(rights.mode()) ? "An administrator override needs a reason (at least 5 characters)."
                        : "Administrative review needs a reason (at least 5 characters).");
            if ("DENY".equals(decision) && reason.length() < 5) throw ApiException.status(400, "Give the requester a reason for the denial (at least 5 characters).");
            SecurityGroup group = "APPROVE".equals(decision) ? access.approvedGroupFor(req.getShareId(), req.getLevel()) : null;
            if ("APPROVE".equals(decision) && group == null)
                throw ApiException.status(409, share.getName() + " has no approved " + label(req.getLevel()) + " group (FS-" + (share.getKey() != null ? share.getKey() : share.getName())
                        + "-…) to fulfil this with. Fix the share's permissions first.");
            Instant now = now();
            String label = "OWNER".equals(rights.mode()) ? "share owner" : "ADMIN_REVIEW".equals(rights.mode()) ? "administrative review" : "administrator override";
            int count = db.update("update AccessRequest r set r.status = :ns, r.decidedById = :by, r.decidedByName = :name, r.decidedAt = :at, r.decisionNote = :note,"
                    + " r.override = :ov, r.groupId = :gid, r.groupName = :gname, r.updatedAt = :at where r.environmentId = :env and r.id = :id and r.status = :old", "ns",
                    "APPROVE".equals(decision) ? "APPROVED" : "DENIED", "by", actor.id(), "name", actor.displayName(), "at", now, "note", reason.isEmpty() ? null : reason, "ov",
                    "OVERRIDE".equals(rights.mode()), "gid", group != null ? group.getId() : null, "gname", group != null ? group.getName() : null, "id", req.getId(), "old",
                    req.getStatus());
            if (count == 0) throw ApiException.status(409, "Someone else decided this request first. Refresh to see the decision.");
            if ("APPROVE".equals(decision)) {
                db.update("update Ticket t set t.status = 'NEW', t.updatedAt = :at where t.environmentId = :env and t.id = :id and t.status = 'PENDING_APPROVAL'", "at", now(), "id",
                        req.getTicketId());
                activity(req.getTicketId(), actor.displayName(), "ACCESS_REQUEST_APPROVED",
                        "Approved by " + actor.displayName() + " (" + label + ")" + (reason.isEmpty() ? "" : ": " + reason), now);
            } else {
                db.em().refresh(ticket);
                ticket.setStatus("CLOSED").setClosedAt(now).setResolvedAt(now).setResolutionCheck(null)
                        .setResolutionNotes("Request denied by " + actor.displayName() + " (" + label + ").\nReason: " + reason + "\nNo access was granted.")
                        .setResolutionNotesBy(actor.displayName()).setResolvedByType("TECHNICIAN").setResolvedByName(actor.displayName()).setResolvedByOperatorId(actor.id())
                        .setUpdatedAt(now());
                activity(req.getTicketId(), actor.displayName(), "ACCESS_REQUEST_DENIED", "Denied by " + actor.displayName() + " (" + label + "): " + reason, now);
            }
            String action = "APPROVE".equals(decision) ? ("OVERRIDE".equals(rights.mode()) ? "ACCESS_REQUEST_OVERRIDE_APPROVE" : "ACCESS_REQUEST_APPROVE")
                    : "OVERRIDE".equals(rights.mode()) ? "ACCESS_REQUEST_OVERRIDE_DENY" : "ACCESS_REQUEST_DENY";
            audit.log(actor, action, "AccessRequest", req.getId(), ticket.getNumber() + ": " + ("APPROVE".equals(decision) ? "approved" : "denied") + " " + req.getLevel() + " on "
                    + share.getUncPath() + " for " + employee.getUsername() + " (" + label + ")" + (reason.isEmpty() ? "" : " — " + reason), true, req.getEmployeeId());
            db.flush();
            return req.getTicketId();
        });
        // Automated Support fulfils it if enabled; otherwise it waits in the queue for a technician.
        if ("APPROVE".equals(decision)) automation.queueAutomation(ticketId, Instant.now());
        return tx.execute(s -> byTicket(ticketId));
    }

    /** Adds the requester to the approved group; verification decides FULFILLED, a failure leaves the ticket open. */
    public ObjectNode fulfillAccessRequest(String requestId, SimActor actor) {
        return tx.execute(s -> {
            AccessRequest req = db.find(AccessRequest.class, requestId);
            if (req == null) throw ApiException.status(404, "Access request not found.");
            Ticket ticket = db.find(Ticket.class, req.getTicketId());
            if (!"APPROVED".equals(req.getStatus()) && !"FULFILLED".equals(req.getStatus()))
                throw ApiException.status(409, "Access can't be granted: the request is " + human(req.getStatus()) + ". It must be approved first.");
            SecurityGroup group = req.getGroupId() != null ? db.find(SecurityGroup.class, req.getGroupId()) : access.approvedGroupFor(req.getShareId(), req.getLevel());
            if (group == null) throw ApiException.status(409, "The approved access group no longer exists.");
            boolean already = db.count("select count(m) from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", "e", req.getEmployeeId(), "g",
                    group.getId()) > 0;
            activity(req.getTicketId(), actor.displayName(), "ACCESS_REQUEST_FULFILLING", "Updating Active Directory group membership (" + group.getName() + ")", now());
            if (!already) groups.addMember(group.getId(), req.getEmployeeId(), actor);
            db.flush();
            Verification v = resolution.verifyAccessRequest(req);
            Instant now = now();
            req.setGroupId(group.getId()).setGroupName(group.getName()).setVerification(v.text()).setUpdatedAt(now);
            if (v.ok()) req.setStatus("FULFILLED").setFulfilledAt(now).setFulfilledByName(actor.displayName())
                    .setAccessExpiresAt(req.getDurationDays() != null && req.getDurationDays() != 0 ? now.plusMillis(req.getDurationDays() * 86_400_000L) : null);
            activity(req.getTicketId(), actor.displayName(), v.ok() ? "ACCESS_REQUEST_VERIFIED" : "ACCESS_REQUEST_VERIFY_FAILED", v.text(), now());
            audit.log(actor, v.ok() ? "ACCESS_REQUEST_FULFILL" : "ACCESS_REQUEST_FULFILL_FAILED", "AccessRequest", req.getId(),
                    ticket.getNumber() + ": " + (already ? "already in" : "added to") + " " + group.getName() + ". " + v.text(), v.ok(), req.getEmployeeId());
            ObjectNode out = mapper.createObjectNode().put("group", group.getName()).put("added", !already);
            out.putObject("verification").put("ok", v.ok()).put("accessOk", v.accessOk()).put("level", v.level()).put("text", v.text());
            return out;
        });
    }

    /** Temporary access ends on time (heartbeat): FULFILLED with a passed expiry → EXPIRED, and the approved group is left. */
    public int expireTemporaryAccess(Instant now) {
        return tx.execute(s -> {
            List<AccessRequest> due = db.list("from AccessRequest r where r.environmentId = :env and r.status = 'FULFILLED' and r.accessExpiresAt <= :now order by r.id",
                    AccessRequest.class, "now", now);
            if (due.isEmpty()) return 0;
            SimActor system = systemOperators.system();
            for (AccessRequest r : due) {
                int count = db.update("update AccessRequest r set r.status = 'EXPIRED', r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.status = 'FULFILLED'",
                        "now", now, "id", r.getId());
                if (count == 0 || r.getGroupId() == null) continue;
                db.first("from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", GroupMembership.class, "e", r.getEmployeeId(), "g",
                        r.getGroupId()).ifPresent(db::remove);
                FileShare share = db.find(FileShare.class, r.getShareId());
                Employee employee = db.find(Employee.class, r.getEmployeeId());
                audit.log(system, "ACCESS_REQUEST_EXPIRED", "AccessRequest", r.getId(), "Temporary " + r.getLevel() + " access to " + share.getUncPath() + " for "
                        + employee.getUsername() + " expired; removed from " + r.getGroupName(), true, r.getEmployeeId());
            }
            db.flush();
            return due.size();
        });
    }

    /** Service Desk side panel. Call inside a transaction. */
    public ObjectNode accessRequestForStaff(String ticketId, SimActor actor) {
        ObjectNode o = byTicket(ticketId);
        if (o == null) return null;
        AccessRequest req = resolution.accessRequestFor(ticketId);
        Rights rights = decisionRights(actor, req);
        var current = access.effectiveShareAccess(req.getEmployeeId(), req.getShareId());
        o.put("levelLabel", label(req.getLevel())).put("currentAccess", label(current.level())).put("canDecide", rights.ok()).put("decideMode", rights.mode())
                .put("decideBlockedReason", rights.ok() ? null : rights.reason()).put("canFulfill", "APPROVED".equals(req.getStatus()) && actor.role() != SimRole.EMPLOYEE);
        return o;
    }

    public Map<String, Object> staffView(String ticketId, SimActor actor) {
        return tx.execute(s -> {
            java.util.LinkedHashMap<String, Object> out = new java.util.LinkedHashMap<>();
            out.put("request", accessRequestForStaff(ticketId, actor));
            out.put("myApprovals", pendingApprovalsFor(actor).size());
            return out;
        });
    }

    public AccessRequest requestForTicket(String ticketId) {
        return tx.execute(s -> resolution.accessRequestFor(ticketId));
    }

    public ObjectNode staffPanel(String ticketId, SimActor actor) {
        return tx.execute(s -> accessRequestForStaff(ticketId, actor));
    }

    public ArrayNode requestableSharesFor(String employeeId) {
        return tx.execute(s -> requestableShares(employeeId));
    }

    public ArrayNode pendingApprovals(SimActor actor) {
        return tx.execute(s -> pendingApprovalsFor(actor));
    }
}
