package io.mrta.simulator.shares;

import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.FolderPermission;
import io.mrta.simulator.domain.model.NtfsPermission;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.SharePermission;
import io.mrta.simulator.domain.model.ShareItem;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of fileShareService.ts: effective share access (AGDLP, nested groups, share ∧ NTFS, DENY wins). */
@Service
@Transactional
public class ShareAccessService {

    public static final Map<String, Integer> ACCESS_RANK = Map.of("NONE", 0, "READ", 1, "MODIFY", 2, "FULL_CONTROL", 3);
    public static final Map<String, String> ACCESS_LABEL = Map.of("NONE", "No access", "READ", "Read", "MODIFY", "Modify", "FULL_CONTROL", "Full Control");
    private static final Map<String, String> SHARE_TO_LEVEL = Map.of("READ", "READ", "CHANGE", "MODIFY", "FULL", "FULL_CONTROL");

    public record Denied(String group, String access) {
    }

    public record EffectiveAccess(String level, String shareLevel, String ntfsLevel, List<String> grantedVia, List<Denied> deniedBy) {
    }

    private record Ace(String groupId, String access, String type) {
    }

    private final Db db;
    private final ApiJson json;

    public ShareAccessService(Db db, ApiJson json) {
        this.db = db;
        this.json = json;
    }

    private static int rank(String level) {
        return ACCESS_RANK.getOrDefault(level, 0);
    }

    private static String maxLevel(List<String> levels) {
        String best = "NONE";
        for (String l : levels) if (rank(l) > rank(best)) best = l;
        return best;
    }

    /** Direct + transitively nested group ids for an employee. */
    public Set<String> effectiveGroupIds(String employeeId) {
        db.flush();
        List<String> direct = db.list("select m.groupId from GroupMembership m where m.environmentId = :env and m.employeeId = :e order by m.id", String.class, "e", employeeId);
        Map<String, List<String>> parentsOf = new HashMap<>();
        for (Object[] n : db.list("select n.childGroupId, n.parentGroupId from NestedGroupMembership n where n.environmentId = :env order by n.id", Object[].class)) {
            parentsOf.computeIfAbsent((String) n[0], k -> new ArrayList<>()).add((String) n[1]);
        }
        Set<String> result = new LinkedHashSet<>();
        Deque<String> queue = new ArrayDeque<>(direct);
        while (!queue.isEmpty()) {
            String g = queue.removeLast();
            if (!result.add(g)) continue;
            parentsOf.getOrDefault(g, List.of()).forEach(queue::addLast);
        }
        return result;
    }

    public EffectiveAccess effectiveShareAccess(String employeeId, String shareId) {
        return effectiveAccessAt(employeeId, shareId, List.of(), null);
    }

    /** Effective access at a folder inside a share; {@code folderIds} runs from the share root down. */
    public EffectiveAccess effectiveAccessAt(String employeeId, String shareId, List<String> folderIds, Set<String> groupIds) {
        Set<String> groups = groupIds != null ? groupIds : effectiveGroupIds(employeeId);
        if (db.find(FileShare.class, shareId) == null) {
            throw io.mrta.simulator.common.api.ApiException.notFound("File share");
        }
        List<Ace> acl = new ArrayList<>(db.list("select p from NtfsPermission p where p.environmentId = :env and p.shareId = :s order by p.groupId, p.type, p.id", NtfsPermission.class, "s", shareId)
                .stream().map(p -> new Ace(p.getGroupId(), p.getAccess(), p.getType())).toList());
        for (String id : folderIds) {
            ShareItem f = db.find(ShareItem.class, id);
            if (f == null) continue;
            List<Ace> own = db.list("select p from FolderPermission p where p.environmentId = :env and p.itemId = :i order by p.groupId, p.type, p.id", FolderPermission.class, "i", id)
                    .stream().map(p -> new Ace(p.getGroupId(), p.getAccess(), p.getType())).toList();
            if (f.isInheritPermissions()) acl.addAll(own);
            else acl = new ArrayList<>(own);
        }
        List<String> sharePerms = db.list("select p from SharePermission p where p.environmentId = :env and p.shareId = :s order by p.groupId, p.id", SharePermission.class, "s", shareId)
                .stream().filter(p -> groups.contains(p.getGroupId())).map(p -> SHARE_TO_LEVEL.getOrDefault(p.getAccess(), "NONE")).toList();
        List<Ace> allow = acl.stream().filter(p -> "ALLOW".equals(p.type()) && groups.contains(p.groupId())).toList();
        List<Ace> deny = acl.stream().filter(p -> "DENY".equals(p.type()) && groups.contains(p.groupId())).toList();
        String shareLevel = maxLevel(sharePerms);
        String ntfsLevel = maxLevel(allow.stream().map(Ace::access).toList());
        String level = rank(shareLevel) < rank(ntfsLevel) ? shareLevel : ntfsLevel;
        for (Ace d : deny) {
            if ("READ".equals(d.access()) || "FULL_CONTROL".equals(d.access())) level = "NONE";
            else if ("MODIFY".equals(d.access()) && rank(level) > rank("READ")) level = "READ";
        }
        Map<String, String> names = groupNames();
        final String lv = level;
        List<String> via = "NONE".equals(level) ? List.of()
                : new ArrayList<>(new LinkedHashSet<>(allow.stream().filter(p -> rank(p.access()) >= rank(lv)).map(p -> names.get(p.groupId())).toList()));
        return new EffectiveAccess(level, shareLevel, ntfsLevel, via, deny.stream().map(d -> new Denied(names.get(d.groupId()), d.access())).toList());
    }

    private Map<String, String> groupNames() {
        Map<String, String> m = new HashMap<>();
        for (Object[] r : db.list("select g.id, g.name from SecurityGroup g where g.environmentId = :env", Object[].class)) m.put((String) r[0], (String) r[1]);
        return m;
    }

    /** The FS-* ALLOW group granting exactly {@code level} on the share. */
    public SecurityGroup approvedGroupFor(String shareId, String level) {
        return db.first("""
                select g from NtfsPermission p join SecurityGroup g on g.environmentId = p.environmentId and g.id = p.groupId
                where p.environmentId = :env and p.shareId = :s and p.type = 'ALLOW' and p.access = :a and g.name like 'FS-%' order by p.id""",
                SecurityGroup.class, "s", shareId, "a", level).orElse(null);
    }

    public ArrayNode listFileShares() {
        Map<String, String> names = groupNames();
        ArrayNode out = json.arrayNode();
        for (FileShare s : db.list("select s from FileShare s where s.environmentId = :env order by s.name, s.id", FileShare.class)) {
            ObjectNode n = json.row(s);
            ArrayNode sp = n.putArray("sharePermissions");
            for (SharePermission p : db.list("select p from SharePermission p where p.environmentId = :env and p.shareId = :s order by p.groupId, p.id", SharePermission.class, "s", s.getId())) {
                ObjectNode x = json.row(p);
                x.putObject("group").put("id", p.getGroupId()).put("name", names.get(p.getGroupId()));
                sp.add(x);
            }
            ArrayNode np = n.putArray("ntfsPermissions");
            for (NtfsPermission p : db.list("select p from NtfsPermission p where p.environmentId = :env and p.shareId = :s order by p.groupId, p.type, p.id", NtfsPermission.class, "s", s.getId())) {
                ObjectNode x = json.row(p);
                x.putObject("group").put("id", p.getGroupId()).put("name", names.get(p.getGroupId()));
                np.add(x);
            }
            out.add(n);
        }
        return out;
    }

    public java.util.Map<String, Object> effectiveAccessView(String shareId, String employeeId) {
        FileShare share = db.find(FileShare.class, shareId);
        io.mrta.simulator.domain.model.Employee e = db.find(io.mrta.simulator.domain.model.Employee.class, employeeId);
        if (share == null || e == null) throw io.mrta.simulator.common.api.ApiException.notFound("Share or employee");
        return java.util.Map.of("share", share, "employee", json.pick(e, "id", "displayName", "username"), "access", effectiveShareAccess(employeeId, shareId));
    }
}
