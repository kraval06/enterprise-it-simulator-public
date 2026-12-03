package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.EnvKey;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.LicenseAssignment;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import jakarta.persistence.EntityManager;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Port of licenseService.ts + licenseInventory.ts: assignment rows are the truth; capacity covers the organisation. */
@Service
@Transactional
public class LicenseService {

    public record LicenseCount(String id, String skuName, int totalSeats, long assignedSeats, long available) {
    }

    public record CapacityChange(String skuName, int fromTotal, int toTotal, int fromAssignedMirror, int assigned) {
    }

    private final EntityManager em;
    private final SimAuditService audit;

    public LicenseService(EntityManager em, SimAuditService audit) {
        this.em = em;
        this.audit = audit;
    }

    private static UUID env() {
        return EnvironmentContext.require();
    }

    private long assignedCount(String licenseId) {
        return em.createQuery("select count(a) from LicenseAssignment a where a.environmentId = :env and a.licenseId = :l", Long.class)
                .setParameter("env", env()).setParameter("l", licenseId).getSingleResult();
    }

    @Transactional(readOnly = true)
    public List<LicenseCount> inventory() {
        List<LicenseCount> out = new ArrayList<>();
        for (License l : em.createQuery("select l from License l where l.environmentId = :env order by l.skuName, l.id", License.class)
                .setParameter("env", env()).getResultList()) {
            long assigned = assignedCount(l.getId());
            out.add(new LicenseCount(l.getId(), l.getSkuName(), l.getTotalSeats(), assigned, l.getTotalSeats() - assigned));
        }
        return out;
    }

    LicenseCount count(String licenseId) {
        License l = license(licenseId);
        long assigned = assignedCount(licenseId);
        return new LicenseCount(l.getId(), l.getSkuName(), l.getTotalSeats(), assigned, l.getTotalSeats() - assigned);
    }

    private License license(String id) {
        License l = em.find(License.class, new EnvKey(env(), id));
        if (l == null) {
            throw ApiException.badRequest("not_found", "License not found");
        }
        return l;
    }

    public List<CapacityChange> ensureCapacity() {
        long active = em.createQuery("select count(e) from Employee e where e.environmentId = :env and e.employmentStatus <> 'TERMINATED'", Long.class)
                .setParameter("env", env()).getSingleResult();
        List<CapacityChange> changes = new ArrayList<>();
        for (License l : em.createQuery("select l from License l where l.environmentId = :env order by l.id", License.class)
                .setParameter("env", env()).getResultList()) {
            int assigned = (int) assignedCount(l.getId());
            int total = (int) Math.max(Math.max(l.getTotalSeats(), active), assigned);
            if (total == l.getTotalSeats() && assigned == l.getAssignedSeats()) {
                continue;
            }
            changes.add(new CapacityChange(l.getSkuName(), l.getTotalSeats(), total, l.getAssignedSeats(), assigned));
            l.setTotalSeats(total).setAssignedSeats(assigned);
        }
        return changes;
    }

    public int syncAssignedSeats(String licenseId) {
        em.flush();
        int assigned = (int) assignedCount(licenseId);
        license(licenseId).setAssignedSeats(assigned);
        return assigned;
    }

    public static String describeCapacityChanges(List<CapacityChange> changes) {
        return changes.stream().map(c -> c.fromTotal() != c.toTotal()
                ? c.skuName() + ": total " + c.fromTotal() + " → " + c.toTotal() + " (" + c.assigned() + " assigned)"
                : c.skuName() + ": assigned count corrected " + c.fromAssignedMirror() + " → " + c.assigned()).collect(Collectors.joining("; "));
    }

    private Employee employee(String id) {
        Employee e = em.find(Employee.class, new EnvKey(env(), id));
        if (e == null) {
            throw ApiException.badRequest("not_found", "Employee not found");
        }
        return e;
    }

    private LicenseAssignment assignment(String employeeId, String licenseId) {
        return em.createQuery("select a from LicenseAssignment a where a.environmentId = :env and a.employeeId = :e and a.licenseId = :l",
                LicenseAssignment.class).setParameter("env", env()).setParameter("e", employeeId).setParameter("l", licenseId)
                .getResultList().stream().findFirst().orElse(null);
    }

    public void assign(String employeeId, String licenseId, SimActor actor) {
        Employee employee = employee(employeeId);
        License license = license(licenseId);
        if (assignment(employeeId, licenseId) != null) {
            throw ApiException.badRequest("license", employee.getDisplayName() + " already has " + license.getSkuName() + ".");
        }
        List<CapacityChange> capacity = ensureCapacity();
        LicenseCount before = count(licenseId);
        if (before.available() <= 0) {
            throw ApiException.badRequest("license", "No " + license.getSkuName() + " seats available (" + before.assignedSeats() + "/"
                    + before.totalSeats() + " assigned).");
        }
        em.persist(new LicenseAssignment(env(), Ids.newId()).setEmployeeId(employeeId).setLicenseId(licenseId).setAssignedAt(Instant.now()));
        syncAssignedSeats(licenseId);
        audit.log(actor, "LICENSE_ASSIGN", "Employee", employeeId, "Assigned " + license.getSkuName() + " to " + employee.getDisplayName());
        if (!capacity.isEmpty()) {
            audit.log(actor, "LICENSE_CAPACITY_ADJUST", "License", "*", describeCapacityChanges(capacity));
        }
    }

    public void remove(String employeeId, String licenseId, SimActor actor) {
        LicenseAssignment a = assignment(employeeId, licenseId);
        if (a == null) {
            throw ApiException.badRequest("license", "That license isn't assigned to this employee.");
        }
        Employee employee = employee(employeeId);
        License license = license(licenseId);
        em.remove(a);
        syncAssignedSeats(licenseId);
        audit.log(actor, "LICENSE_REMOVE", "Employee", employeeId, "Removed " + license.getSkuName() + " from " + employee.getDisplayName());
    }
}
