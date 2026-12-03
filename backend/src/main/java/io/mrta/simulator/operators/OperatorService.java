package io.mrta.simulator.operators;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.MajorIncident;
import io.mrta.simulator.domain.model.MajorIncidentUpdate;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.identity.AccountLifecycleService;
import io.mrta.simulator.identity.EmployeeService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimPasswordPolicy;
import io.mrta.simulator.simidentity.SimRole;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Port of operatorService.ts and the login half of accountLifecycleService.ts: staff logins (ADMIN / TECHNICIAN). Remove
 * access (AD), delete login (archive) and offboard (HR) stay distinct; devices and asset history are never deleted.
 *
 * <p>Legacy deletes Session rows; here a simulated sign-in lives in the platform HTTP session, so "ending sessions" sets
 * sessionsRevokedAt (every sign-in before it is refused) and the count is whether the login was signed in.
 */
@Service
@Transactional
public class OperatorService {

    private static final Pattern USERNAME = Pattern.compile("^[a-z][a-z0-9.-]{1,31}$");
    static final List<String> ACTIVE_STATUSES = List.of("NEW", "ASSIGNED", "IN_PROGRESS", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL", "REOPENED");
    static final List<String> PENDING = List.of("PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL");
    static final List<String> DONE = List.of("RESOLVED", "CLOSED");
    /** "Active staff": not system, not archived, ADMIN or TECHNICIAN. */
    static final String ACTIVE_STAFF = "o.environmentId = :env and o.system = false and o.deletedAt is null and o.role in ('ADMIN', 'TECHNICIAN')";
    /** Usable staff: active, not disabled, and the linked employee (if any) not terminated. */
    static final String USABLE_STAFF = ACTIVE_STAFF + " and o.disabledAt is null and (o.staffEmployeeId is null or exists (select 1 from Employee e where"
            + " e.environmentId = :env and e.id = o.staffEmployeeId and e.employmentStatus <> 'TERMINATED'))";

    private final Db db;
    private final SimAuditService audit;
    private final StaffProvisioningService staff;
    private final EmployeeService employees;
    private final AccountLifecycleService lifecycle;
    private final BCryptPasswordEncoder bcrypt = new BCryptPasswordEncoder(10);

    public OperatorService(Db db, SimAuditService audit, StaffProvisioningService staff, EmployeeService employees, AccountLifecycleService lifecycle) {
        this.db = db;
        this.audit = audit;
        this.staff = staff;
        this.employees = employees;
        this.lifecycle = lifecycle;
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    private static ApiException bad(String message) {
        return ApiException.status(400, message);
    }

    /** AccountLifecycleError (409 on the lifecycle actions, 404 on its impact read). */
    static ApiException lifecycleError(String message) {
        return ApiException.status(409, message);
    }

    // ── reads ──

    @Transactional(readOnly = true)
    public List<Map<String, Object>> listOperators() {
        List<Map<String, Object>> out = new ArrayList<>();
        for (SimOperator o : db.list("from SimOperator o where " + ACTIVE_STAFF + " order by o.username", SimOperator.class)) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("id", o.getId());
            row.put("username", o.getUsername());
            row.put("displayName", o.getDisplayName());
            row.put("role", o.getRole().name());
            row.put("createdAt", iso(o.getCreatedAt()));
            row.put("disabledAt", iso(o.getDisabledAt()));
            Employee e = o.getStaffEmployeeId() == null ? null : db.find(Employee.class, o.getStaffEmployeeId());
            if (e == null) {
                row.put("employee", null);
            } else {
                Map<String, Object> emp = new LinkedHashMap<>();
                emp.put("id", e.getId());
                emp.put("employeeNumber", e.getEmployeeNumber());
                emp.put("jobTitle", e.getJobTitle());
                emp.put("adEnabled", e.isAdEnabled());
                emp.put("computers", db.list("select d.hostname from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false order by d.id",
                        String.class, "e", e.getId()));
                row.put("employee", emp);
            }
            out.add(row);
        }
        return out;
    }

    /** Employees that can be linked to a new staff login (active, not already staff). */
    @Transactional(readOnly = true)
    public List<Map<String, Object>> linkableEmployees() {
        List<Map<String, Object>> out = new ArrayList<>();
        for (Employee e : db.list("from Employee e where e.environmentId = :env and e.employmentStatus <> 'TERMINATED' and e.deletedAt is null and not exists"
                + " (select 1 from SimOperator o where o.environmentId = :env and o.staffEmployeeId = e.id) order by e.displayName, e.id", Employee.class)) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("id", e.getId());
            row.put("displayName", e.getDisplayName());
            row.put("username", e.getUsername());
            row.put("employeeNumber", e.getEmployeeNumber());
            row.put("jobTitle", e.getJobTitle());
            Department d = e.getDepartmentId() == null ? null : db.find(Department.class, e.getDepartmentId());
            row.put("department", d == null ? null : Map.of("name", d.getName()));
            out.add(row);
        }
        return out;
    }

    // ── create ──

    public record CreateInput(String username, String password, SimRole role, String firstName, String lastName, String linkEmployeeId, String jobTitle,
            String displayName) {
    }

    /** Creates the login and its whole identity in one transaction; if any step fails, nothing is kept. */
    public Map<String, Object> createOperator(CreateInput in, SimActor actor) {
        String username = in.username().strip().toLowerCase(Locale.ROOT);
        if (!USERNAME.matcher(username).matches()) throw bad("Username must be 2–32 characters: lowercase letters, digits, dots or hyphens, starting with a letter.");
        if (db.count("select count(o) from SimOperator o where o.environmentId = :env and o.username = :u", "u", username) > 0) {
            throw bad("An operator with username \"" + username + "\" already exists.");
        }
        String policy = SimPasswordPolicy.error(in.password());
        if (policy != null) throw bad(policy);
        SimRole role = in.role() == SimRole.ADMIN ? SimRole.ADMIN : SimRole.TECHNICIAN;
        List<String> titles = StaffProvisioningService.STAFF_JOB_TITLES.get(role);
        if (in.jobTitle() != null && !titles.contains(in.jobTitle())) throw bad("Job title must be one of: " + String.join(", ", titles) + ".");
        Employee link = in.linkEmployeeId() == null ? null : db.find(Employee.class, in.linkEmployeeId());
        if (in.linkEmployeeId() != null && link == null) throw bad("The employee to link no longer exists.");
        String firstName = in.firstName() == null ? null : in.firstName().strip();
        String lastName = in.lastName() == null ? "" : in.lastName().strip();
        boolean hasFirst = firstName != null && !firstName.isEmpty();
        if (link == null && !hasFirst && (in.displayName() == null || in.displayName().strip().isEmpty())) {
            throw bad("Enter the person's first and last name, or choose an existing employee to link.");
        }
        String displayName = link != null ? link.getDisplayName() : hasFirst ? (lastName.isEmpty() ? firstName : firstName + " " + lastName) : in.displayName().strip();

        SimOperator op = db.persist(new SimOperator(Db.env(), Ids.newId(), username, bcrypt.encode(in.password()), displayName, role));
        db.flush();
        StaffProvisioningService.Result identity = staff.ensureStaffIdentity(op.getId(),
                new StaffProvisioningService.Input(firstName, lastName, in.jobTitle(), link != null ? link.getId() : null));
        staff.evaluateProvisionedDevice(identity.deviceId());
        String employeeId = identity.employee().getId();
        audit.log(actor, "CREATE_OPERATOR", "Operator", op.getId(), op.getUsername() + " created with role " + op.getRole(), true, employeeId);
        audit.log(actor, "PROVISION_STAFF_IDENTITY", "Employee", employeeId, op.getUsername() + ": " + String.join("; ", identity.steps()), true, op.getId());
        if (!identity.capacityChanges().isEmpty()) audit.log(actor, "LICENSE_CAPACITY_ADJUST", "License", "*", identity.capacityChanges());
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", op.getId());
        out.put("username", op.getUsername());
        out.put("displayName", op.getDisplayName());
        out.put("role", op.getRole().name());
        out.put("createdAt", iso(op.getCreatedAt()));
        out.put("employeeId", employeeId);
        out.put("steps", identity.steps());
        return out;
    }

    // ── guards ──

    SimOperator loadManagedStaff(String operatorId) {
        SimOperator target = operatorId == null ? null : db.find(SimOperator.class, operatorId);
        if (target == null || target.getDeletedAt() != null) throw bad("That account no longer exists.");
        if (target.isSystem()) throw bad("The System Monitoring account is not a real login and cannot be managed here.");
        if (target.getRole() == SimRole.EMPLOYEE) throw bad("Employee portal accounts are managed under Admin Control Panel > Portal Accounts.");
        return target;
    }

    /** Throws (with the given status) if removing operatorId as an administrator would leave none who can sign in. */
    void assertAnotherAdmin(String operatorId, String verb, int status) {
        long others = db.count("select count(o) from SimOperator o where " + USABLE_STAFF + " and o.role = 'ADMIN' and o.id <> :id", "id", operatorId);
        if (others == 0) throw ApiException.status(status, "Cannot " + verb + " the last administrator account — create or promote another administrator first.");
    }

    // ── role ──

    public Map<String, Object> setOperatorRole(String operatorId, SimRole role, SimActor actor) {
        if (operatorId.equals(actor.id()) && role != SimRole.ADMIN) throw bad("You cannot demote your own currently-signed-in account.");
        SimOperator target = loadManagedStaff(operatorId);
        if (target.getRole() == SimRole.ADMIN && role != SimRole.ADMIN) assertAnotherAdmin(operatorId, "demote", 400);
        target.setRole(role);
        db.flush();
        List<String> groups = staff.applyRoleGroups(operatorId, role);
        audit.log(actor, "CHANGE_OPERATOR_ROLE", "Operator", operatorId,
                target.getUsername() + " role set to " + role + (groups.isEmpty() ? "" : " (groups: " + String.join(", ", groups) + ")"));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", target.getId());
        out.put("username", target.getUsername());
        out.put("displayName", target.getDisplayName());
        out.put("role", target.getRole().name());
        return out;
    }

    // ── delete login ──

    private long assignedCount(String operatorId, List<String> statuses) {
        return db.count("select count(t) from Ticket t where t.environmentId = :env and t.assignedTechnicianId = :o and t.archived = false and t.status in :s", "o",
                operatorId, "s", statuses);
    }

    private long openIncidents(String operatorId) {
        return db.count("select count(i) from MajorIncident i where i.environmentId = :env and i.ownerId = :o and i.status not in ('RESOLVED', 'CLOSED')", "o", operatorId);
    }

    /** What deleting a login would do, for the confirmation dialog. */
    @Transactional(readOnly = true)
    public Map<String, Object> deletionImpact(String operatorId) {
        SimOperator target = loadManagedStaff(operatorId);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("username", target.getUsername());
        out.put("displayName", target.getDisplayName());
        out.put("returnedTickets", assignedCount(operatorId, ACTIVE_STATUSES));
        out.put("pendingTickets", assignedCount(operatorId, PENDING));
        out.put("keptTickets", assignedCount(operatorId, DONE));
        out.put("incidents", openIncidents(operatorId));
        out.put("hasEmployee", target.getStaffEmployeeId() != null);
        return out;
    }

    public record Archived(int returnedTickets, int incidents, int sessionsEnded) {
    }

    /** Ends every sign-in of the login; returns how many were current (0 or 1: one per signed-in login). */
    static int endSessions(SimOperator op, Instant now) {
        int ended = op.getSignedInUntil() != null && op.getSignedInUntil().isAfter(now) ? 1 : 0;
        op.setSessionsRevokedAt(now).setSignedInUntil(null);
        return ended;
    }

    /** The shared core of Remove Login and Permanently Delete (caller's transaction). */
    Archived archiveLogin(SimOperator target, SimActor actor, Instant now, String why) {
        String operatorId = target.getId();
        int returned = 0;
        for (Ticket t : db.list("from Ticket t where t.environmentId = :env and t.assignedTechnicianId = :o and t.archived = false and t.status in :s order by t.id",
                Ticket.class, "o", operatorId, "s", ACTIVE_STATUSES)) {
            String from = t.getStatus();
            String status = "ASSIGNED".equals(from) || "IN_PROGRESS".equals(from) ? "NEW" : from;
            // Conditional on the assignee, so a concurrent reassignment is never overwritten.
            int moved = db.update("update Ticket t set t.assignedTechnicianId = null, t.status = :s, t.updatedAt = :now where t.environmentId = :env and t.id = :id"
                    + " and t.assignedTechnicianId = :o", "s", status, "now", Instant.now(), "id", t.getId(), "o", operatorId);
            if (moved == 0) continue;
            returned++;
            String details = "Returned to the Unassigned queue: " + target.getDisplayName() + " (" + target.getUsername() + ")'s " + why
                    + (status.equals(from) ? "" : "; status " + from + " → " + status) + ".";
            db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(t.getId()).setActor(actor.displayName()).setAction("UNASSIGNED").setDetails(details));
            audit.log(actor, "TICKET_AUTO_UNASSIGNED", "Ticket", t.getId(), t.getNumber() + ": " + details, true, operatorId);
        }
        List<MajorIncident> incidents = db.list("from MajorIncident i where i.environmentId = :env and i.ownerId = :o and i.status not in ('RESOLVED', 'CLOSED') order by i.id",
                MajorIncident.class, "o", operatorId);
        for (MajorIncident inc : incidents) {
            inc.setOwnerId(null).setOwnerName(null);
            db.persist(new MajorIncidentUpdate(Db.env(), Ids.newId()).setIncidentId(inc.getId()).setKind("SYSTEM")
                    .setBody(target.getDisplayName() + "'s " + why + "; the incident has no owner until someone takes ownership.").setAuthorName("System"));
        }
        int sessions = endSessions(target, now);
        // The username is freed for reuse; the original is kept for history and audit.
        target.setDeletedAt(now).setDeletedUsername(target.getUsername()).setUsername("deleted~" + operatorId).setPasswordHash("!").setMustChangePassword(false);
        db.flush();
        return new Archived(returned, incidents.size(), sessions);
    }

    /** "Delete" a staff login: archives it in one transaction. */
    public Archived deleteOperator(String operatorId, SimActor actor) {
        if (operatorId.equals(actor.id())) throw bad("You cannot delete your own currently-signed-in account.");
        SimOperator target = loadManagedStaff(operatorId);
        if (target.getRole() == SimRole.ADMIN) assertAnotherAdmin(operatorId, "delete", 400);
        String username = target.getUsername();
        Archived r = archiveLogin(target, actor, Instant.now(), "account was deleted");
        audit.log(actor, "DELETE_OPERATOR", "Operator", operatorId, username + " (" + target.getDisplayName() + ") login deleted; " + r.returnedTickets()
                + " ticket(s) returned to the Unassigned queue, " + r.incidents() + " incident(s) unowned, " + r.sessionsEnded()
                + " session(s) ended. Employee record and history kept.", true, target.getStaffEmployeeId());
        return r;
    }

    // ── passwords ──

    /** An administrator sets a new password for another staff login; that login's sessions end. */
    public int resetOperatorPassword(String operatorId, String newPassword, SimActor actor) {
        if (actor.role() != SimRole.ADMIN) throw bad("Administrator privileges required");
        if (operatorId.equals(actor.id())) throw bad("Change your own password from Start > Password, which asks for your current one.");
        SimOperator target = loadManagedStaff(operatorId);
        String policy = SimPasswordPolicy.error(newPassword);
        if (policy != null) throw bad(policy);
        Instant now = Instant.now();
        target.setPasswordHash(bcrypt.encode(newPassword));
        int sessions = endSessions(target, now);
        String employee = null;
        if (target.getStaffEmployeeId() != null) {
            Employee e = db.find(Employee.class, target.getStaffEmployeeId());
            if (e == null) throw bad("No Employee found");
            e.setAdPasswordLastSet(now).setAdBadPasswordCount(0).setAdLockedOut(false).setUpdatedAt(now);
            if (e.isEntraSynced()) e.setEntraLastSync(now);
            employee = e.getUsername();
        }
        db.flush();
        audit.log(actor, "OPERATOR_PASSWORD_RESET", "Operator", operatorId, "Password reset for " + target.getUsername() + " by " + actor.username() + "; " + sessions
                + " sign-in session(s) ended" + (employee != null ? "; AD password last set updated for " + employee + " and synced to Entra" : ""), true,
                target.getStaffEmployeeId());
        return sessions;
    }

    /**
     * Start menu > Password: the signed-in operator changes their own password. Every other sign-in ends; returns the
     * revocation instant so the caller can keep the current sign-in valid.
     */
    public Instant changeOwnPassword(SimActor actor, String currentPassword, String newPassword) {
        SimOperator me = db.find(SimOperator.class, actor.id());
        if (me == null) throw ApiException.status(404, "No Operator found");
        if (!bcrypt.matches(currentPassword, me.getPasswordHash())) {
            audit.logIndependently(actor, "OPERATOR_PASSWORD_CHANGE", "Operator", me.getId(), "Rejected: current password incorrect", false, null);
            throw bad("Your current password is incorrect.");
        }
        String policy = SimPasswordPolicy.error(newPassword);
        if (policy != null) throw bad(policy);
        if (newPassword.equals(currentPassword)) throw bad("The new password must be different from the current one.");
        Instant now = Instant.now();
        me.setPasswordHash(bcrypt.encode(newPassword));
        if (me.getStaffEmployeeId() != null) {
            Employee e = db.find(Employee.class, me.getStaffEmployeeId());
            if (e != null) e.setAdPasswordLastSet(now).setUpdatedAt(now);
        }
        // Other browsers' sign-ins end; the current one is re-stamped by the caller. Only one sign-in per login is
        // tracked, so "other sessions" is always 0 here.
        me.setSessionsRevokedAt(now);
        db.flush();
        audit.log(actor, "OPERATOR_PASSWORD_CHANGE", "Operator", me.getId(), "Password changed; 0 other sign-in session(s) ended");
        return now;
    }

    // ── account lifecycle (disable / reactivate / permanent delete) ──

    private SimOperator loadAccount(String operatorId) {
        SimOperator target = operatorId == null ? null : db.find(SimOperator.class, operatorId);
        if (target == null || target.getDeletedAt() != null) throw lifecycleError("That account no longer exists.");
        if (target.isSystem()) throw lifecycleError("The System Monitoring account is not a real login and cannot be managed here.");
        return target;
    }

    private static String personOf(SimOperator op) {
        return op.getStaffEmployeeId() != null ? op.getStaffEmployeeId() : op.getEmployeeId();
    }

    private static void guardSelf(String operatorId, SimActor actor, String verb) {
        if (operatorId.equals(actor.id())) throw lifecycleError("You cannot " + verb + " your own currently-signed-in account.");
    }

    public Map<String, Object> disableAccount(String operatorId, SimActor actor) {
        guardSelf(operatorId, actor, "disable");
        SimOperator target = loadAccount(operatorId);
        if (target.getDisabledAt() != null) throw lifecycleError(target.getUsername() + " is already disabled.");
        if (target.getRole() == SimRole.ADMIN) assertAnotherAdmin(operatorId, "disable", 409);
        String personId = personOf(target);
        Employee person = personId == null ? null : db.find(Employee.class, personId);
        boolean disableAd = person != null && person.isAdEnabled();
        Instant now = Instant.now();
        target.setDisabledAt(now).setDisabledAdAccount(disableAd);
        int sessions = endSessions(target, now);
        if (disableAd) {
            person.setAdEnabled(false).setUpdatedAt(now);
            db.flush();
            employees.syncToEntra(person.getId());
        }
        db.flush();
        audit.log(actor, "DISABLE_ACCOUNT", "Operator", operatorId, target.getUsername() + " disabled: sign-in blocked, " + sessions + " session(s) ended"
                + (disableAd ? ", AD account " + person.getUsername() + " disabled (Entra synced)" : "") + ". Records and history kept.", true, personId);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("sessionsEnded", sessions);
        out.put("adDisabled", disableAd);
        return out;
    }

    public Map<String, Object> reactivateAccount(String operatorId, SimActor actor) {
        SimOperator target = loadAccount(operatorId);
        if (target.getDisabledAt() == null) throw lifecycleError(target.getUsername() + " isn't disabled.");
        String personId = personOf(target);
        boolean undoAd = target.isDisabledAdAccount();
        target.setDisabledAt(null).setDisabledAdAccount(false);
        // Only undo what Disable did: an AD account disabled for another reason stays disabled.
        if (undoAd && personId != null) {
            Employee e = db.find(Employee.class, personId);
            if (e == null) throw bad("No Employee found");
            e.setAdEnabled(true).setUpdatedAt(Instant.now());
            db.flush();
            employees.syncToEntra(personId);
        }
        db.flush();
        audit.log(actor, "REACTIVATE_ACCOUNT", "Operator", operatorId, target.getUsername() + " reactivated" + (undoAd ? "; AD account re-enabled (Entra synced)" : ""),
                true, personId);
        return Map.of("adEnabled", undoAd);
    }

    private static String plural(long n, String one, String many) {
        return n + " " + (n == 1 ? one : many);
    }

    private static String plural(long n, String one) {
        return plural(n, one, one + "s");
    }

    /** What permanent deletion would do, for the confirmation dialog. Writes nothing. */
    @Transactional(readOnly = true)
    public Map<String, Object> permanentDeletionImpact(String operatorId, SimActor actor, boolean deleteIdentity) {
        SimOperator target = loadAccount(operatorId);
        long incidents = openIncidents(operatorId);
        boolean lastAdmin = false;
        if (target.getRole() == SimRole.ADMIN) {
            try {
                assertAnotherAdmin(operatorId, "delete", 409);
            } catch (ApiException e) {
                lastAdmin = true;
            }
        }
        String personId = personOf(target);
        Map<String, Object> identity = null;
        if (deleteIdentity && personId != null) {
            Employee e = db.find(Employee.class, personId);
            if (e == null) throw bad("No Employee found");
            long requestedOpen = db.count("select count(t) from Ticket t where t.environmentId = :env and t.requestingEmployeeId = :e and t.archived = false and t.status in :s",
                    "e", personId, "s", AccountLifecycleService.OPEN_TICKET);
            long requestedAll = db.count("select count(t) from Ticket t where t.environmentId = :env and t.requestingEmployeeId = :e", "e", personId);
            identity = new LinkedHashMap<>();
            identity.put("employeeId", e.getId());
            identity.put("employeeNumber", e.getEmployeeNumber());
            identity.put("archiveRequestedTickets", requestedOpen);
            identity.put("keptRequestedHistory", requestedAll - requestedOpen);
            identity.put("devices", db.list("select d.hostname from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false order by d.id",
                    String.class, "e", personId));
            identity.put("assets", db.count("select count(a) from Asset a where a.environmentId = :env and a.assignedEmployeeId = :e", "e", personId));
            identity.put("licenses", db.list("select l.skuName from LicenseAssignment a, License l where a.environmentId = :env and l.environmentId = :env and l.id = a.licenseId"
                    + " and a.employeeId = :e order by a.id", String.class, "e", personId));
            identity.put("groups", db.count("select count(m) from GroupMembership m where m.environmentId = :env and m.employeeId = :e", "e", personId));
            identity.put("entraRoles", db.count("select count(r) from EntraRoleAssignment r where r.environmentId = :env and r.employeeId = :e", "e", personId));
            identity.put("appAssignments", db.count("select count(a) from EnterpriseAppAssignment a where a.environmentId = :env and a.employeeId = :e", "e", personId));
            identity.put("directReports", db.count("select count(r) from Employee r where r.environmentId = :env and r.managerId = :e", "e", personId));
            identity.put("tombstone", lifecycle.hasHistoricalReferences(personId));
        }
        long unassign = assignedCount(operatorId, ACTIVE_STATUSES);
        List<String> parts = new ArrayList<>(List.of("unassign " + plural(unassign, "active ticket")));
        if (identity != null) {
            @SuppressWarnings("unchecked")
            List<String> devices = (List<String>) identity.get("devices");
            @SuppressWarnings("unchecked")
            List<String> lic = (List<String>) identity.get("licenses");
            parts.add("release " + plural((long) identity.get("assets"), "asset") + (devices.isEmpty() ? "" : " (" + String.join(", ", devices) + ")"));
            parts.add("remove " + plural(lic.size(), "license assignment"));
            parts.add("remove " + plural((long) identity.get("groups"), "group membership", "group memberships"));
            long archive = (long) identity.get("archiveRequestedTickets");
            if (archive > 0) parts.add("archive " + plural(archive, "open ticket") + " they requested");
        }
        if (incidents > 0) parts.add("leave " + plural(incidents, "major incident") + " without an owner");
        boolean keep = identity == null || (boolean) identity.get("tombstone");
        String summary = "Deleting this account will " + String.join(", ", parts) + ", and "
                + (keep ? "archive historical references" : "remove the employee record (nothing historical refers to it)")
                + ". Resolved and closed tickets keep their attribution.";
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("username", target.getUsername());
        out.put("displayName", target.getDisplayName());
        out.put("role", target.getRole().name());
        out.put("isSelf", target.getId().equals(actor.id()));
        out.put("lastAdmin", lastAdmin);
        out.put("unassignTickets", unassign);
        out.put("keptAssignedHistory", assignedCount(operatorId, DONE));
        out.put("incidents", incidents);
        out.put("identity", identity);
        out.put("summary", summary);
        return out;
    }

    /** Permanently deletes a login (staff or portal) and, with deleteIdentity, the person. */
    public Map<String, Object> permanentlyDeleteAccount(String operatorId, SimActor actor, boolean deleteIdentity, String confirmUsername) {
        guardSelf(operatorId, actor, "delete");
        SimOperator target = loadAccount(operatorId);
        if (!target.getUsername().equals(confirmUsername == null ? null : confirmUsername.strip())) {
            throw lifecycleError("Type the username \"" + target.getUsername() + "\" to confirm permanent deletion.");
        }
        if (target.getRole() == SimRole.ADMIN) assertAnotherAdmin(operatorId, "delete", 409);
        String personId = personOf(target);
        String username = target.getUsername();
        Instant now = Instant.now();
        Archived login = archiveLogin(target, actor, now, "account was permanently deleted");
        AccountLifecycleService.IdentityDeletion identity = deleteIdentity && personId != null ? lifecycle.deleteIdentity(personId, actor, now) : null;
        audit.log(actor, "PERMANENTLY_DELETE_ACCOUNT", "Operator", operatorId, username + " (" + target.getDisplayName() + ") permanently deleted; "
                + login.returnedTickets() + " ticket(s) returned to the Unassigned queue, " + login.incidents() + " incident(s) unowned, " + login.sessionsEnded()
                + " session(s) ended" + (identity != null ? "; identity: " + String.join("; ", identity.steps()) : "; employee record kept") + ".", true, personId);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("returnedTickets", login.returnedTickets());
        out.put("incidents", login.incidents());
        out.put("sessionsEnded", login.sessionsEnded());
        out.put("identity", identity);
        return out;
    }

}
