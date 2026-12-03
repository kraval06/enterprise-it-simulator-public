package io.mrta.simulator.directory;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.EnvKey;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.NestedGroupMembership;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.repo.SecurityGroupRepository;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import jakarta.persistence.EntityManager;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.node.ObjectNode;

/** Port of groupService.ts and the /api/groups route handlers. */
@Service
@Transactional
public class GroupService {

    private final SecurityGroupRepository groups;
    private final EntityManager em;
    private final SimAuditService audit;
    private final ApiJson json;

    public GroupService(SecurityGroupRepository groups, EntityManager em, SimAuditService audit, ApiJson json) {
        this.groups = groups;
        this.em = em;
        this.audit = audit;
        this.json = json;
    }

    private static UUID env() {
        return EnvironmentContext.require();
    }

    private SecurityGroup group(String id, boolean badRequest) {
        return groups.findByEnvironmentIdAndId(env(), id).orElseThrow(() -> badRequest
                ? ApiException.badRequest("not_found", "Group not found")
                : ApiException.notFound("Group"));
    }

    private Employee employee(String id) {
        Employee e = em.find(Employee.class, new EnvKey(env(), id));
        if (e == null) {
            throw ApiException.badRequest("not_found", "Employee not found");
        }
        return e;
    }

    /** GET /api/groups: every group with _count.members, by name. */
    @Transactional(readOnly = true)
    public Map<String, Object> list() {
        Map<String, Long> counts = new java.util.HashMap<>();
        em.createQuery("select m.groupId, count(m) from GroupMembership m where m.environmentId = :env group by m.groupId", Object[].class)
                .setParameter("env", env()).getResultList().forEach(r -> counts.put((String) r[0], (Long) r[1]));
        var out = json.arrayNode();
        for (SecurityGroup g : groups.findByEnvironmentId(env(), org.springframework.data.domain.Sort.by("name", "id"))) {
            ObjectNode n = json.row(g);
            n.putObject("_count").put("members", counts.getOrDefault(g.getId(), 0L));
            out.add(n);
        }
        return Map.of("groups", out);
    }

    /** GET /api/groups/:id: members (with employee and department name) and nesting in both directions. */
    @Transactional(readOnly = true)
    public Map<String, Object> get(String id) {
        SecurityGroup g = group(id, false);
        ObjectNode n = json.row(g);
        var members = json.arrayNode();
        for (Object[] r : em.createQuery("""
                select m, e, d from GroupMembership m
                join Employee e on e.environmentId = m.environmentId and e.id = m.employeeId
                left join Department d on d.environmentId = e.environmentId and d.id = e.departmentId
                where m.environmentId = :env and m.groupId = :id order by m.id""", Object[].class)
                .setParameter("env", env()).setParameter("id", id).getResultList()) {
            ObjectNode m = json.row(r[0]);
            ObjectNode e = json.pick(r[1], "id", "displayName", "jobTitle");
            e.set("department", r[2] == null ? json.mapper().nullNode() : json.pick((Department) r[2], "name"));
            m.set("employee", e);
            members.add(m);
        }
        n.set("members", members);
        n.set("parentOfNested", nested(id, true));
        n.set("childOfNested", nested(id, false));
        return Map.of("group", n);
    }

    /** parentOfNested: links where this group is the parent (with childGroup); childOfNested: where it's the child (with parentGroup). */
    private tools.jackson.databind.node.ArrayNode nested(String id, boolean asParent) {
        var out = json.arrayNode();
        String jpql = asParent
                ? "select l, g from NestedGroupMembership l join SecurityGroup g on g.environmentId = l.environmentId and g.id = l.childGroupId where l.environmentId = :env and l.parentGroupId = :id order by l.id"
                : "select l, g from NestedGroupMembership l join SecurityGroup g on g.environmentId = l.environmentId and g.id = l.parentGroupId where l.environmentId = :env and l.childGroupId = :id order by l.id";
        for (Object[] r : em.createQuery(jpql, Object[].class).setParameter("env", env()).setParameter("id", id).getResultList()) {
            ObjectNode l = json.row(r[0]);
            l.set(asParent ? "childGroup" : "parentGroup", json.pick(r[1], "id", "name"));
            out.add(l);
        }
        return out;
    }

    public SecurityGroup create(String name, String type, String description, SimActor actor) {
        if (groups.findByEnvironmentId(env()).stream().anyMatch(g -> g.getName().equals(name))) {
            throw ApiException.badRequest("duplicate", "A group named " + name + " already exists.");
        }
        SecurityGroup g = new SecurityGroup(env(), Ids.newId()).setName(name).setType(type).setDescription(description).setCreatedAt(Instant.now());
        groups.save(g);
        audit.log(actor, "CREATE_GROUP", "SecurityGroup", g.getId(), g.getName());
        return g;
    }

    public GroupMembership addMember(String groupId, String employeeId, SimActor actor) {
        SecurityGroup group = group(groupId, true);
        Employee employee = employee(employeeId);
        boolean exists = !em.createQuery("select m.id from GroupMembership m where m.environmentId = :env and m.groupId = :g and m.employeeId = :e", String.class)
                .setParameter("env", env()).setParameter("g", groupId).setParameter("e", employeeId).getResultList().isEmpty();
        if (exists) {
            throw ApiException.badRequest("duplicate", employee.getDisplayName() + " is already a member of " + group.getName() + ".");
        }
        GroupMembership m = new GroupMembership(env(), Ids.newId()).setEmployeeId(employeeId).setGroupId(groupId);
        em.persist(m);
        audit.log(actor, "ADD_GROUP_MEMBER", "SecurityGroup", groupId, "Added " + employee.getDisplayName() + " to " + group.getName(), true, employeeId);
        return m;
    }

    public void removeMember(String groupId, String employeeId, SimActor actor) {
        SecurityGroup group = group(groupId, true);
        Employee employee = employee(employeeId);
        int n = em.createQuery("delete from GroupMembership m where m.environmentId = :env and m.groupId = :g and m.employeeId = :e")
                .setParameter("env", env()).setParameter("g", groupId).setParameter("e", employeeId).executeUpdate();
        if (n == 0) {
            throw ApiException.badRequest("not_member", employee.getDisplayName() + " isn't a member of " + group.getName() + ".");
        }
        audit.log(actor, "REMOVE_GROUP_MEMBER", "SecurityGroup", groupId, "Removed " + employee.getDisplayName() + " from " + group.getName(), true, employeeId);
    }

    public void delete(String groupId, SimActor actor) {
        SecurityGroup g = group(groupId, false);
        groups.delete(g);
        em.flush();
        audit.log(actor, "DELETE_GROUP", "SecurityGroup", groupId, g.getName());
    }

    /** AGDLP nesting: child becomes a member of parent. Refuses self, distribution groups, duplicates and loops. */
    public void addNested(String parentGroupId, String childGroupId, SimActor actor) {
        if (parentGroupId.equals(childGroupId)) {
            throw ApiException.badRequest("nesting", "A group can't be a member of itself.");
        }
        SecurityGroup parent = group(parentGroupId, true);
        SecurityGroup child = group(childGroupId, true);
        if (!"SECURITY".equals(parent.getType()) || !"SECURITY".equals(child.getType())) {
            throw ApiException.badRequest("nesting", "Only security groups can be nested for permissions.");
        }
        if (link(parentGroupId, childGroupId) != null) {
            throw ApiException.badRequest("nesting", child.getName() + " is already a member of " + parent.getName() + ".");
        }
        // parent's ancestors must not include child.
        Set<String> seen = new HashSet<>();
        Deque<String> stack = new ArrayDeque<>(List.of(parentGroupId));
        while (!stack.isEmpty()) {
            String id = stack.pop();
            if (id.equals(childGroupId)) {
                throw ApiException.badRequest("nesting", parent.getName() + " is already (indirectly) a member of " + child.getName()
                        + "; nesting it back would create a loop.");
            }
            if (!seen.add(id)) {
                continue;
            }
            em.createQuery("select l.parentGroupId from NestedGroupMembership l where l.environmentId = :env and l.childGroupId = :id", String.class)
                    .setParameter("env", env()).setParameter("id", id).getResultList().forEach(stack::push);
        }
        em.persist(new NestedGroupMembership(env(), Ids.newId()).setParentGroupId(parentGroupId).setChildGroupId(childGroupId));
        audit.log(actor, "ADD_NESTED_GROUP", "SecurityGroup", parentGroupId, "Added group " + child.getName() + " to " + parent.getName(), true, childGroupId);
    }

    public void removeNested(String parentGroupId, String childGroupId, SimActor actor) {
        NestedGroupMembership l = link(parentGroupId, childGroupId);
        if (l == null) {
            throw ApiException.badRequest("nesting", "That group isn't a member.");
        }
        SecurityGroup parent = group(parentGroupId, true);
        SecurityGroup child = group(childGroupId, true);
        em.remove(l);
        audit.log(actor, "REMOVE_NESTED_GROUP", "SecurityGroup", parentGroupId, "Removed group " + child.getName() + " from " + parent.getName(), true, childGroupId);
    }

    private NestedGroupMembership link(String parentGroupId, String childGroupId) {
        return em.createQuery("select l from NestedGroupMembership l where l.environmentId = :env and l.parentGroupId = :p and l.childGroupId = :c",
                NestedGroupMembership.class).setParameter("env", env()).setParameter("p", parentGroupId).setParameter("c", childGroupId)
                .getResultList().stream().findFirst().orElse(null);
    }
}
