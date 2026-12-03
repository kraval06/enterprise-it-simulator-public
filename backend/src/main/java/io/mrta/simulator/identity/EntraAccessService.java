package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EnterpriseApp;
import io.mrta.simulator.domain.model.EnterpriseAppAssignment;
import io.mrta.simulator.domain.model.EntraRoleAssignment;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimRole;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of entraAccessService.ts: roles, enterprise apps, device objects, What If. */
@Service
@Transactional
public class EntraAccessService {

    public record Check(String name, boolean ok, String detail) {
    }

    public record SignInEvaluation(String result, List<Check> checks) {
    }

    public record AppAccess(boolean allowed, String via) {
    }

    private final Db db;
    private final ApiJson json;
    private final Catalogs catalogs;
    private final SimAuditService audit;
    private final ShareAccessService shares;
    private final OrganizationService organizations;

    public EntraAccessService(Db db, ApiJson json, Catalogs catalogs, SimAuditService audit, ShareAccessService shares, OrganizationService organizations) {
        this.db = db;
        this.json = json;
        this.catalogs = catalogs;
        this.audit = audit;
        this.shares = shares;
        this.organizations = organizations;
    }

    private static ApiException error(String message) {
        return ApiException.badRequest("error", message);
    }

    private JsonNode role(String name) {
        for (JsonNode r : catalogs.current().path("entraRoles")) if (r.path("name").asString().equals(name)) return r;
        return null;
    }

    public ArrayNode listRoles() {
        List<Object[]> rows = db.list("""
                select a, e from EntraRoleAssignment a join Employee e on e.environmentId = a.environmentId and e.id = a.employeeId
                where a.environmentId = :env order by a.assignedAt, a.id""", Object[].class);
        ArrayNode out = json.arrayNode();
        for (JsonNode r : catalogs.current().path("entraRoles")) {
            ObjectNode n = ((ObjectNode) r).deepCopy();
            ArrayNode as = n.putArray("assignments");
            for (Object[] row : rows) {
                EntraRoleAssignment a = (EntraRoleAssignment) row[0];
                if (!a.getRoleName().equals(r.path("name").asString())) continue;
                ObjectNode x = json.row(a);
                x.set("employee", json.pick(row[1], "id", "displayName", "username", "entraMfaRegistered", "entraEnabled"));
                as.add(x);
            }
            out.add(n);
        }
        return out;
    }

    public EntraRoleAssignment assignRole(String employeeId, String roleName, SimActor actor) {
        JsonNode role = role(roleName);
        if (role == null) throw error("Unknown role \"" + roleName + "\".");
        if (actor.role() != SimRole.ADMIN) throw error("Only simulator administrators can assign Entra directory roles.");
        Employee e = db.require(Employee.class, employeeId, "Employee");
        if (!e.isEntraEnabled()) throw error(e.getDisplayName() + "'s Entra account is disabled — role assignment refused.");
        if (role.path("privileged").asBoolean() && !e.isEntraMfaRegistered()) {
            throw error(roleName + " is a privileged role: " + e.getDisplayName() + " must register MFA first (" + organizations.load().shortName() + " admin-account policy).");
        }
        if (db.first("select a from EntraRoleAssignment a where a.environmentId = :env and a.employeeId = :e and a.roleName = :r", EntraRoleAssignment.class,
                "e", employeeId, "r", roleName).isPresent()) {
            throw error(e.getDisplayName() + " already holds " + roleName + ".");
        }
        EntraRoleAssignment a = db.persist(new EntraRoleAssignment(Db.env(), Ids.newId()).setEmployeeId(employeeId).setRoleName(roleName)
                .setAssignedBy(actor.displayName()).setAssignedAt(Instant.now()));
        audit.log(actor, "ENTRA_ROLE_ASSIGN", "Employee", employeeId, roleName + " assigned to " + e.getUsername());
        return a;
    }

    public void removeRole(String assignmentId, SimActor actor) {
        if (actor.role() != SimRole.ADMIN) throw error("Only simulator administrators can remove Entra directory roles.");
        EntraRoleAssignment a = db.require(EntraRoleAssignment.class, assignmentId, "Role assignment");
        if ("Global Administrator".equals(a.getRoleName())
                && db.count("select count(a) from EntraRoleAssignment a where a.environmentId = :env and a.roleName = 'Global Administrator'") <= 1) {
            throw error("Can't remove the last Global Administrator — the tenant would be left without one.");
        }
        Employee e = db.find(Employee.class, a.getEmployeeId());
        db.remove(a);
        audit.log(actor, "ENTRA_ROLE_REMOVE", "Employee", a.getEmployeeId(), a.getRoleName() + " removed from " + e.getUsername());
    }

    public ArrayNode listEnterpriseApps() {
        ArrayNode out = json.arrayNode();
        for (EnterpriseApp app : db.list("select a from EnterpriseApp a where a.environmentId = :env order by a.name, a.id", EnterpriseApp.class)) {
            ObjectNode n = json.row(app);
            ArrayNode as = n.putArray("assignments");
            for (EnterpriseAppAssignment a : db.list("select a from EnterpriseAppAssignment a where a.environmentId = :env and a.appId = :id order by a.id",
                    EnterpriseAppAssignment.class, "id", app.getId())) {
                as.add(assignmentJson(a, new String[] {"id", "displayName", "username"}, new String[] {"id", "name"}));
            }
            out.add(n);
        }
        return out;
    }

    private ObjectNode assignmentJson(EnterpriseAppAssignment a, String[] employeeFields, String[] groupFields) {
        ObjectNode x = json.row(a);
        Employee e = db.find(Employee.class, a.getEmployeeId());
        SecurityGroup g = db.find(SecurityGroup.class, a.getGroupId());
        x.set("employee", e == null ? json.mapper().nullNode() : employeeFields == null ? json.row(e) : json.pick(e, employeeFields));
        x.set("group", g == null ? json.mapper().nullNode() : groupFields == null ? json.row(g) : json.pick(g, groupFields));
        return x;
    }

    public ObjectNode assignApp(String appId, String employeeId, String groupId, SimActor actor) {
        if ((employeeId != null) == (groupId != null)) throw error("Assign exactly one user or one group.");
        EnterpriseApp app = db.require(EnterpriseApp.class, appId, "Enterprise app");
        boolean dup = db.first("select a from EnterpriseAppAssignment a where a.environmentId = :env and a.appId = :app and "
                + (employeeId != null ? "a.employeeId = :x and a.groupId is null" : "a.groupId = :x and a.employeeId is null"), EnterpriseAppAssignment.class,
                "app", appId, "x", employeeId != null ? employeeId : groupId).isPresent();
        if (dup) throw error("That user or group is already assigned.");
        EnterpriseAppAssignment a = db.persist(new EnterpriseAppAssignment(Db.env(), Ids.newId()).setAppId(appId).setEmployeeId(employeeId).setGroupId(groupId)
                .setCreatedAt(Instant.now()));
        db.flush();
        Employee e = db.find(Employee.class, employeeId);
        SecurityGroup g = db.find(SecurityGroup.class, groupId);
        if (e == null && g == null) throw error("That user or group no longer exists.");
        audit.log(actor, "ENTRA_APP_ASSIGN", "EnterpriseApp", appId, (e != null ? e.getUsername() : "group " + g.getName()) + " assigned to " + app.getName());
        return assignmentJson(a, null, null);
    }

    public void unassignApp(String assignmentId, SimActor actor) {
        EnterpriseAppAssignment a = db.require(EnterpriseAppAssignment.class, assignmentId, "App assignment");
        EnterpriseApp app = db.find(EnterpriseApp.class, a.getAppId());
        Employee e = db.find(Employee.class, a.getEmployeeId());
        SecurityGroup g = db.find(SecurityGroup.class, a.getGroupId());
        db.remove(a);
        audit.log(actor, "ENTRA_APP_UNASSIGN", "EnterpriseApp", a.getAppId(), (e != null ? e.getUsername() : "group " + (g == null ? null : g.getName())) + " removed from " + app.getName());
    }

    /** {@code input}: only the boolean keys present, in request order. */
    public EnterpriseApp updateEnterpriseApp(String appId, Map<String, Boolean> input, SimActor actor) {
        EnterpriseApp app = db.require(EnterpriseApp.class, appId, "Enterprise app");
        input.forEach((k, v) -> {
            switch (k) {
                case "assignmentRequired" -> app.setAssignmentRequired(v);
                case "requireCompliantDevice" -> app.setRequireCompliantDevice(v);
                case "enabled" -> app.setEnabled(v);
                default -> {
                }
            }
        });
        audit.log(actor, "ENTRA_APP_UPDATE", "EnterpriseApp", appId, app.getName() + ": "
                + input.entrySet().stream().map(x -> x.getKey() + "=" + x.getValue()).collect(Collectors.joining(", ")));
        return app;
    }

    public AppAccess appAccess(String appId, String employeeId) {
        EnterpriseApp app = db.require(EnterpriseApp.class, appId, "Enterprise app");
        if (!app.isAssignmentRequired()) return new AppAccess(true, "assignment not required");
        List<EnterpriseAppAssignment> as = db.list("select a from EnterpriseAppAssignment a where a.environmentId = :env and a.appId = :id order by a.id",
                EnterpriseAppAssignment.class, "id", appId);
        if (as.stream().anyMatch(a -> employeeId.equals(a.getEmployeeId()))) return new AppAccess(true, "direct assignment");
        Set<String> groups = shares.effectiveGroupIds(employeeId);
        return as.stream().filter(a -> a.getGroupId() != null && groups.contains(a.getGroupId())).findFirst()
                .map(a -> new AppAccess(true, "group " + db.find(SecurityGroup.class, a.getGroupId()).getName())).orElse(new AppAccess(false, null));
    }

    public Device setEntraDeviceEnabled(String deviceId, boolean enabled, SimActor actor) {
        Device d = db.require(Device.class, deviceId, "Device").setEntraDeviceEnabled(enabled);
        audit.log(actor, enabled ? "ENTRA_DEVICE_ENABLE" : "ENTRA_DEVICE_DISABLE", "Device", deviceId,
                d.getHostname() + " device object " + (enabled ? "enabled" : "disabled") + " in Entra ID");
        return d;
    }

    public SignInEvaluation evaluateSignIn(String employeeId, String appId, String deviceId) {
        Employee e = db.require(Employee.class, employeeId, "Employee");
        EnterpriseApp app = db.require(EnterpriseApp.class, appId, "Enterprise app");
        Device device = deviceId == null ? null : db.find(Device.class, deviceId);
        AppAccess access = appAccess(appId, employeeId);
        List<Check> checks = new ArrayList<>(List.of(
                new Check("Account enabled in Entra ID", e.isEntraEnabled(), e.isEntraEnabled() ? "Enabled" : "Disabled (mirrors the on-premises AD account)"),
                new Check("Conditional Access: sign-in not blocked", !e.isEntraSignInBlocked(), e.isEntraSignInBlocked() ? "Blocked by a Conditional Access policy" : "No block policy applies"),
                new Check("MFA registered", e.isEntraMfaRegistered(), e.isEntraMfaRegistered() ? "Registered" : "Not registered — the user is sent to MFA registration and can't complete sign-in"),
                new Check("Application enabled", app.isEnabled(), app.isEnabled() ? app.getName() + " is enabled for sign-in" : app.getName() + " is disabled for all users"),
                new Check("Application assignment", access.allowed(), access.allowed() ? "Allowed (" + access.via() + ")" : e.getDisplayName() + " isn't assigned to " + app.getName() + " (AADSTS50105)")));
        if (app.isRequireCompliantDevice()) {
            boolean ok = device != null && device.isEntraDeviceEnabled() && "COMPLIANT".equals(device.getComplianceStatus()) && device.isIntuneEnrolled();
            checks.add(new Check("Conditional Access: compliant device required", ok, device == null ? "No device supplied — this app requires a compliant, registered device"
                    : !device.isEntraDeviceEnabled() ? device.getHostname() + "'s Entra device object is disabled"
                    : !"COMPLIANT".equals(device.getComplianceStatus()) ? device.getHostname() + " is " + device.getComplianceStatus().toLowerCase(Locale.ROOT) + " in Intune"
                    : device.getHostname() + " is compliant"));
        }
        checks.add(new Check("On-premises account expiry / lockout", true, "Not evaluated: Entra Connect doesn't sync accountExpires or lockout to the cloud"));
        return new SignInEvaluation(checks.stream().allMatch(Check::ok) ? "Success" : "Failure", checks);
    }
}
