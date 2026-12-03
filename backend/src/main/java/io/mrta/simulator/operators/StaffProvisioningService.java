package io.mrta.simulator.operators;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.AssetMaintenanceEvent;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.LicenseAssignment;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.identity.EmployeeService;
import io.mrta.simulator.identity.LicenseService;
import io.mrta.simulator.onboarding.ComputerAssignmentService;
import io.mrta.simulator.onboarding.OnboardingStatusService;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimRole;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Port of staffProvisioningService.ts. A staff login (ADMIN or TECHNICIAN) is a real employee: an Employee linked through
 * staffEmployeeId, with an AD account in the IT OU and the role's groups, an Entra identity, a Microsoft 365 license and a
 * managed, Intune-enrolled laptop that also appears in Asset Management. ensureStaffIdentity is idempotent and completes
 * whatever is missing; it runs inside the caller's transaction.
 */
@Service
@Transactional
public class StaffProvisioningService {

    public static final Map<SimRole, List<String>> STAFF_JOB_TITLES = Map.of(SimRole.TECHNICIAN, List.of("IT Support Technician", "Help Desk Technician"),
            SimRole.ADMIN, List.of("IT Administrator", "Systems Administrator"));
    public static final String DEFAULT_STAFF_LICENSE = "Microsoft 365 E3";
    static final String IT_DEPARTMENT = "Information Technology";
    static final List<String> BASE_GROUPS = List.of("All-Employees", "VPN-Users");
    static final List<String> ADMIN_GROUPS = List.of("IT-SystemAdmins", "Domain Admins");
    static final List<String> TECH_GROUPS = List.of("IT-Helpdesk-L1", "IT-Helpdesk-L2");

    public record Input(String firstName, String lastName, String jobTitle, String linkEmployeeId) {
        public static final Input NONE = new Input(null, null, null, null);
    }

    public record Result(Employee employee, List<String> steps, boolean createdEmployee, String deviceId, String capacityChanges) {
    }

    private final Db db;
    private final DeviceOps ops;
    private final DeviceService devices;
    private final EmployeeService employees;
    private final LicenseService licenses;
    private final ComputerAssignmentService computers;

    public StaffProvisioningService(Db db, DeviceOps ops, DeviceService devices, EmployeeService employees, LicenseService licenses,
            ComputerAssignmentService computers) {
        this.db = db;
        this.ops = ops;
        this.devices = devices;
        this.employees = employees;
        this.licenses = licenses;
        this.computers = computers;
    }

    /** The role's security groups: help desk tier for technicians, admin groups for administrators. */
    public static List<String> staffGroupsFor(SimRole role, String jobTitle) {
        List<String> out = new ArrayList<>(BASE_GROUPS);
        if (role == SimRole.ADMIN) {
            out.addAll(ADMIN_GROUPS);
        } else {
            out.add("IT Support Technician".equals(jobTitle) ? "IT-Helpdesk-L2" : "IT-Helpdesk-L1");
        }
        return out;
    }

    /** "Jordan Lee (Technician)" → Jordan / Lee. One word becomes the first name. */
    public static String[] splitDisplayName(String displayName) {
        String[] words = Arrays.stream(displayName.replaceAll("\\(.*?\\)", " ").strip().split("\\s+")).filter(w -> !w.isEmpty()).toArray(String[]::new);
        if (words.length == 0) return new String[] {"Staff", ""};
        return new String[] {words[0], String.join(" ", Arrays.copyOfRange(words, 1, words.length))};
    }

    private static boolean blank(String s) {
        return s == null || s.strip().isEmpty();
    }

    private SimOperator otherLogin(String employeeId, String operatorId) {
        return db.first("from SimOperator o where o.environmentId = :env and o.staffEmployeeId = :e and o.deletedAt is null and o.id <> :id order by o.id", SimOperator.class,
                "e", employeeId, "id", operatorId).orElse(null);
    }

    private Employee claim(SimOperator op, Employee e, List<String> steps) {
        if ("TERMINATED".equals(e.getEmploymentStatus())) throw ApiException.status(400, e.getDisplayName() + " has been offboarded (terminated) and can't hold a staff login.");
        SimOperator other = otherLogin(e.getId(), op.getId());
        if (other != null) throw ApiException.status(400, e.getDisplayName() + " is already linked to the staff login \"" + other.getUsername() + "\".");
        // Operator.staffEmployeeId is unique: an archived login keeps its link, so the person can't take a second one
        // (legacy fails the same way, on the unique constraint).
        SimOperator archived = db.first("from SimOperator o where o.environmentId = :env and o.staffEmployeeId = :e and o.id <> :id order by o.id", SimOperator.class,
                "e", e.getId(), "id", op.getId()).orElse(null);
        if (archived != null) {
            throw ApiException.status(400, e.getDisplayName() + " is still linked to the deleted staff login \"" + archived.getDeletedUsername() + "\" and can't be linked to another.");
        }
        steps.add("Linked existing employee " + e.getDisplayName() + " (" + e.getEmployeeNumber() + ", " + e.getUsername() + ")");
        return e;
    }

    private OrganizationalUnit itOu() {
        return db.first("from OrganizationalUnit o where o.environmentId = :env and o.name = :n and o.parentId is null order by o.id", OrganizationalUnit.class, "n",
                IT_DEPARTMENT).orElse(null);
    }

    private record Resolved(Employee employee, boolean created) {
    }

    private Resolved resolveEmployee(SimOperator op, Input input, List<String> steps) {
        if (op.getStaffEmployeeId() != null) {
            Employee e = db.find(Employee.class, op.getStaffEmployeeId());
            if (e == null) throw ApiException.status(400, "No Employee found");
            return new Resolved(e, false);
        }
        if (input.linkEmployeeId() != null) {
            Employee e = db.find(Employee.class, input.linkEmployeeId());
            if (e == null) throw ApiException.status(400, "The employee to link no longer exists.");
            return new Resolved(claim(op, e, steps), false);
        }
        // Accounts created before the link existed share the AD username.
        Employee same = db.first("from Employee e where e.environmentId = :env and e.username = :u", Employee.class, "u", op.getUsername()).orElse(null);
        if (same != null) {
            SimOperator other = otherLogin(same.getId(), op.getId());
            if (other != null) {
                throw ApiException.status(400, "The AD username \"" + op.getUsername() + "\" belongs to " + same.getDisplayName() + ", who is already linked to \""
                        + other.getUsername() + "\". Choose another username.");
            }
            return new Resolved(claim(op, same, steps), false);
        }
        String firstName;
        String lastName;
        if (!blank(input.firstName())) {
            firstName = input.firstName().strip();
            lastName = input.lastName() == null ? "" : input.lastName().strip();
        } else {
            String[] names = splitDisplayName(op.getDisplayName());
            firstName = names[0];
            lastName = names[1];
        }
        List<String> titles = STAFF_JOB_TITLES.get(op.getRole());
        String jobTitle = input.jobTitle() != null ? input.jobTitle() : titles != null ? titles.get(0) : "IT Support Technician";
        String displayName = lastName.isEmpty() ? firstName : firstName + " " + lastName;
        Department department = db.first("from Department d where d.environmentId = :env and d.name = :n order by d.id", Department.class, "n", IT_DEPARTMENT).orElse(null);
        OrganizationalUnit ou = itOu();
        Employee director = department == null ? null
                : db.first("from Employee e where e.environmentId = :env and e.departmentId = :d and e.jobTitle = 'IT Director' and e.employmentStatus = 'ACTIVE'"
                        + " order by e.employeeNumber", Employee.class, "d", department.getId()).orElse(null);
        String number = employees.nextEmployeeNumber();
        int seq = Integer.parseInt(number.substring(3));
        Instant now = Instant.now();
        Org org = ops.org();
        String email = org.emailFor(op.getUsername());
        if (db.count("select count(e) from Employee e where e.environmentId = :env and e.email = :m", "m", email) > 0) {
            throw ApiException.status(400, "The address " + email + " is already in use.");
        }
        String ext = String.valueOf(1000 + seq);
        Employee employee = new Employee(Db.env(), Ids.newId()).setEmployeeNumber(number).setFirstName(firstName).setLastName(lastName).setDisplayName(displayName)
                .setJobTitle(jobTitle).setEmail(email).setUsername(op.getUsername()).setOfficeLocation("IT Data Center Annex")
                .setPhoneExtension(ext.substring(Math.max(0, ext.length() - 4))).setDepartmentId(department != null ? department.getId() : null)
                .setOrganizationalUnitId(ou != null ? ou.getId() : null).setManagerId(director != null ? director.getId() : null)
                .setAdDistinguishedName(org.distinguishedName(displayName, "InformationTechnology")).setAdEnabled(true).setAdPasswordLastSet(now).setCreatedAt(now)
                .setUpdatedAt(now);
        db.persist(employee);
        db.flush();
        steps.add("Created AD account " + employee.getUsername() + " (UPN " + email + ") in OU=" + (ou != null ? ou.getName() : "Users") + ", " + jobTitle);
        return new Resolved(employee, true);
    }

    /** Completes the employee side of a staff login. Runs in the caller's transaction. */
    public Result ensureStaffIdentity(String operatorId, Input input) {
        SimOperator op = db.find(SimOperator.class, operatorId);
        if (op == null) throw ApiException.status(400, "No Operator found");
        if (op.isSystem() || op.getDeletedAt() != null || !op.isStaff()) throw ApiException.status(400, "Only active administrator and technician logins have a staff identity.");
        SimRole role = op.getRole();
        List<String> steps = new ArrayList<>();
        Resolved resolved = resolveEmployee(op, input, steps);
        Employee employee = resolved.employee();
        if (!employee.getId().equals(op.getStaffEmployeeId())) {
            op.setStaffEmployeeId(employee.getId());
            db.flush();
        }

        // Groups for the role (and the IT department group if it exists).
        Set<String> groupNames = new LinkedHashSet<>(staffGroupsFor(role, employee.getJobTitle()));
        groupNames.add(OnboardingStatusService.departmentGroupName(IT_DEPARTMENT));
        List<SecurityGroup> groups = db.list("from SecurityGroup g where g.environmentId = :env and g.name in :n order by g.name", SecurityGroup.class, "n", groupNames);
        Set<String> have = new HashSet<>(db.list("select m.groupId from GroupMembership m where m.environmentId = :env and m.employeeId = :e", String.class, "e",
                employee.getId()));
        List<SecurityGroup> added = groups.stream().filter(g -> !have.contains(g.getId())).toList();
        for (SecurityGroup g : added) db.persist(new GroupMembership(Db.env(), Ids.newId()).setEmployeeId(employee.getId()).setGroupId(g.getId()));
        if (!added.isEmpty()) steps.add("Added to " + added.stream().map(SecurityGroup::getName).collect(Collectors.joining(", ")));
        db.flush();

        if (!employee.isEntraSynced() || employee.getEntraLastSync() == null) {
            employee = employees.syncToEntra(employee.getId());
            steps.add("Synced to Entra ID (" + employee.getEntraObjectId() + ")");
        }

        // Microsoft 365: capacity first (the new person counts), then the default SKU.
        var capacity = licenses.ensureCapacity();
        boolean hasM365 = db.count("select count(a) from LicenseAssignment a, License l where a.environmentId = :env and l.environmentId = :env and l.id = a.licenseId"
                + " and a.employeeId = :e and l.skuName like 'Microsoft 365%'", "e", employee.getId()) > 0;
        if (!hasM365) {
            License license = db.first("from License l where l.environmentId = :env and l.skuName = :s", License.class, "s", DEFAULT_STAFF_LICENSE)
                    .orElseThrow(() -> ApiException.status(400, "The " + DEFAULT_STAFF_LICENSE + " license SKU doesn't exist, so the account can't be licensed."));
            db.persist(new LicenseAssignment(Db.env(), Ids.newId()).setEmployeeId(employee.getId()).setLicenseId(license.getId()));
            licenses.syncAssignedSeats(license.getId());
            steps.add("Assigned " + license.getSkuName());
        }

        // A managed computer: a spare laptop from storage, or a newly provisioned one.
        String deviceId = null;
        boolean hasComputer = db.count("select count(d) from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false"
                + " and d.deviceType in ('WINDOWS_LAPTOP', 'WINDOWS_DESKTOP')", "e", employee.getId()) > 0;
        if (!hasComputer) {
            Instant now = Instant.now();
            Asset asset = computers.eligibleComputers("LAPTOP", now).stream().filter(a -> a.getDeviceId() == null).findFirst().orElse(null);
            String source = "from storage";
            if (asset == null) {
                String tag = computers.nextAssetTag();
                String suffix = op.getId().substring(Math.max(0, op.getId().length() - 4)).toUpperCase(Locale.ROOT);
                asset = db.persist(new Asset(Db.env(), Ids.newId()).setAssetTag(tag).setSerialNumber("PRV" + tag.replaceAll("\\D", "") + suffix).setManufacturer("Dell")
                        .setModel("Latitude 7440").setCategory("LAPTOP").setPurchaseDate(now).setWarrantyExpiration(now.plus(Duration.ofDays(3 * 365)))
                        .setLocation("IT Data Center Annex - Hardware Cage").setStatus("IN_STORAGE")
                        .setNotes("Provisioned for a new staff account: no spare laptop was in storage.").setCreatedAt(now).setUpdatedAt(now));
                db.persist(new AssetMaintenanceEvent(Db.env(), Ids.newId()).setAssetId(asset.getId()).setEventType("Received")
                        .setNotes("Purchased and received for staff provisioning.").setPerformedBy("System"));
                db.flush();
                source = "newly provisioned";
            }
            OrganizationalUnit ou = itOu();
            String hostname = computers.nextComputerName("LAPTOP", null, Instant.now());
            Device device = devices.insertManagedDevice(hostname, "WINDOWS_LAPTOP", ou != null ? ou.getId() : null, employee.getId(), computers.leaseAddress());
            device.setIntuneEnrolled(true).setDomainJoined(true).setEncryptionEnabled(true).setEntraDeviceEnabled(true).setStorageGB(512).setRamGB(16)
                    .setUpdatedAt(Instant.now());
            asset.setAssignedEmployeeId(employee.getId()).setStatus("IN_USE").setDeviceId(device.getId()).setUpdatedAt(Instant.now());
            db.persist(new AssetMaintenanceEvent(Db.env(), Ids.newId()).setAssetId(asset.getId()).setEventType("Check-out")
                    .setNotes("Checked out to " + employee.getDisplayName() + " (" + employee.getEmployeeNumber() + ") as " + hostname + ".").setPerformedBy("System"));
            db.flush();
            deviceId = device.getId();
            steps.add("Assigned " + asset.getAssetTag() + " (" + asset.getManufacturer() + " " + asset.getModel() + ", " + source + ") as " + hostname
                    + ", enrolled in Intune and joined to the domain");
        }
        return new Result(employee, steps, resolved.created(), deviceId, LicenseService.describeCapacityChanges(capacity));
    }

    /** Evaluates the new computer against the real Intune policies. */
    public void evaluateProvisionedDevice(String deviceId) {
        if (deviceId == null) return;
        boolean compliant = devices.evaluateDeviceCompliance(deviceId).compliant();
        Instant now = Instant.now();
        db.find(Device.class, deviceId).setComplianceStatus(compliant ? "COMPLIANT" : "NONCOMPLIANT").setLastCheckIn(now).setUpdatedAt(now);
        db.flush();
    }

    /** Group changes when a staff login's role changes (in the role-change transaction). */
    public List<String> applyRoleGroups(String operatorId, SimRole role) {
        SimOperator op = db.find(SimOperator.class, operatorId);
        if (op == null || op.getStaffEmployeeId() == null) return List.of();
        Employee employee = db.find(Employee.class, op.getStaffEmployeeId());
        if (employee == null) throw ApiException.status(400, "No Employee found");
        Set<String> want = new LinkedHashSet<>(staffGroupsFor(role, employee.getJobTitle()));
        List<String> revoke = role == SimRole.ADMIN ? List.of() : ADMIN_GROUPS;
        Set<String> names = new LinkedHashSet<>(want);
        names.addAll(revoke);
        names.addAll(TECH_GROUPS);
        List<String> changes = new ArrayList<>();
        for (SecurityGroup g : db.list("from SecurityGroup g where g.environmentId = :env and g.name in :n order by g.name", SecurityGroup.class, "n", names)) {
            GroupMembership member = db.first("from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g order by m.id",
                    GroupMembership.class, "e", employee.getId(), "g", g.getId()).orElse(null);
            if (want.contains(g.getName()) && member == null) {
                db.persist(new GroupMembership(Db.env(), Ids.newId()).setEmployeeId(employee.getId()).setGroupId(g.getId()));
                changes.add("+" + g.getName());
            } else if (revoke.contains(g.getName()) && member != null) {
                db.remove(member);
                changes.add("-" + g.getName());
            }
        }
        db.flush();
        return changes;
    }
}
