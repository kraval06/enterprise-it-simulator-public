package io.mrta.simulator.directory;

import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.Like;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.domain.repo.DepartmentRepository;
import io.mrta.simulator.domain.repo.OrganizationalUnitRepository;
import io.mrta.simulator.domain.repo.SoftwareCatalogAppRepository;
import io.mrta.simulator.simaudit.AuditEventRepository;
import jakarta.persistence.EntityManager;
import java.util.Map;
import org.springframework.data.domain.Sort;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.node.ObjectNode;

/** Read-only directory lists (legacy route handlers that queried Prisma directly). */
@Service
@Transactional(readOnly = true)
public class DirectoryService {

    private final DepartmentRepository departments;
    private final OrganizationalUnitRepository ous;
    private final SoftwareCatalogAppRepository apps;
    private final AuditEventRepository audit;
    private final EntityManager em;
    private final ApiJson json;

    DirectoryService(DepartmentRepository departments, OrganizationalUnitRepository ous, SoftwareCatalogAppRepository apps,
            AuditEventRepository audit, EntityManager em, ApiJson json) {
        this.departments = departments;
        this.ous = ous;
        this.apps = apps;
        this.audit = audit;
        this.em = em;
        this.json = json;
    }

    public Map<String, Object> departments() {
        return Map.of("departments", departments.findByEnvironmentId(EnvironmentContext.require(), Sort.by("name", "id")));
    }

    public Map<String, Object> ous() {
        return Map.of("ous", ous.findByEnvironmentId(EnvironmentContext.require(), Sort.by("path", "id")));
    }

    public Map<String, Object> softwareCatalog() {
        return Map.of("apps", apps.findByEnvironmentId(EnvironmentContext.require(), Sort.by("name", "id")));
    }

    public Map<String, Object> audit() {
        return Map.of("events", em.createQuery(
                "select a from AuditEvent a where a.environmentId = :env order by a.timestamp desc, a.id", io.mrta.simulator.simaudit.AuditEvent.class)
                .setParameter("env", EnvironmentContext.require()).setMaxResults(200).getResultList());
    }

    public Map<String, Object> signInLogs(String result, String employeeId, String q) {
        String query = q == null ? "" : q.strip();
        StringBuilder jpql = new StringBuilder("select s, e from SignInLog s left join Employee e on e.environmentId = s.environmentId and e.id = s.employeeId"
                + " where s.environmentId = :env");
        if (result != null) jpql.append(" and s.result = :result");
        if (employeeId != null) jpql.append(" and s.employeeId = :employeeId");
        if (!query.isEmpty()) {
            jpql.append(" and (lower(s.application) like :q escape '\\' or lower(s.location) like :q escape '\\'"
                    + " or lower(e.displayName) like :q escape '\\')");
        }
        jpql.append(" order by s.timestamp desc, s.id");
        var tq = em.createQuery(jpql.toString(), Object[].class).setParameter("env", EnvironmentContext.require()).setMaxResults(200);
        if (result != null) tq.setParameter("result", result);
        if (employeeId != null) tq.setParameter("employeeId", employeeId);
        if (!query.isEmpty()) tq.setParameter("q", Like.contains(query));
        var logs = json.arrayNode();
        for (Object[] r : tq.getResultList()) {
            ObjectNode row = json.row(r[0]);
            row.set("employee", r[1] == null ? json.mapper().nullNode() : json.pick(r[1], "id", "displayName", "username"));
            logs.add(row);
        }
        return Map.of("logs", logs);
    }

}
