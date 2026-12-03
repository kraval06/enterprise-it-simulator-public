package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EmployeeMailbox;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import jakarta.persistence.EntityManager;
import java.time.Instant;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.node.ObjectNode;

/** Port of the mailbox part of deviceIssueService.ts (Exchange admin for one employee). */
@Service
@Transactional
public class MailboxService {

    private final EntityManager em;
    private final SimAuditService audit;
    private final ApiJson json;

    public MailboxService(EntityManager em, SimAuditService audit, ApiJson json) {
        this.em = em;
        this.audit = audit;
        this.json = json;
    }

    /** Created on first look, with a stable pseudo-random size derived from the employee id. */
    public EmployeeMailbox ensure(String employeeId) {
        var existing = em.createQuery("select m from EmployeeMailbox m where m.environmentId = :env and m.employeeId = :e", EmployeeMailbox.class)
                .setParameter("env", EnvironmentContext.require()).setParameter("e", employeeId).getResultList();
        if (!existing.isEmpty()) {
            return existing.get(0);
        }
        if (em.find(Employee.class, new io.mrta.simulator.common.tenancy.EnvKey(EnvironmentContext.require(), employeeId)) == null) {
            throw ApiException.badRequest("not_found", "Employee not found");
        }
        int h = 0;
        for (char c : employeeId.toCharArray()) {
            h = (h * 31 + c) % 997;
        }
        EmployeeMailbox m = new EmployeeMailbox(EnvironmentContext.require(), Ids.newId()).setEmployeeId(employeeId)
                .setUsedGB(8 + (h % 30)).setQuotaGB(50).setUpdatedAt(Instant.now());
        em.persist(m);
        em.flush();
        return m;
    }

    public ObjectNode get(String employeeId) {
        EmployeeMailbox m = ensure(employeeId);
        ObjectNode n = json.row(m);
        var list = json.arrayNode();
        if (m.getDelegates() != null && !m.getDelegates().isEmpty()) {
            Arrays.stream(m.getDelegates().split(",", -1)).forEach(list::add);
        }
        n.set("delegateList", list);
        n.put("percentUsed", Math.round((m.getUsedGB() / m.getQuotaGB()) * 100));
        return n;
    }

    private void audit(SimActor actor, String employeeId, String details) {
        Employee e = em.find(Employee.class, new io.mrta.simulator.common.tenancy.EnvKey(EnvironmentContext.require(), employeeId));
        audit.log(actor, "MAILBOX_CHANGE", "Employee", employeeId, e.getUsername() + ": " + details);
    }

    public void enableArchive(String employeeId, SimActor actor) {
        EmployeeMailbox m = ensure(employeeId);
        if (m.isArchiveEnabled()) {
            throw ApiException.badRequest("mailbox", "The archive is already enabled for this mailbox.");
        }
        m.setArchiveEnabled(true).setUsedGB(Math.round(m.getUsedGB() * 0.4 * 10) / 10.0);
        audit(actor, employeeId, "in-place archive enabled");
    }

    public void removeForwarding(String employeeId, SimActor actor) {
        EmployeeMailbox m = ensure(employeeId);
        if (m.getForwardingAddress() == null || m.getForwardingAddress().isEmpty()) {
            throw ApiException.badRequest("mailbox", "This mailbox has no forwarding rule.");
        }
        String was = m.getForwardingAddress();
        m.setForwardingAddress(null);
        audit(actor, employeeId, "forwarding to " + was + " removed");
    }

    public void setDelegate(String employeeId, String delegateUsername, boolean add, SimActor actor) {
        List<String> found = em.createQuery("select e.username from Employee e where e.environmentId = :env and e.username = :u", String.class)
                .setParameter("env", EnvironmentContext.require()).setParameter("u", delegateUsername).getResultList();
        if (found.isEmpty()) {
            throw ApiException.badRequest("mailbox", "No employee with username " + delegateUsername + ".");
        }
        String delegate = found.get(0);
        EmployeeMailbox m = ensure(employeeId);
        LinkedHashSet<String> list = new LinkedHashSet<>();
        if (m.getDelegates() != null && !m.getDelegates().isEmpty()) {
            list.addAll(Arrays.asList(m.getDelegates().split(",", -1)));
        }
        if (add) list.add(delegate);
        else list.remove(delegate);
        m.setDelegates(String.join(",", list));
        audit(actor, employeeId, delegate + " " + (add ? "granted" : "removed from") + " Full Access");
    }
}
