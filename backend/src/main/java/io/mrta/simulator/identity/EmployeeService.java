package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.Like;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.EnvKey;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimPasswordPolicy;
import jakarta.persistence.EntityManager;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of employeeService.ts, entraAccessService.revokeSessions and the /api/employees route handlers. */
@Service
@Transactional
public class EmployeeService {

    /** Simulated Entra Connect sync: AD is the source of authority for enabled state; lockout doesn't sync. */
    private final EntityManager em;
    private final SimAuditService audit;
    private final ApiJson json;
    private final AccountPolicyService policy;
    private final AccountLifecycleService lifecycle;
    private final OrganizationService organizations;
    private final BCryptPasswordEncoder bcrypt = new BCryptPasswordEncoder(10);

    public EmployeeService(EntityManager em, SimAuditService audit, ApiJson json, AccountPolicyService policy, AccountLifecycleService lifecycle,
            OrganizationService organizations) {
        this.em = em;
        this.audit = audit;
        this.json = json;
        this.policy = policy;
        this.lifecycle = lifecycle;
        this.organizations = organizations;
    }

    private static UUID env() {
        return EnvironmentContext.require();
    }

    public Employee require(String id) {
        Employee e = em.find(Employee.class, new EnvKey(env(), id));
        if (e == null) {
            throw ApiException.notFound("Employee");
        }
        return e;
    }

    private static ApiException deleted(Employee e) {
        return ApiException.badRequest("deleted", e.getDisplayName() + " was permanently deleted; the record is kept only as history and can't be changed.");
    }

    private void assertNotDeleted(Employee e) {
        if (e.getDeletedAt() != null) {
            throw deleted(e);
        }
    }

    public Employee syncToEntra(String employeeId) {
        Employee e = require(employeeId);
        assertNotDeleted(e);
        return e.setEntraSynced(true).setEntraObjectId(e.getEntraObjectId() != null ? e.getEntraObjectId() : "entra-" + e.getId())
                .setEntraEnabled(e.isAdEnabled()).setEntraLastSync(Instant.now());
    }

    // ── search ──────────────────────────────────────────────────────────────────────

    /** Every word must match one of the fields (case-insensitive substring), so full names work in either order. */
    @Transactional(readOnly = true)
    public ArrayNode search(String q, String departmentId, String organizationalUnitId, String status) {
        StringBuilder jpql = new StringBuilder("""
                select e, d, ou from Employee e
                left join Department d on d.environmentId = e.environmentId and d.id = e.departmentId
                left join OrganizationalUnit ou on ou.environmentId = e.environmentId and ou.id = e.organizationalUnitId
                where e.environmentId = :env and e.deletedAt is null""");
        List<String> words = q == null ? List.of() : Arrays.stream(q.strip().split("\\s+")).filter(w -> !w.isEmpty()).toList();
        for (int i = 0; i < words.size(); i++) {
            String p = ":w" + i;
            jpql.append(" and (");
            String[] fields = {"e.firstName", "e.lastName", "e.displayName", "e.username", "e.email", "e.employeeNumber", "e.jobTitle", "d.name", "ou.name", "ou.path"};
            for (int f = 0; f < fields.length; f++) {
                jpql.append(f == 0 ? "" : " or ").append("lower(").append(fields[f]).append(") like ").append(p).append(" escape '\\'");
            }
            jpql.append(")");
        }
        if (departmentId != null) jpql.append(" and e.departmentId = :dept");
        if (organizationalUnitId != null) jpql.append(" and e.organizationalUnitId = :ou");
        if (status != null) jpql.append(" and e.employmentStatus = :status");
        jpql.append(" order by e.lastName, e.id");
        var query = em.createQuery(jpql.toString(), Object[].class).setParameter("env", env()).setMaxResults(500);
        for (int i = 0; i < words.size(); i++) query.setParameter("w" + i, Like.contains(words.get(i)));
        if (departmentId != null) query.setParameter("dept", departmentId);
        if (organizationalUnitId != null) query.setParameter("ou", organizationalUnitId);
        if (status != null) query.setParameter("status", status);
        List<Object[]> rows = query.getResultList();

        Map<String, Long> devices = countBy("select d.assignedEmployeeId, count(d) from Device d where d.environmentId = :env and d.assignedEmployeeId is not null group by d.assignedEmployeeId");
        Map<String, Long> assets = countBy("select a.assignedEmployeeId, count(a) from Asset a where a.environmentId = :env and a.assignedEmployeeId is not null group by a.assignedEmployeeId");
        Map<String, Long> tickets = countBy("select t.requestingEmployeeId, count(t) from Ticket t where t.environmentId = :env group by t.requestingEmployeeId");
        Map<String, ObjectNode> managers = new HashMap<>();
        ArrayNode out = json.arrayNode();
        for (Object[] r : rows) {
            Employee e = (Employee) r[0];
            ObjectNode n = json.row(e);
            n.set("department", r[1] == null ? json.mapper().nullNode() : json.row(r[1]));
            n.set("manager", e.getManagerId() == null ? json.mapper().nullNode()
                    : managers.computeIfAbsent(e.getManagerId(), id -> {
                        Employee m = em.find(Employee.class, new EnvKey(env(), id));
                        return m == null ? null : json.pick(m, "id", "displayName");
                    }));
            n.set("organizationalUnit", r[2] == null ? json.mapper().nullNode() : json.row(r[2]));
            ObjectNode c = n.putObject("_count");
            c.put("devices", devices.getOrDefault(e.getId(), 0L));
            c.put("assets", assets.getOrDefault(e.getId(), 0L));
            c.put("ticketsRequested", tickets.getOrDefault(e.getId(), 0L));
            out.add(n);
        }
        return out;
    }

    private Map<String, Long> countBy(String jpql) {
        Map<String, Long> out = new HashMap<>();
        em.createQuery(jpql, Object[].class).setParameter("env", env()).getResultList().forEach(r -> out.put((String) r[0], (Long) r[1]));
        return out;
    }

    // ── detail ──────────────────────────────────────────────────────────────────────

    @Transactional(readOnly = true)
    public ObjectNode detail(String id) {
        Employee e = em.find(Employee.class, new EnvKey(env(), id));
        if (e == null) {
            throw ApiException.notFound("Employee");
        }
        if (e.getDeletedAt() != null) {
            throw ApiException.status(410, e.getDisplayName() + " was permanently deleted on " + LegacyFormat.localeDate(e.getDeletedAt())
                    + ". The name is kept on historical tickets and logs only.");
        }
        ObjectNode n = json.row(e);
        n.set("department", one(Department.class, e.getDepartmentId(), null));
        n.set("manager", one(Employee.class, e.getManagerId(), new String[] {"id", "displayName"}));
        n.set("reports", list("select r from Employee r where r.environmentId = :env and r.managerId = :id order by r.id", id, "id", "displayName", "jobTitle"));
        n.set("organizationalUnit", one(OrganizationalUnit.class, e.getOrganizationalUnitId(), null));
        ArrayNode devices = json.arrayNode();
        for (Object[] r : em.createQuery("select d, a from Device d left join Asset a on a.environmentId = d.environmentId and a.deviceId = d.id"
                + " where d.environmentId = :env and d.assignedEmployeeId = :id order by d.id", Object[].class)
                .setParameter("env", env()).setParameter("id", id).getResultList()) {
            ObjectNode d = json.row(r[0]);
            d.set("asset", r[1] == null ? json.mapper().nullNode() : json.row(r[1]));
            devices.add(d);
        }
        n.set("devices", devices);
        n.set("assets", list("select a from Asset a where a.environmentId = :env and a.assignedEmployeeId = :id order by a.id", id));
        ArrayNode memberships = json.arrayNode();
        for (Object[] r : em.createQuery("select m, g from GroupMembership m join SecurityGroup g on g.environmentId = m.environmentId and g.id = m.groupId"
                + " where m.environmentId = :env and m.employeeId = :id order by m.id", Object[].class)
                .setParameter("env", env()).setParameter("id", id).getResultList()) {
            ObjectNode m = json.row(r[0]);
            m.set("group", json.row(r[1]));
            memberships.add(m);
        }
        n.set("groupMemberships", memberships);
        n.set("ticketsRequested", json.array(em.createQuery("select t from Ticket t where t.environmentId = :env and t.requestingEmployeeId = :id"
                + " order by t.createdAt desc, t.id", Object.class).setParameter("env", env()).setParameter("id", id).setMaxResults(25).getResultList(), json::row));
        ArrayNode las = json.arrayNode();
        for (Object[] r : em.createQuery("select a, l from LicenseAssignment a join License l on l.environmentId = a.environmentId and l.id = a.licenseId"
                + " where a.environmentId = :env and a.employeeId = :id order by a.licenseId, a.id", Object[].class)
                .setParameter("env", env()).setParameter("id", id).getResultList()) {
            ObjectNode a = json.row(r[0]);
            a.set("license", json.row(r[1]));
            las.add(a);
        }
        n.set("licenseAssignments", las);
        n.set("signInLogs", json.array(em.createQuery("select s from SignInLog s where s.environmentId = :env and s.employeeId = :id"
                + " order by s.timestamp desc, s.id", Object.class).setParameter("env", env()).setParameter("id", id).setMaxResults(20).getResultList(), json::row));
        n.set("entraRoles", list("select r from EntraRoleAssignment r where r.environmentId = :env and r.employeeId = :id order by r.roleName, r.id", id, "id", "roleName"));
        n.set("accountStatus", json.mapper().valueToTree(policy.accountStatus(e)));
        return n;
    }

    private tools.jackson.databind.JsonNode one(Class<?> type, String id, String[] pick) {
        if (id == null) {
            return json.mapper().nullNode();
        }
        Object o = em.find(type, new EnvKey(env(), id));
        return o == null ? json.mapper().nullNode() : pick == null ? json.row(o) : json.pick(o, pick);
    }

    private ArrayNode list(String jpql, String id, String... pick) {
        return json.array(em.createQuery(jpql, Object.class).setParameter("env", env()).setParameter("id", id).getResultList(),
                o -> pick.length == 0 ? json.row(o) : json.pick(o, pick));
    }

    // ── changes ─────────────────────────────────────────────────────────────────────

    public Employee manualEntraSync(String employeeId, SimActor actor) {
        Employee e = syncToEntra(employeeId);
        audit.log(actor, "ENTRA_MANUAL_SYNC", "Employee", employeeId,
                "Manual Entra Connect sync run for " + e.getUsername() + "; entraEnabled set to " + e.isEntraEnabled() + " from AD");
        return e;
    }

    public void logFailedSync(String employeeId, SimActor actor) {
        audit.log(actor, "ENTRA_MANUAL_SYNC", "Employee", employeeId, "Entra Connect sync failed: connector reported a transient error (simulated)", false, null);
    }

    public Employee moveToOU(String employeeId, String organizationalUnitId, SimActor actor) {
        Employee e = require(employeeId);
        assertNotDeleted(e);
        OrganizationalUnit before = e.getOrganizationalUnitId() == null ? null : em.find(OrganizationalUnit.class, new EnvKey(env(), e.getOrganizationalUnitId()));
        OrganizationalUnit target = em.find(OrganizationalUnit.class, new EnvKey(env(), organizationalUnitId));
        if (target == null) {
            throw ApiException.notFound("Organizational unit");
        }
        e.setOrganizationalUnitId(organizationalUnitId);
        audit.log(actor, "MOVE_OU", "Employee", employeeId, "Moved from \"" + (before == null ? "(none)" : before.getPath()) + "\" to \"" + target.getPath() + "\"");
        return e;
    }

    public Employee setMfaRegistered(String employeeId, boolean registered, SimActor actor) {
        Employee e = require(employeeId).setEntraMfaRegistered(registered);
        audit.log(actor, registered ? "MFA_REGISTERED" : "MFA_REGISTRATION_REQUIRED", "Employee", employeeId, registered
                ? e.getUsername() + " MFA marked as registered"
                : e.getUsername() + " required to re-register MFA before next sign-in");
        return e;
    }

    public Employee setSignInBlocked(String employeeId, boolean blocked, SimActor actor) {
        Employee e = require(employeeId).setEntraSignInBlocked(blocked);
        audit.log(actor, blocked ? "CONDITIONAL_ACCESS_BLOCK" : "CONDITIONAL_ACCESS_UNBLOCK", "Employee", employeeId,
                e.getUsername() + " sign-in " + (blocked ? "blocked" : "unblocked") + " by Conditional Access policy");
        return e;
    }

    /** Entra: revoke every sign-in session (entraAccessService.revokeSessions). */
    public Employee revokeSessions(String employeeId, SimActor actor) {
        Employee e = require(employeeId).setEntraSessionsRevokedAt(Instant.now());
        audit.log(actor, "ENTRA_REVOKE_SESSIONS", "Employee", employeeId,
                "All sign-in sessions revoked for " + e.getUsername() + "; the user must sign in again everywhere");
        return e;
    }

    public record NewEmployee(String firstName, String lastName, String jobTitle, String departmentId, String managerId, String organizationalUnitId,
            String officeLocation, String phoneExtension) {
    }

    public String nextEmployeeNumber() {
        List<String> latest = em.createQuery("select e.employeeNumber from Employee e where e.environmentId = :env order by e.employeeNumber desc", String.class)
                .setParameter("env", env()).setMaxResults(1).getResultList();
        int last = latest.isEmpty() ? 10000 : (int) parseIntLikeJs(latest.get(0).replace("EMP", ""));
        return "EMP" + (last + 1);
    }

    /** parseInt semantics for the digit prefix (non-numbers → NaN, which legacy would print as "EMPNaN"; never happens with seeded data). */
    private static long parseIntLikeJs(String s) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^\\s*([+-]?\\d+)").matcher(s);
        if (!m.find()) {
            throw new IllegalStateException("Unparseable employee number " + s);
        }
        return Long.parseLong(m.group(1));
    }

    /** Creates the AD account and syncs it to Entra in one transaction. */
    public Employee create(NewEmployee in, SimActor actor) {
        Org org = new Org(organizations.load());
        String employeeNumber = nextEmployeeNumber();
        // `${firstName[0]}${lastName}`: the first UTF-16 unit, as JavaScript indexes strings.
        String username = jsLower(in.firstName().charAt(0) + in.lastName()).replaceAll("[^a-z0-9]", "");
        boolean taken = !em.createQuery("select e.id from Employee e where e.environmentId = :env and (e.username = :u or e.email = :m)", String.class)
                .setParameter("env", env()).setParameter("u", username).setParameter("m", org.emailFor(username)).getResultList().isEmpty();
        if (taken) {
            throw ApiException.badRequest("duplicate", "An account named " + username + " already exists.");
        }
        Instant now = Instant.now();
        Employee e = new Employee(env(), Ids.newId()).setEmployeeNumber(employeeNumber).setFirstName(in.firstName()).setLastName(in.lastName())
                .setDisplayName(in.firstName() + " " + in.lastName()).setJobTitle(in.jobTitle()).setEmail(org.emailFor(username)).setUsername(username)
                .setOfficeLocation(in.officeLocation()).setPhoneExtension(in.phoneExtension()).setDepartmentId(in.departmentId())
                .setManagerId(in.managerId()).setOrganizationalUnitId(in.organizationalUnitId())
                .setAdDistinguishedName(org.distinguishedName(in.firstName() + " " + in.lastName(), "Users"))
                .setAdPasswordLastSet(now).setCreatedAt(now).setUpdatedAt(now);
        em.persist(e);
        em.flush();
        syncToEntra(e.getId());
        audit.log(actor, "CREATE_EMPLOYEE", "Employee", e.getId(), "Created AD account " + username + " (" + employeeNumber + ")");
        return e;
    }

    /** JavaScript toLowerCase (Unicode default casing, locale-independent). */
    private static String jsLower(String s) {
        return s.toLowerCase(java.util.Locale.ROOT);
    }

    public static final List<String> UPDATABLE = List.of("jobTitle", "departmentId", "managerId", "organizationalUnitId", "officeLocation", "phoneExtension", "employmentStatus");

    /** {@code fields}: only keys present in the request; null clears (as Prisma update with null). */
    public Employee update(String id, Map<String, Object> fields, SimActor actor) {
        Employee e = require(id);
        assertNotDeleted(e);
        for (var f : fields.entrySet()) {
            String v = f.getValue() == null ? null : f.getValue().toString();
            switch (f.getKey()) {
                case "jobTitle" -> e.setJobTitle(requireValue(f.getKey(), v));
                case "departmentId" -> e.setDepartmentId(v);
                case "managerId" -> e.setManagerId(v);
                case "organizationalUnitId" -> e.setOrganizationalUnitId(v);
                case "officeLocation" -> e.setOfficeLocation(requireValue(f.getKey(), v));
                case "phoneExtension" -> e.setPhoneExtension(requireValue(f.getKey(), v));
                case "employmentStatus" -> {
                    if (!List.of("ACTIVE", "ON_LEAVE", "TERMINATED").contains(v)) {
                        throw ApiException.badRequest("validation", "employmentStatus must be ACTIVE, ON_LEAVE or TERMINATED");
                    }
                    e.setEmploymentStatus(v);
                }
                default -> {
                }
            }
        }
        // The legacy message always listed every updatable attribute (it built the input object with all of them).
        audit.log(actor, "UPDATE_EMPLOYEE", "Employee", id, "Updated attributes: " + String.join(", ", UPDATABLE));
        return e;
    }

    private static String requireValue(String field, String v) {
        if (v == null) {
            throw ApiException.badRequest("validation", field + " can't be empty");
        }
        return v;
    }

    /** AD is the source of authority; Entra mirrors it in the same transaction. */
    public Employee setAdEnabled(String id, boolean enabled, SimActor actor) {
        Employee e = require(id).setAdEnabled(enabled);
        syncToEntra(id);
        audit.log(actor, enabled ? "ENABLE_AD_ACCOUNT" : "DISABLE_AD_ACCOUNT", "Employee", id,
                "AD account " + e.getUsername() + " " + (enabled ? "enabled" : "disabled") + "; synced to Entra ID");
        return e;
    }

    public Employee unlock(String id, SimActor actor) {
        Employee e = require(id).setAdLockedOut(false).setAdBadPasswordCount(0);
        audit.log(actor, "UNLOCK_AD_ACCOUNT", "Employee", id, "AD account " + e.getUsername() + " unlocked");
        return e;
    }

    /** AD reset; a portal login (if any) takes the new password as a temporary one and its other sessions end. */
    public Employee resetPassword(String id, SimActor actor, String newPassword) {
        return reset(id, actor, newPassword, null);
    }

    /**
     * The reset as the actions route answers it: legacy returns the row written by the password update, before
     * syncToEntra ran, so its Entra fields are the previous sync's (the stored row has the new ones).
     */
    public tools.jackson.databind.node.ObjectNode resetPasswordAsAnswered(String id, SimActor actor, String newPassword) {
        tools.jackson.databind.node.ObjectNode[] answered = new tools.jackson.databind.node.ObjectNode[1];
        reset(id, actor, newPassword, e -> answered[0] = json.row(e).put("updatedAt", io.mrta.simulator.common.json.JsonConfig.JS_ISO.format(Instant.now())));
        return answered[0];
    }

    private Employee reset(String id, SimActor actor, String newPassword, java.util.function.Consumer<Employee> beforeSync) {
        if (newPassword != null) {
            SimPasswordPolicy.require(newPassword);
        }
        Employee e = require(id).setAdPasswordLastSet(Instant.now()).setAdBadPasswordCount(0);
        if (beforeSync != null) beforeSync.accept(e);
        syncToEntra(id);
        boolean portalUpdated = false;
        if (newPassword != null) {
            SimOperator portal = em.createQuery("select o from SimOperator o where o.environmentId = :env and o.employeeId = :id"
                    + " and o.role = io.mrta.simulator.simidentity.SimRole.EMPLOYEE order by o.id", SimOperator.class)
                    .setParameter("env", env()).setParameter("id", id).getResultList().stream().findFirst().orElse(null);
            if (portal != null) {
                portal.setPasswordHash(bcrypt.encode(newPassword)).setMustChangePassword(true).setSessionsRevokedAt(Instant.now());
                portalUpdated = true;
            }
        }
        audit.log(actor, "RESET_PASSWORD", "Employee", id, "Password reset for " + e.getUsername() + "; employee must change at next logon"
                + (portalUpdated ? " (portal sign-in updated)" : ""));
        return e;
    }

    public void delete(String id, SimActor actor) {
        require(id);
        SimOperator staff = em.createQuery("select o from SimOperator o where o.environmentId = :env and o.staffEmployeeId = :id and o.deletedAt is null order by o.id",
                SimOperator.class).setParameter("env", env()).setParameter("id", id).getResultList().stream().findFirst().orElse(null);
        if (staff != null) {
            throw ApiException.badRequest("lifecycle", "Cannot delete: this employee is the staff login \"" + staff.getUsername()
                    + "\". Delete that login in Admin Control Panel > Operators first, or disable the AD account instead.");
        }
        long openTickets = em.createQuery("select count(t) from Ticket t where t.environmentId = :env and t.requestingEmployeeId = :id"
                + " and t.status not in ('RESOLVED', 'CLOSED')", Long.class).setParameter("env", env()).setParameter("id", id).getSingleResult();
        if (openTickets > 0) {
            throw ApiException.badRequest("lifecycle", "Cannot delete: employee has " + openTickets
                    + " open ticket(s). Resolve or reassign them first, or disable the account instead.");
        }
        var result = lifecycle.deleteIdentity(id, actor, Instant.now());
        audit.log(actor, "DELETE_EMPLOYEE", "Employee", id, "Employee permanently deleted from AD/Entra/HR directory"
                + (result.tombstone() ? " (kept as history for existing tickets/logs)" : ""));
    }
}
