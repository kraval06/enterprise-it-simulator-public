package io.mrta.simulator.onboarding;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.directory.GroupService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.identity.EmployeeService;
import io.mrta.simulator.identity.LicenseService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimRole;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import io.mrta.simulator.common.tenancy.ServiceCall;

/**
 * Port of onboardingService.ts (onboardEmployee, onboardingOptions). Scenario E as one guided flow: each step calls the
 * service the individual console uses and runs in its OWN transaction, so the flow stops at the first failure with the
 * earlier steps done, as in real life. The computer is reserved first and released if onboarding stops before it is
 * assigned.
 */
@Service
public class OnboardingService {

    private final Db db;
    private final ServiceCall tx;
    private final DeviceOps ops;
    private final DeviceService devices;
    private final EmployeeService employees;
    private final GroupService groups;
    private final LicenseService licenses;
    private final ComputerAssignmentService computers;
    private final SimAuditService audit;

    public OnboardingService(Db db, PlatformTransactionManager txm, DeviceOps ops, DeviceService devices, EmployeeService employees, GroupService groups,
            LicenseService licenses, ComputerAssignmentService computers, SimAuditService audit) {
        this.db = db;
        this.tx = new ServiceCall(txm);
        this.ops = ops;
        this.devices = devices;
        this.employees = employees;
        this.groups = groups;
        this.licenses = licenses;
        this.computers = computers;
        this.audit = audit;
    }

    private <T> T inTx(Supplier<T> work) {
        return tx.call(work);
    }

    public record Input(String firstName, String lastName, String jobTitle, String departmentId, String managerId, String officeLocation, String phoneExtension,
            String licenseId, String computerAssetId, String reservationToken, String hostname) {
    }

    public String defaultOfficeLocation() {
        return inTx(() -> ops.org().o().shortName() + " Headquarters");
    }

    private record Context(Department dept, OrganizationalUnit ou, SecurityGroup group, License license) {
    }

    private static Map<String, Object> step(String label, boolean ok, String detail) {
        Map<String, Object> s = new LinkedHashMap<>();
        s.put("label", label);
        s.put("ok", ok);
        s.put("detail", detail);
        return s;
    }

    /** Runs the steps in order and stops at the first failure. */
    public Map<String, Object> onboardEmployee(Input in, SimActor actor) {
        Context c = inTx(() -> {
            Department dept = db.find(Department.class, in.departmentId());
            if (dept == null) throw ApiException.status(400, "No Department found");
            OrganizationalUnit ou = db.first("from OrganizationalUnit o where o.environmentId = :env and o.name = :n order by o.id", OrganizationalUnit.class, "n",
                    dept.getName()).orElse(null);
            SecurityGroup group = db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n", SecurityGroup.class, "n",
                    OnboardingStatusService.departmentGroupName(dept.getName())).orElse(null);
            License license = db.find(License.class, in.licenseId());
            if (license == null) throw ApiException.status(400, "No License found");
            return new Context(dept, ou, group, license);
        });
        if (in.computerAssetId() == null) throw ApiException.status(400, "Choose a laptop or desktop for the new hire.");

        // Hold the computer first (validates eligibility and that nobody else holds it).
        String[] token = {in.reservationToken()};
        @SuppressWarnings("unchecked")
        Map<String, Object>[] reservation = new Map[] {token[0] != null ? inTx(() -> computers.getReservation(token[0], Instant.now())) : null};
        if (token[0] != null && (reservation[0] == null || !in.computerAssetId().equals(reservation[0].get("assetId")))) {
            reservation[0] = null;
            token[0] = null;
        }
        if (reservation[0] == null) {
            reservation[0] = inTx(() -> computers.reserveSpecificComputer(in.computerAssetId(), actor, null));
            token[0] = (String) reservation[0].get("token");
        }
        boolean fixed = Boolean.TRUE.equals(reservation[0].get("hostnameFixed"));
        String host = (fixed ? (String) reservation[0].get("hostname") : in.hostname()).strip().toUpperCase(Locale.ROOT);
        String nameIssue = fixed ? null : inTx(() -> computers.hostnameProblem(host, token[0], null, Instant.now()));
        if (nameIssue != null) {
            if (in.reservationToken() == null) inTx(() -> computers.releaseReservation(token[0], actor, "onboarding not started: computer name rejected"));
            throw ApiException.status(400, nameIssue);
        }
        String kindLabel = ComputerAssignmentService.COMPUTER_KINDS.get((String) reservation[0].get("kind")).label();

        List<Map<String, Object>> steps = new ArrayList<>();
        String[] employeeId = {""};
        String[] assignedDeviceId = {null};
        String ouName = c.ou() != null ? c.ou().getName() : null;
        List<Step> plan = List.of(
                new Step("Create AD account", () -> {
                    Employee e = employees.create(new EmployeeService.NewEmployee(in.firstName().strip(), in.lastName().strip(), in.jobTitle().strip(), c.dept().getId(),
                            in.managerId(), c.ou() != null ? c.ou().getId() : null, in.officeLocation(), in.phoneExtension()), actor);
                    employeeId[0] = e.getId();
                    return e.getUsername() + " created in OU=" + (ouName != null ? ouName : "Users") + " and synced to Entra ID";
                }),
                new Step("Add to department group", () -> {
                    if (c.group() == null) return c.dept().getName() + " has no department security group — nothing to add";
                    groups.addMember(c.group().getId(), employeeId[0], actor);
                    return "Added to " + c.group().getName();
                }),
                new Step("Assign license", () -> {
                    licenses.assign(employeeId[0], c.license().getId(), actor);
                    return c.license().getSkuName() + " assigned";
                }),
                new Step("Check out " + kindLabel, () -> {
                    // Same rule as Admin Control Panel > Enroll Device: enrollment needs an administrator.
                    boolean enroll = actor.role() == SimRole.ADMIN;
                    ComputerAssignmentService.Assigned r = computers.assignReservedComputer(token[0], employeeId[0], host, c.ou() != null ? c.ou().getId() : null,
                            enroll, actor);
                    assignedDeviceId[0] = r.deviceId();
                    return r.assetTag() + " (" + r.model() + ", serial " + r.serialNumber() + ") checked out" + (enroll ? "" : " — not enrolled yet");
                }),
                new Step("Enroll " + kindLabel + " in Intune", () -> {
                    if (assignedDeviceId[0] == null) {
                        throw ApiException.status(400, "Enrolling a device requires the administrator role — ask an admin to finish this step in Admin Control Panel > Enroll Device.");
                    }
                    boolean compliant = devices.evaluateDeviceCompliance(assignedDeviceId[0]).compliant();
                    Instant now = Instant.now();
                    db.find(Device.class, assignedDeviceId[0]).setComplianceStatus(compliant ? "COMPLIANT" : "NONCOMPLIANT").setLastCheckIn(now).setUpdatedAt(now);
                    db.flush();
                    return host + " " + (fixed ? "reassigned" : "created") + " in Active Directory (OU=" + (ouName != null ? ouName : "Computers") + "), enrolled in Intune ("
                            + (compliant ? "compliant" : "noncompliant") + "), primary user set; available in Remote Desktop";
                }));
        boolean ok = true;
        for (Step s : plan) {
            try {
                steps.add(step(s.label(), true, inTx(s.work())));
            } catch (RuntimeException err) {
                steps.add(step(s.label(), false, err.getMessage() != null ? err.getMessage() : "failed"));
                ok = false;
                break;
            }
        }
        // Onboarding stopped before the computer was assigned: give it back.
        boolean checkedOut = steps.stream().anyMatch(s -> ((String) s.get("label")).startsWith("Check out") && Boolean.TRUE.equals(s.get("ok")));
        if (!checkedOut) inTx(() -> computers.releaseReservation(token[0], actor, "onboarding stopped before the computer was assigned"));
        boolean done = ok;
        inTx(() -> {
            audit.log(actor, "ONBOARD_EMPLOYEE", "Employee", employeeId[0].isEmpty() ? "—" : employeeId[0], "Onboarding " + in.firstName() + " " + in.lastName() + ": "
                    + (done ? "all steps completed" : "stopped at \"" + steps.get(steps.size() - 1).get("label") + "\""));
            return null;
        });
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", ok);
        out.put("employeeId", employeeId[0].isEmpty() ? null : employeeId[0]);
        out.put("deviceId", assignedDeviceId[0]);
        out.put("steps", steps);
        return out;
    }

    private record Step(String label, Supplier<String> work) {
    }

    /** Choices for the wizard: departments (with their OU/group), seats, eligible computers. */
    public Map<String, Object> onboardingOptions() {
        return inTx(() -> {
            Instant now = Instant.now();
            List<Department> departments = db.list("from Department d where d.environmentId = :env order by d.name, d.id", Department.class);
            List<LicenseService.LicenseCount> inventory = licenses.inventory();
            List<Asset> laptops = computers.eligibleComputers("LAPTOP", now);
            List<Asset> desktops = computers.eligibleComputers("DESKTOP", now);
            Set<String> groupNames = new HashSet<>(db.list("select g.name from SecurityGroup g where g.environmentId = :env", String.class));
            List<Employee> staff = db.list("from Employee e where e.environmentId = :env and e.employmentStatus = 'ACTIVE' and e.adEnabled = true and e.deletedAt is null"
                    + " order by e.displayName, e.id", Employee.class);
            List<Map<String, Object>> depts = new ArrayList<>();
            for (Department d : departments) {
                String g = OnboardingStatusService.departmentGroupName(d.getName());
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("id", d.getId());
                row.put("name", d.getName());
                row.put("group", groupNames.contains(g) ? g : null);
                row.put("managers", staff.stream().filter(e -> d.getId().equals(e.getDepartmentId())).map(e -> {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("id", e.getId());
                    m.put("displayName", e.getDisplayName());
                    m.put("jobTitle", e.getJobTitle());
                    return m;
                }).toList());
                depts.add(row);
            }
            List<Map<String, Object>> lic = inventory.stream().map(l -> {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("id", l.id());
                m.put("skuName", l.skuName());
                m.put("available", l.available());
                return m;
            }).toList();
            List<Map<String, Object>> laptopRows = laptops.stream().map(this::shapeComputer).toList();
            List<Map<String, Object>> all = new ArrayList<>(laptopRows);
            desktops.stream().map(this::shapeComputer).forEach(all::add);
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("departments", depts);
            out.put("licenses", lic);
            out.put("computers", all);
            out.put("laptops", laptopRows);
            return out;
        });
    }

    private Map<String, Object> shapeComputer(Asset a) {
        Device d = a.getDeviceId() == null ? null : db.find(Device.class, a.getDeviceId());
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", a.getId());
        m.put("assetTag", a.getAssetTag());
        m.put("model", a.getManufacturer() + " " + a.getModel());
        m.put("serialNumber", a.getSerialNumber());
        m.put("kind", ComputerAssignmentService.kindForCategory(a.getCategory()));
        m.put("hostname", d != null ? d.getHostname() : null);
        m.put("conditionRating", a.getConditionRating());
        return m;
    }

    // ── /onboarding/computers ──

    public Map<String, Object> availability() {
        return inTx(() -> Map.of("available", computers.availabilitySummary(Instant.now())));
    }

    public Map<String, Object> autoAssign(String kind, String releaseToken, SimActor actor) {
        return inTx(() -> {
            Map<String, Object> reservation = computers.reserveNextComputer(kind, actor, releaseToken);
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("reservation", reservation);
            if (reservation == null) {
                String label = ComputerAssignmentService.COMPUTER_KINDS.get(kind).label();
                out.put("message", "No eligible " + label + " is in storage. Every " + label + " is assigned, reserved, in repair, retired or in poor condition. Receive or prepare a new "
                        + label + " in Asset Management, then try again.");
            }
            return out;
        });
    }

    public Map<String, Object> reserve(String assetId, String releaseToken, SimActor actor) {
        return inTx(() -> {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("reservation", computers.reserveSpecificComputer(assetId, actor, releaseToken));
            return out;
        });
    }

    public Map<String, Object> autofillName(String kind, String token, SimActor actor) {
        return inTx(() -> computers.autofillComputerName(kind, actor, token));
    }

    public Map<String, Object> release(String token, SimActor actor) {
        return inTx(() -> Map.of("released", computers.releaseReservation(token, actor, "Onboarding cancelled")));
    }
}
