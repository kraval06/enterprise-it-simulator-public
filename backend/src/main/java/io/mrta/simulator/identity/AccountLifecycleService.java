package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.EnvKey;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.AssetMaintenanceEvent;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.LicenseAssignment;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import jakarta.persistence.EntityManager;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Port of accountLifecycleService.ts (identity deletion; the login actions arrive with the operator port). */
@Service
@Transactional
public class AccountLifecycleService {

    public static final List<String> OPEN_TICKET = List.of("NEW", "ASSIGNED", "IN_PROGRESS", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL", "REOPENED");

    public record IdentityDeletion(boolean tombstone, List<String> steps, int archivedTickets, int licensesReleased, int assetsReturned,
            int devicesUnassigned) {
    }

    private final EntityManager em;
    private final SimAuditService audit;
    private final LicenseService licenses;

    public AccountLifecycleService(EntityManager em, SimAuditService audit, LicenseService licenses) {
        this.em = em;
        this.audit = audit;
        this.licenses = licenses;
    }

    private static UUID env() {
        return EnvironmentContext.require();
    }

    private long count(String jpql, String employeeId) {
        return em.createQuery(jpql, Long.class).setParameter("env", env()).setParameter("id", employeeId).getSingleResult();
    }

    /** Whether anything historical still names this employee (then the row stays as a tombstone). */
    public boolean hasHistoricalReferences(String employeeId) {
        em.flush();
        long n = count("select count(t) from Ticket t where t.environmentId = :env and t.requestingEmployeeId = :id", employeeId)
                + em.createQuery("select count(t) from Ticket t where t.environmentId = :env and (t.resolutionCheck like :p or t.scenarioDataJson like :p)", Long.class)
                        .setParameter("env", env()).setParameter("p", "%" + employeeId + "%").getSingleResult()
                + count("select count(w) from RepairWorkOrder w where w.environmentId = :env and w.employeeId = :id", employeeId)
                + count("select count(s) from SignInLog s where s.environmentId = :env and s.employeeId = :id", employeeId)
                + count("select count(a) from MajorIncidentAffected a where a.environmentId = :env and a.employeeId = :id", employeeId)
                + count("select count(s) from SimulationSession s where s.environmentId = :env and s.technicianEmployeeId = :id", employeeId);
        return n > 0;
    }

    /** Removes a person's identity (see the legacy file comment). Runs in the caller's transaction. */
    public IdentityDeletion deleteIdentity(String employeeId, SimActor actor, Instant now) {
        Employee e = em.find(Employee.class, new EnvKey(env(), employeeId));
        if (e == null) {
            throw ApiException.notFound("Employee");
        }
        if (e.getDeletedAt() != null) {
            throw ApiException.badRequest("lifecycle", e.getDisplayName() + "'s identity was already deleted.");
        }
        List<String> done = new ArrayList<>();

        List<Ticket> open = em.createQuery("select t from Ticket t where t.environmentId = :env and t.requestingEmployeeId = :id"
                + " and t.archived = false and t.status in :open order by t.id", Ticket.class)
                .setParameter("env", env()).setParameter("id", employeeId).setParameter("open", OPEN_TICKET).getResultList();
        for (Ticket t : open) {
            String reason = "Requester " + e.getDisplayName() + " (" + e.getEmployeeNumber() + ") was permanently deleted by " + actor.displayName()
                    + "; the request can no longer be completed.";
            t.setArchived(true).setArchivedAt(now).setArchiveReason(reason).setAutoCloseAt(null);
            em.persist(new TicketActivity(env(), Ids.newId()).setTicketId(t.getId()).setActor(actor.displayName()).setAction("ARCHIVED")
                    .setDetails(reason).setTimestamp(now));
            em.createQuery("update EmployeeReply r set r.status = 'CANCELLED', r.pendingKey = null, r.cancelReason = 'Requester deleted', r.updatedAt = :now"
                    + " where r.environmentId = :env and r.ticketId = :t and r.status = 'PENDING'")
                    .setParameter("env", env()).setParameter("t", t.getId()).setParameter("now", now).executeUpdate();
            audit.log(actor, "TICKET_ARCHIVED_REQUESTER_DELETED", "Ticket", t.getId(), t.getNumber() + ": " + reason, true, employeeId);
        }
        if (!open.isEmpty()) done.add(open.size() + " open requested ticket(s) archived");

        List<LicenseAssignment> las = em.createQuery("select a from LicenseAssignment a where a.environmentId = :env and a.employeeId = :id order by a.id",
                LicenseAssignment.class).setParameter("env", env()).setParameter("id", employeeId).getResultList();
        for (LicenseAssignment la : las) {
            em.remove(la);
            licenses.syncAssignedSeats(la.getLicenseId());
        }
        if (!las.isEmpty()) done.add(las.size() + " license assignment(s) released");

        List<Device> devices = em.createQuery("select d from Device d where d.environmentId = :env and d.assignedEmployeeId = :id order by d.id", Device.class)
                .setParameter("env", env()).setParameter("id", employeeId).getResultList();
        devices.forEach(d -> d.setAssignedEmployeeId(null));
        List<Asset> assets = em.createQuery("select a from Asset a where a.environmentId = :env and a.assignedEmployeeId = :id order by a.id", Asset.class)
                .setParameter("env", env()).setParameter("id", employeeId).getResultList();
        for (Asset a : assets) {
            String status = a.getStatus();
            a.setAssignedEmployeeId(null).setStatus("IN_USE".equals(status) ? "IN_STORAGE" : status);
            em.persist(new AssetMaintenanceEvent(env(), Ids.newId()).setAssetId(a.getId()).setEventType("Check-in")
                    .setNotes("Returned to " + ("IN_USE".equals(status) ? "storage" : status.toLowerCase(java.util.Locale.ROOT).replaceFirst("_", " ")) + ": "
                            + e.getDisplayName() + "'s account was permanently deleted.")
                    .setPerformedBy(actor.displayName()).setCreatedAt(now));
        }
        if (!assets.isEmpty() || !devices.isEmpty()) done.add(assets.size() + " asset(s) checked in, " + devices.size() + " device(s) unassigned");

        int groups = delete("GroupMembership", employeeId);
        int roles = delete("EntraRoleAssignment", employeeId);
        int apps = delete("EnterpriseAppAssignment", employeeId);
        delete("EmployeeMailbox", employeeId);
        delete("EmployeeNotification", employeeId);
        done.add(groups + " group membership(s), " + roles + " Entra role(s), " + apps + " app assignment(s) and the mailbox removed");

        List<Employee> reports = em.createQuery("select r from Employee r where r.environmentId = :env and r.managerId = :id", Employee.class)
                .setParameter("env", env()).setParameter("id", employeeId).getResultList();
        reports.forEach(r -> r.setManagerId(e.getManagerId()));
        if (!reports.isEmpty()) done.add(reports.size() + " direct report(s) moved to the next manager");

        SimOperator portal = em.createQuery("select o from SimOperator o where o.environmentId = :env and o.employeeId = :id and o.deletedAt is null order by o.id",
                SimOperator.class).setParameter("env", env()).setParameter("id", employeeId).getResultList().stream().findFirst().orElse(null);
        if (portal != null) {
            String username = portal.getUsername();
            portal.setSessionsRevokedAt(now).setDeletedAt(now).setDeletedUsername(username).setUsername("deleted~" + portal.getId()).setPasswordHash("!");
            done.add("portal login " + username + " removed");
        }

        boolean tombstone = hasHistoricalReferences(employeeId);
        if (tombstone) {
            e.setDeletedAt(now).setDeletedUsername(e.getUsername()).setDeletedEmail(e.getEmail()).setUsername("deleted~" + e.getId())
                    .setEmail("deleted~" + e.getId() + "@deleted.invalid").setEmploymentStatus("TERMINATED").setAdEnabled(false).setAdLockedOut(false)
                    .setAdDistinguishedName(null).setEntraSynced(false).setEntraEnabled(false).setEntraObjectId(null).setEntraSignInBlocked(true)
                    .setEntraSessionsRevokedAt(now).setOrganizationalUnitId(null).setManagerId(null);
            done.add("identity removed; record kept only as history for tickets, work orders and sign-in logs");
        } else {
            em.createQuery("update SimOperator o set o.employeeId = null where o.environmentId = :env and o.employeeId = :id")
                    .setParameter("env", env()).setParameter("id", employeeId).executeUpdate();
            em.createQuery("update SimOperator o set o.staffEmployeeId = null where o.environmentId = :env and o.staffEmployeeId = :id")
                    .setParameter("env", env()).setParameter("id", employeeId).executeUpdate();
            em.remove(e);
            done.add("employee record deleted (nothing historical referred to it)");
        }
        audit.log(actor, "DELETE_EMPLOYEE_IDENTITY", "Employee", employeeId, e.getDisplayName() + " (" + e.getEmployeeNumber() + ", "
                + (tombstone ? e.getDeletedUsername() : e.getUsername()) + ") permanently deleted: " + String.join("; ", done));
        return new IdentityDeletion(tombstone, done, open.size(), las.size(), assets.size(), devices.size());
    }

    private int delete(String entity, String employeeId) {
        return em.createQuery("delete from " + entity + " x where x.environmentId = :env and x.employeeId = :id")
                .setParameter("env", env()).setParameter("id", employeeId).executeUpdate();
    }
}
