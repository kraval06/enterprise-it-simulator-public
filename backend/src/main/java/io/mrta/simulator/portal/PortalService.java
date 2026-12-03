package io.mrta.simulator.portal;

import io.mrta.simulator.automation.AutomationService;
import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EmployeeNotification;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.identity.AccountPolicyService;
import io.mrta.simulator.identity.EmployeeService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.PortalActor;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimPasswordPolicy;
import io.mrta.simulator.simidentity.SimRole;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.TicketResolutionService;
import io.mrta.simulator.tickets.TicketService;
import io.mrta.simulator.timeline.TicketEventService;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of portalService.ts: the limited employee persona. An employee sees only their own tickets (customer-visible
 * comments only), their own devices and their own account status; nothing else is reachable. Also the admin side:
 * portal account management.
 */
@Service
public class PortalService {

    public static final List<String> PORTAL_CATEGORIES = List.of("Hardware", "Software", "Account Access", "Network", "Printing", "Email", "Other");
    private static final Map<String, String> URGENCY_PRIORITY = Map.of("Low", "P4", "Medium", "P3", "High", "P2");
    private static final Map<String, Integer> SLA_HOURS = Map.of("P2", 8, "P3", 24, "P4", 72);
    private static final Pattern IT_ONLY_NOTE = Pattern.compile("^(AD group|Verification detail):");

    private final Db db;
    private final AccountPolicyService accounts;
    private final EmployeeService employees;
    private final PortalIntakeService intake;
    private final AutomationService automation;
    private final ResolutionValidator validator;
    private final TicketService tickets;
    private final TicketEventService events;
    private final SimAuditService audit;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;
    private final BCryptPasswordEncoder bcrypt = new BCryptPasswordEncoder(10);

    public PortalService(Db db, AccountPolicyService accounts, EmployeeService employees, PortalIntakeService intake, AutomationService automation,
            ResolutionValidator validator, TicketService tickets, TicketEventService events, SimAuditService audit, ObjectMapper mapper, PlatformTransactionManager txm) {
        this.db = db;
        this.accounts = accounts;
        this.employees = employees;
        this.intake = intake;
        this.automation = automation;
        this.validator = validator;
        this.tickets = tickets;
        this.events = events;
        this.audit = audit;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
    }

    private <T> T inTx(java.util.function.Supplier<T> work) {
        return tx.execute(s -> work.get());
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    private static boolean blank(String s) {
        return s == null || s.strip().isEmpty();
    }

    /** The notes as the requester sees them (no group names or technical detail). */
    public static String employeeSafeNotes(String notes) {
        if (notes == null) return null;
        return java.util.Arrays.stream(notes.split("\n", -1)).filter(l -> !IT_ONLY_NOTE.matcher(l).find()).collect(Collectors.joining("\n"));
    }

    // ── employee-facing ──

    public ObjectNode me(PortalActor me) {
        if (me.mustChangePassword())
            return mapper.createObjectNode().put("mustChangePassword", true).put("displayName", me.employee().getDisplayName()).put("username", me.actor().username());
        ObjectNode out = mapper.createObjectNode().put("mustChangePassword", false);
        out.setAll(portalOverview(me.employee().getId()));
        return out;
    }

    public ObjectNode portalOverview(String employeeId) {
        return inTx(() -> {
            Employee e = db.require(Employee.class, employeeId, "Employee");
            Department dept = e.getDepartmentId() != null ? db.find(Department.class, e.getDepartmentId()) : null;
            Employee manager = e.getManagerId() != null ? db.find(Employee.class, e.getManagerId()) : null;
            var ad = accounts.accountStatus(e);
            ObjectNode out = mapper.createObjectNode();
            out.putObject("profile").put("displayName", e.getDisplayName()).put("jobTitle", e.getJobTitle()).put("department", dept != null ? dept.getName() : null)
                    .put("email", e.getEmail()).put("username", e.getUsername()).put("officeLocation", e.getOfficeLocation()).put("phoneExtension", e.getPhoneExtension())
                    .put("manager", manager != null ? manager.getDisplayName() : null);
            ObjectNode account = out.putObject("account");
            account.put("passwordLastSet", iso(e.getAdPasswordLastSet())).put("passwordExpires", ad.passwordExpires()).put("passwordExpired", ad.passwordExpired())
                    .put("mfaRegistered", e.isEntraMfaRegistered());
            ArrayNode licenses = account.putArray("licenses");
            // Prisma include through the (employeeId, licenseId) unique index: license id order.
            db.list("select l from LicenseAssignment a, License l where a.environmentId = :env and l.environmentId = :env and l.id = a.licenseId and a.employeeId = :e"
                    + " order by a.licenseId, a.id", License.class, "e", employeeId).forEach(l -> licenses.add(l.getSkuName()));
            ArrayNode devices = out.putArray("devices");
            List<Device> ds = new ArrayList<>(db.list("from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false order by d.id", Device.class,
                    "e", employeeId));
            ds.sort(Comparator.comparing(Device::getHostname));
            for (Device d : ds)
                devices.addObject().put("id", d.getId()).put("hostname", d.getHostname()).put("deviceType", d.getDeviceType()).put("osVersion", d.getOsVersion())
                        .put("onlineStatus", d.getOnlineStatus()).put("complianceStatus", d.getComplianceStatus()).put("lastCheckIn", iso(d.getLastCheckIn()));
            out.set("tickets", ownTickets(employeeId));
            return out;
        });
    }

    private ArrayNode ownTickets(String employeeId) {
        ArrayNode out = mapper.createArrayNode();
        for (Ticket t : db.top(100, "from Ticket t where t.environmentId = :env and t.requestingEmployeeId = :e order by t.createdAt desc, t.id", Ticket.class, "e", employeeId))
            out.addObject().put("id", t.getId()).put("number", t.getNumber()).put("type", t.getType()).put("shortDescription", t.getShortDescription())
                    .put("status", t.getStatus()).put("priority", t.getPriority()).put("tracking", PortalIntakeService.trackingFor(t).mode())
                    .put("createdAt", iso(t.getCreatedAt())).put("updatedAt", iso(t.getUpdatedAt()));
        return out;
    }

    public ArrayNode listOwnTickets(String employeeId) {
        return inTx(() -> ownTickets(employeeId));
    }

    private Ticket ownTicket(String employeeId, String ticketId) {
        Ticket t = ticketId == null ? null : db.find(Ticket.class, ticketId);
        if (t == null || !employeeId.equals(t.getRequestingEmployeeId())) throw ApiException.status(404, "Ticket not found.");
        return t;
    }

    /** One of the employee's own tickets: public comments only; no internal notes, checks or scenario data. */
    public ObjectNode getOwnTicket(String employeeId, String ticketId) {
        return inTx(() -> {
            Ticket t = ownTicket(employeeId, ticketId);
            SimOperator tech = t.getAssignedTechnicianId() != null ? db.find(SimOperator.class, t.getAssignedTechnicianId()) : null;
            Device device = t.getAffectedDeviceId() != null ? db.find(Device.class, t.getAffectedDeviceId()) : null;
            boolean done = "RESOLVED".equals(t.getStatus()) || "CLOSED".equals(t.getStatus());
            ObjectNode o = mapper.createObjectNode();
            o.put("id", t.getId()).put("number", t.getNumber()).put("type", t.getType()).put("shortDescription", t.getShortDescription()).put("description", t.getDescription())
                    .put("status", t.getStatus()).put("priority", t.getPriority()).put("category", t.getCategory()).put("device", device != null ? device.getHostname() : null)
                    .put("assignedTo", tech != null ? tech.getDisplayName() : null).put("createdAt", iso(t.getCreatedAt())).put("resolvedAt", iso(t.getResolvedAt()))
                    .put("closedAt", iso(t.getClosedAt())).put("autoCloseAt", iso(t.getAutoCloseAt())).put("archived", t.isArchived());
            var tracking = PortalIntakeService.trackingFor(t);
            o.putObject("tracking").put("mode", tracking.mode()).put("label", tracking.label());
            o.put("resolutionNotes", done ? ("Access Request".equals(t.getSubcategory()) ? employeeSafeNotes(t.getResolutionNotes()) : t.getResolutionNotes()) : null);
            String resolvedBy = !done ? null : "SYSTEM".equals(t.getResolvedByType()) ? "Resolved automatically when IT's checks confirmed the fix"
                    : "AUTOMATION".equals(t.getResolvedByType()) ? "Resolved by " + t.getResolvedByName() + " (automated workflow) after IT's checks verified the fix"
                            : t.getResolvedByName() != null && !t.getResolvedByName().isEmpty() ? "Resolved by " + t.getResolvedByName() : null;
            o.put("resolvedBy", resolvedBy).put("fixedBy", done ? t.getCorrectiveActionByName() : null).put("canReopen", "RESOLVED".equals(t.getStatus()) && !t.isArchived())
                    .put("reopenCount", t.getReopenCount());
            ArrayNode comments = o.putArray("comments");
            for (TicketComment c : db.list("from TicketComment c where c.environmentId = :env and c.ticketId = :t and c.visibility = 'CUSTOMER' order by c.createdAt, c.id",
                    TicketComment.class, "t", t.getId()))
                comments.addObject().put("id", c.getId()).put("authorName", c.getAuthorName()).put("authorType", c.getAuthorType()).put("body", c.getBody())
                        .put("createdAt", iso(c.getCreatedAt()));
            return o;
        });
    }

    /** Body fields as legacy reads them (input.x?.trim() etc.); null when absent or not a string where text is needed. */
    public record NewReport(String type, String shortDescription, String description, String category, String urgency, String deviceId, boolean confirmTopic) {
    }

    public ObjectNode createPortalTicket(PortalActor me, NewReport in) {
        Employee employee = me.employee();
        String shortDescription = in.shortDescription() == null ? "" : in.shortDescription().strip();
        String description = in.description() == null ? "" : in.description().strip();
        if (shortDescription.length() < 5 || shortDescription.length() > 160) throw ApiException.status(400, "Give the request a short summary (5–160 characters).");
        if (description.length() < 10) throw ApiException.status(400, "Describe the problem or request (at least 10 characters).");
        if (in.category() == null || !PORTAL_CATEGORIES.contains(in.category())) throw ApiException.status(400, "Category must be one of: " + String.join(", ", PORTAL_CATEGORIES) + ".");
        String urgency = in.urgency() != null && URGENCY_PRIORITY.containsKey(in.urgency()) ? in.urgency() : "Medium";
        String deviceId = null;
        if (in.deviceId() != null && !in.deviceId().isEmpty()) {
            Device d = inTx(() -> db.find(Device.class, in.deviceId()));
            if (d == null || !employee.getId().equals(d.getAssignedEmployeeId())) throw ApiException.status(400, "You can only choose one of your own devices.");
            deviceId = d.getId();
        }
        String priority = URGENCY_PRIORITY.get(urgency);
        var result = intake.intakePortalReport(employee, me.actor(), new PortalIntakeService.PortalReport("REQ".equals(in.type()) ? "REQ" : "INC", shortDescription,
                description, in.category(), priority, urgency, SLA_HOURS.get(priority), deviceId, in.confirmTopic()));
        Ticket ticket = result.ticket();
        // Automated Support picks up tickets it can safely work; others wait for a technician.
        automation.queueAutomation(ticket.getId(), Instant.now());
        tx.executeWithoutResult(s -> audit.log(me.actor(), "PORTAL_TICKET_INTAKE", "Ticket", ticket.getId(),
                ticket.getNumber() + " submitted by " + employee.getUsername() + ": " + result.match(), true, employee.getId()));
        return getOwnTicket(employee.getId(), ticket.getId());
    }

    /** A public reply from the requester. Replying to a Pending User ticket hands it back to IT. */
    public ObjectNode addPortalComment(PortalActor me, String ticketId, String body) {
        Employee employee = me.employee();
        String text = body == null ? "" : body.strip();
        if (text.isEmpty()) throw ApiException.status(400, "Write a reply first.");
        if (text.length() > 4000) throw ApiException.status(400, "Replies are limited to 4000 characters.");
        tx.executeWithoutResult(s -> {
            Ticket t = ownTicket(employee.getId(), ticketId);
            if ("CLOSED".equals(t.getStatus()) || t.isArchived()) throw ApiException.status(409, "This ticket is closed. Submit a new request if you still need help.");
            db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(ticketId).setAuthorType("EMPLOYEE").setAuthorName(employee.getDisplayName()).setBody(text)
                    .setVisibility("CUSTOMER"));
            tickets.addActivity(ticketId, employee.getDisplayName(), "COMMENT_ADDED", "Requester replied via the portal");
            if ("PENDING_USER".equals(t.getStatus())) {
                db.update("update Ticket t set t.status = 'IN_PROGRESS', t.updatedAt = :now where t.environmentId = :env and t.id = :id and t.status = 'PENDING_USER'", "now",
                        Instant.now(), "id", ticketId);
                tickets.addActivity(ticketId, employee.getDisplayName(), "STATUS_CHANGED", "Pending User → In Progress (requester replied)");
            }
            audit.log(me.actor(), "PORTAL_COMMENT", "Ticket", ticketId, t.getNumber() + ": reply from " + employee.getUsername());
        });
        return getOwnTicket(employee.getId(), ticketId);
    }

    /** Live Technician Activity for the employee's OWN ticket (customer-visible events only). */
    public ObjectNode ownTicketTimeline(String employeeId, String ticketId, long afterId) {
        return inTx(() -> {
            ownTicket(employeeId, ticketId);
            return events.ticketTimeline(ticketId, false, afterId);
        });
    }

    /**
     * The requester says the problem isn't fixed (only while Resolved). If the validator still sees the fault as fixed,
     * automatic resolution is paused so the ticket can't bounce straight back to Resolved.
     */
    public ObjectNode reopenPortalTicket(PortalActor me, String ticketId, String reason) {
        Employee employee = me.employee();
        String text = reason == null ? "" : reason.strip();
        if (text.length() < 5) throw ApiException.status(400, "Tell IT what is still wrong (at least 5 characters).");
        tx.executeWithoutResult(s -> {
            Ticket t = ownTicket(employee.getId(), ticketId);
            if (t.isArchived() || "CLOSED".equals(t.getStatus())) throw ApiException.status(409, "This ticket is closed. Submit a new request if you still need help.");
            if (!"RESOLVED".equals(t.getStatus())) throw ApiException.status(409, "Only a resolved ticket can be reopened — this one is still open.");
            boolean stillFixed = t.getResolutionCheck() != null && !t.getResolutionCheck().isEmpty() && validator.validateResolution(t.getResolutionCheck()).ok();
            String previousNotes = t.getResolutionNotes();
            Instant now = Instant.now().truncatedTo(ChronoUnit.MILLIS);
            int count = db.update("update Ticket t set t.status = 'REOPENED', t.autoCloseAt = null, t.resolvedAt = null, t.resolutionVerified = false,"
                    + " t.reopenCount = t.reopenCount + 1, t.autoResolveSuspended = :susp, t.resolutionNotes = null, t.resolvedByType = null, t.resolvedByName = null,"
                    + " t.resolvedByOperatorId = null, t.correctiveActionByName = null, t.correctiveActionById = null, t.resolutionNotesBy = null, t.updatedAt = :now"
                    + " where t.environmentId = :env and t.id = :id and t.status = 'RESOLVED'", "susp", stillFixed, "now", now, "id", ticketId);
            if (count == 0) throw ApiException.status(409, "The ticket changed while you were reopening it — refresh and try again.");
            db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(ticketId).setAuthorType("EMPLOYEE").setAuthorName(employee.getDisplayName()).setBody(text)
                    .setVisibility("CUSTOMER"));
            db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(ticketId).setActor(employee.getDisplayName()).setAction("REOPENED_BY_REQUESTER")
                    .setDetails("Requester reopened the ticket from the portal: " + text).setTimestamp(now));
            if (previousNotes != null && !previousNotes.isEmpty())
                db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(ticketId).setActor(employee.getDisplayName()).setAction("RESOLUTION_WITHDRAWN")
                        .setDetails("Previous resolution notes (no longer valid):\n" + previousNotes).setTimestamp(now));
            if (stillFixed)
                db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(ticketId).setAuthorType("SYSTEM").setAuthorName("Portal Intake").setVisibility("INTERNAL")
                        .setBody("The requester says the problem persists, but the automated check still passes. Automatic resolution is paused for this ticket: investigate"
                                + " with the requester, then resolve it manually with notes."));
            audit.log(me.actor(), "TICKET_REOPENED_BY_REQUESTER", "Ticket", ticketId,
                    t.getNumber() + ": reopened from the portal" + (stillFixed ? " (automatic resolution paused: check still passes)" : ""), true, employee.getId());
            db.flush();
        });
        return getOwnTicket(employee.getId(), ticketId);
    }

    /**
     * The employee changes their own (domain) password: AD "password last set", an Entra sync, and their other portal
     * sign-ins end. Returns when sessions were revoked, so the caller can keep its own.
     */
    public Instant changePortalPassword(SimActor actor, String currentPassword, String newPassword) {
        SimOperator me = inTx(() -> db.require(SimOperator.class, actor.id(), "Operator"));
        if (!bcrypt.matches(currentPassword == null ? "" : currentPassword, me.getPasswordHash())) {
            audit.logIndependently(actor, "PORTAL_PASSWORD_CHANGE", "Operator", me.getId(), "Rejected: current password incorrect", false, null);
            throw ApiException.status(400, "Your current password is incorrect.");
        }
        String policy = SimPasswordPolicy.error(newPassword == null ? "" : newPassword);
        if (policy != null) throw ApiException.status(400, policy);
        if (newPassword.equals(currentPassword)) throw ApiException.status(400, "The new password must be different from the current one.");
        return inTx(() -> {
            Instant now = Instant.now();
            SimOperator op = db.require(SimOperator.class, actor.id(), "Operator");
            op.setPasswordHash(bcrypt.encode(newPassword)).setMustChangePassword(false).setSessionsRevokedAt(now);
            Employee e = db.require(Employee.class, op.getEmployeeId(), "Employee");
            e.setAdPasswordLastSet(now).setAdBadPasswordCount(0).setUpdatedAt(now);
            employees.syncToEntra(op.getEmployeeId());
            // Only one sign-in per login is tracked, so "other sessions" is always 0 here.
            audit.log(actor, "PORTAL_PASSWORD_CHANGE", "Employee", op.getEmployeeId(), "Password changed via the portal; 0 other session(s) ended");
            return now;
        });
    }

    public ArrayNode notificationsFor(String employeeId) {
        return inTx(() -> {
            ArrayNode out = mapper.createArrayNode();
            for (EmployeeNotification n : db.top(30, "from EmployeeNotification n where n.environmentId = :env and n.employeeId = :e order by n.createdAt desc, n.id",
                    EmployeeNotification.class, "e", employeeId))
                out.add(mapper.valueToTree(n));
            return out;
        });
    }

    public void markNotificationRead(String id, String employeeId) {
        tx.executeWithoutResult(s -> db.update("update EmployeeNotification n set n.readAt = :now where n.environmentId = :env and n.id = :id and n.employeeId = :e"
                + " and n.readAt is null", "now", Instant.now(), "id", id, "e", employeeId));
    }

    // ── admin: portal account management ──

    public ArrayNode listPortalAccounts() {
        return inTx(() -> {
            ArrayNode out = mapper.createArrayNode();
            List<SimOperator> rows = new ArrayList<>(db.list("from SimOperator o where o.environmentId = :env and o.role = :r and o.deletedAt is null order by o.id",
                    SimOperator.class, "r", SimRole.EMPLOYEE));
            rows.sort(Comparator.comparing(SimOperator::getUsername));
            for (SimOperator o : rows) {
                ObjectNode a = out.addObject().put("id", o.getId()).put("username", o.getUsername()).put("displayName", o.getDisplayName())
                        .put("mustChangePassword", o.isMustChangePassword()).put("disabledAt", iso(o.getDisabledAt())).put("createdAt", iso(o.getCreatedAt()));
                Employee e = o.getEmployeeId() != null ? db.find(Employee.class, o.getEmployeeId()) : null;
                a.set("employee", e == null ? null : mapper.createObjectNode().put("id", e.getId()).put("displayName", e.getDisplayName()).put("jobTitle", e.getJobTitle())
                        .put("adEnabled", e.isAdEnabled()).put("adLockedOut", e.isAdLockedOut()));
            }
            return out;
        });
    }

    /** Creates a portal login for an employee with an initial password they must change at first sign-in. */
    public ObjectNode createPortalAccount(String employeeId, String initialPassword, SimActor actor) {
        return inTx(() -> {
            Employee e = employeeId == null || employeeId.isEmpty() ? null : db.find(Employee.class, employeeId);
            if (e == null) throw ApiException.status(404, "Employee not found.");
            if (db.count("select count(o) from SimOperator o where o.environmentId = :env and o.employeeId = :e", "e", e.getId()) > 0)
                throw ApiException.status(409, e.getDisplayName() + " already has a portal account.");
            if ("TERMINATED".equals(e.getEmploymentStatus())) throw ApiException.status(400, "Terminated employees can't be given a portal account.");
            if (db.count("select count(o) from SimOperator o where o.environmentId = :env and o.username = :u", "u", e.getUsername()) > 0)
                throw ApiException.status(409, "The username \"" + e.getUsername() + "\" is already used by a staff login.");
            String policy = SimPasswordPolicy.error(initialPassword == null ? "" : initialPassword);
            if (policy != null) throw ApiException.status(400, policy);
            SimOperator op = db.persist(new SimOperator(Db.env(), Ids.newId(), e.getUsername(), bcrypt.encode(initialPassword), e.getDisplayName(), SimRole.EMPLOYEE)
                    .setEmployeeId(e.getId()).setMustChangePassword(true));
            audit.log(actor, "CREATE_PORTAL_ACCOUNT", "Employee", e.getId(), "Portal account " + op.getUsername() + " created (must change password at first sign-in)");
            return mapper.createObjectNode().put("id", op.getId()).put("username", op.getUsername());
        });
    }

    private SimOperator portalAccount(String operatorId) {
        SimOperator op = operatorId == null || operatorId.isEmpty() ? null : db.find(SimOperator.class, operatorId);
        if (op == null || op.getRole() != SimRole.EMPLOYEE) throw ApiException.status(404, "Portal account not found.");
        return op;
    }

    /** Sets a new temporary password; the employee must change it, and existing sign-ins end. */
    public void resetPortalPassword(String operatorId, String newPassword, SimActor actor) {
        tx.executeWithoutResult(s -> {
            SimOperator op = portalAccount(operatorId);
            String policy = SimPasswordPolicy.error(newPassword == null ? "" : newPassword);
            if (policy != null) throw ApiException.status(400, policy);
            op.setPasswordHash(bcrypt.encode(newPassword)).setMustChangePassword(true).setSessionsRevokedAt(Instant.now());
            audit.log(actor, "RESET_PORTAL_PASSWORD", "Employee", op.getEmployeeId(), "Temporary password set for " + op.getUsername() + "; must change at next sign-in");
        });
    }

    public void deletePortalAccount(String operatorId, SimActor actor) {
        tx.executeWithoutResult(s -> {
            SimOperator op = portalAccount(operatorId);
            // The database applies legacy's onDelete rules: training attempts and bookmarks go, audit rows keep their history.
            db.remove(op);
            audit.log(actor, "DELETE_PORTAL_ACCOUNT", "Employee", op.getEmployeeId(), "Portal account " + op.getUsername() + " deleted");
        });
    }
}
