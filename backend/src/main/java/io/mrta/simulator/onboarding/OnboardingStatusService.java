package io.mrta.simulator.onboarding;

import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import java.time.Instant;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** The read-only half of onboardingService.ts: finding a new hire and the onboarding checklist. */
@Service
@Transactional(readOnly = true)
public class OnboardingStatusService {

    public record Step(String key, String label, boolean ok, String detail) {
    }

    private final Db db;

    public OnboardingStatusService(Db db) {
        this.db = db;
    }

    public static String departmentGroupName(String departmentName) {
        return "Dept-" + departmentName.replaceAll("\\band\\b", "").replaceAll("[^A-Za-z]", "");
    }

    public Employee findNewHire(String firstName, String lastName, Instant since) {
        return db.first("from Employee e where e.environmentId = :env and e.firstName = :f and e.lastName = :l and e.createdAt >= :s order by e.createdAt desc, e.id",
                Employee.class, "f", firstName, "l", lastName, "s", since).orElse(null);
    }

    public List<Step> onboardingStatus(String employeeId, String departmentId, String licenseId) {
        Employee e = db.require(Employee.class, employeeId, "Employee");
        Department dept = db.require(Department.class, departmentId, "Department");
        OrganizationalUnit ou = db.first("from OrganizationalUnit o where o.environmentId = :env and o.name = :n order by o.id", OrganizationalUnit.class, "n", dept.getName())
                .orElse(null);
        License license = db.require(License.class, licenseId, "License");
        String groupName = departmentGroupName(dept.getName());
        boolean inGroup = db.count("select count(m) from GroupMembership m, SecurityGroup g where m.environmentId = :env and g.environmentId = :env and g.id = m.groupId"
                + " and m.employeeId = :e and g.name = :n", "e", employeeId, "n", groupName) > 0;
        boolean licensed = db.count("select count(l) from LicenseAssignment l where l.environmentId = :env and l.employeeId = :e and l.licenseId = :l", "e", employeeId,
                "l", licenseId) > 0;
        Asset laptop = db.first("from Asset a where a.environmentId = :env and a.assignedEmployeeId = :e and a.category = 'LAPTOP' and a.status = 'IN_USE' order by a.id",
                Asset.class, "e", employeeId).orElse(null);
        Device device = db.first("from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false and d.deviceType = 'WINDOWS_LAPTOP' order by d.id",
                Device.class, "e", employeeId).orElse(null);
        boolean inOu = ou != null && ou.getId().equals(e.getOrganizationalUnitId());
        boolean deptOk = dept.getId().equals(e.getDepartmentId());
        return List.of(
                new Step("ad", "AD account created and enabled", e.isAdEnabled(), e.isAdEnabled() ? e.getUsername() + " exists in Active Directory" : e.getUsername() + " is disabled"),
                new Step("dept", "Department and OU: " + dept.getName(), deptOk && inOu,
                        !deptOk ? "Department isn't set to the requested one" : !inOu ? "Account isn't in OU=" + dept.getName() : "In OU=" + dept.getName()),
                new Step("group", "Member of " + groupName, inGroup, inGroup ? "Department group membership in place" : "Not a member of " + groupName),
                new Step("entra", "Synced to Entra ID", e.isEntraEnabled() && e.getEntraLastSync() != null, e.isEntraEnabled() ? "Cloud account enabled" : "Entra account not enabled/synced"),
                new Step("license", license.getSkuName(), licensed, licensed ? "License assigned" : license.getSkuName() + " not assigned"),
                new Step("laptop", "Laptop checked out", laptop != null,
                        laptop != null ? laptop.getAssetTag() + " (" + laptop.getManufacturer() + " " + laptop.getModel() + ")" : "No laptop asset is assigned and In Use"),
                new Step("device", "Laptop enrolled in Intune and domain-joined", device != null && device.isIntuneEnrolled() && device.isDomainJoined(),
                        device == null ? "No managed Windows laptop is assigned to the employee"
                                : !device.isIntuneEnrolled() ? device.getHostname() + " isn't enrolled in Intune"
                                : !device.isDomainJoined() ? device.getHostname() + " isn't joined to the domain" : device.getHostname() + " enrolled"));
    }
}
