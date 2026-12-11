package io.mrta.simulator.sessions;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DriveMapping;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.NestedGroupMembership;
import io.mrta.simulator.domain.model.NtfsPermission;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.SharePermission;
import io.mrta.simulator.domain.model.ShareItem;
import io.mrta.simulator.onboarding.OnboardingStatusService;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.shares.DriveMapService;
import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of shareRepairService.ts: on session restart, puts a shared-drive fault with no org-wide baseline back to the
 * standard configuration for a ticket leaving play. Never grants anyone extra access.
 */
@Service
public class ShareRepairService {

    private final Db db;
    private final Catalogs catalogs;
    private final OrganizationService organizations;
    private final DriveMapService drives;
    private final DeviceOps ops;
    private final ObjectMapper mapper;

    public ShareRepairService(Db db, Catalogs catalogs, OrganizationService organizations, DriveMapService drives, DeviceOps ops, ObjectMapper mapper) {
        this.db = db;
        this.catalogs = catalogs;
        this.organizations = organizations;
        this.drives = drives;
        this.ops = ops;
        this.mapper = mapper;
    }

    private JsonNode def(FileShare share) {
        if (share == null) return null;
        String name = share.getKey() != null ? share.getKey() : share.getName();
        for (JsonNode d : catalogs.current().path("reference").path("fileShares")) if (d.path("name").asString().equals(name)) return d;
        return null;
    }

    private SecurityGroup group(String name) {
        return db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n", SecurityGroup.class, "n", name).orElse(null);
    }

    private void ensureMember(String employeeId, String groupId) {
        if (db.count("select count(m) from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", "e", employeeId, "g", groupId) == 0) {
            db.persist(new GroupMembership(Db.env(), Ids.newId()).setEmployeeId(employeeId).setGroupId(groupId));
        }
    }

    /** True when the kind is a share condition (repaired or covered by the baseline). */
    public boolean repairShareCondition(String kind, List<String> args) {
        switch (kind) {
            case "share_access" -> {
                String employeeId = args.get(0);
                String shareId = args.size() > 1 ? args.get(1) : null;
                restoreShareAcl(shareId);
                FileShare share = shareId == null ? null : db.find(FileShare.class, shareId);
                JsonNode def = def(share);
                Employee e = db.find(Employee.class, employeeId);
                Department dept = e == null || e.getDepartmentId() == null ? null : db.find(Department.class, e.getDepartmentId());
                if (def != null && def.hasNonNull("department") && dept != null
                        && OnboardingStatusService.departmentGroupName(dept.getName()).equals(def.path("department").asString())) {
                    SecurityGroup g = group(def.path("department").asString());
                    if (g != null) ensureMember(employeeId, g.getId());
                }
                return true;
            }
            case "drive_mapped" -> {
                String employeeId = args.get(0);
                String letter = args.size() > 1 ? args.get(1) : "";
                String shareId = args.size() > 2 ? args.get(2) : null;
                restoreShareName(shareId);
                restoreDriveGpo();
                db.list("from DriveMapping m where m.environmentId = :env and m.employeeId = :e and m.letter = :l", DriveMapping.class, "e", employeeId, "l", letter + ":")
                        .forEach(db::remove);
                db.flush();
                if (db.find(Employee.class, employeeId) != null) drives.applyUserPolicy(employeeId, Instant.now());
                return true;
            }
            case "share_reachable" -> {
                Device d = db.find(Device.class, args.get(0));
                if (d != null) {
                    d.setEthernetEnabled(true).setWifiEnabled(true).setUpdatedAt(Instant.now());
                    db.flush();
                    ops.refreshConnectivity(d.getId());
                }
                return true;
            }
            case "folder_access" -> {
                if (args.size() > 1) {
                    ShareItem item = db.find(ShareItem.class, args.get(1));
                    if (item != null) item.setInheritPermissions(true);
                }
                return true;
            }
            case "share_writable", "dns_record_correct", "network_resource_online" -> {
                return true; // resetInfrastructure (the org-wide baseline) covers these.
            }
            default -> {
                return false;
            }
        }
    }

    /** The standard ACL for one of the reference shares: Read/Modify groups and nesting. */
    private void restoreShareAcl(String shareId) {
        FileShare share = shareId == null ? null : db.find(FileShare.class, shareId);
        JsonNode def = def(share);
        if (share == null || def == null) return;
        String name = def.path("name").asString();
        SecurityGroup read = group("FS-" + name + "-Read");
        SecurityGroup modify = group("FS-" + name + "-Modify");
        if (read == null || modify == null) return;
        Object[][] acl = {{read, "READ", "READ"}, {modify, "CHANGE", "MODIFY"}};
        for (Object[] a : acl) {
            SecurityGroup g = (SecurityGroup) a[0];
            SharePermission sp = db.first("from SharePermission p where p.environmentId = :env and p.shareId = :s and p.groupId = :g", SharePermission.class, "s", shareId,
                    "g", g.getId()).orElse(null);
            if (sp != null) sp.setAccess((String) a[1]);
            else db.persist(new SharePermission(Db.env(), Ids.newId()).setShareId(shareId).setGroupId(g.getId()).setAccess((String) a[1]));
            NtfsPermission np = db.first("from NtfsPermission p where p.environmentId = :env and p.shareId = :s and p.groupId = :g and p.type = 'ALLOW'", NtfsPermission.class,
                    "s", shareId, "g", g.getId()).orElse(null);
            if (np != null) np.setAccess((String) a[2]);
            else db.persist(new NtfsPermission(Db.env(), Ids.newId()).setShareId(shareId).setGroupId(g.getId()).setAccess((String) a[2]).setType("ALLOW"));
        }
        if (def.hasNonNull("department")) {
            String deptName = def.path("department").asString();
            SecurityGroup dept = group(deptName);
            if (dept != null) {
                if (db.count("select count(n) from NestedGroupMembership n where n.environmentId = :env and n.parentGroupId = :p and n.childGroupId = :c", "p", modify.getId(),
                        "c", dept.getId()) == 0) {
                    db.persist(new NestedGroupMembership(Db.env(), Ids.newId()).setParentGroupId(modify.getId()).setChildGroupId(dept.getId()));
                }
                boolean readNested = def.path("readNested").valueStream().anyMatch(x -> x.asString().equals(deptName));
                if (!readNested) {
                    db.list("from NestedGroupMembership n where n.environmentId = :env and n.parentGroupId = :p and n.childGroupId = :c", NestedGroupMembership.class, "p",
                            read.getId(), "c", dept.getId()).forEach(db::remove);
                }
            }
        }
    }

    /**
     * After the session reset's repairs: Group Policy drive maps are stored as last applied (Employee.gpoDrivesJson), and
     * a repair (a GPO link, a drive item, a group membership) changes policy for people beyond a ticket's own requester.
     * Anyone whose stored snapshot no longer matches current policy gets it re-applied, so a fault that was reset doesn't
     * live on in a snapshot taken while it was in place. Matching snapshots are untouched. Returns how many changed.
     */
    public int refreshGpoDriveSnapshots(Instant now) {
        db.flush();
        List<String> people = db.list("select e.id from Employee e where e.environmentId = :env and e.gpoDrivesJson is not null and e.deletedAt is null order by e.id",
                String.class);
        int changed = 0;
        for (String id : people) if (drives.refreshIfStale(id, now)) changed++;
        db.flush();
        return changed;
    }

    /** Undo the scenario rename (Name-Dept); a deliberate admin rename is left alone. */
    private void restoreShareName(String shareId) {
        FileShare share = shareId == null ? null : db.find(FileShare.class, shareId);
        if (share == null || share.getKey() == null || !share.getName().equals(share.getKey() + "-Dept")) return;
        if (db.count("select count(f) from FileShare f where f.environmentId = :env and f.server = :s and f.name = :n and f.id <> :id", "s", share.getServer(), "n",
                share.getKey(), "id", share.getId()) > 0) return;
        share.setName(share.getKey()).setUncPath("\\\\" + share.getServer() + "\\" + share.getKey());
    }

    /** The department drive-map GPO's items back to their standard letters and targets. */
    private void restoreDriveGpo() {
        JsonNode reference = catalogs.current().path("reference");
        GroupPolicyObject gpo = db.first("from GroupPolicyObject g where g.environmentId = :env and g.name = :n", GroupPolicyObject.class, "n",
                reference.path("departmentDrivesGpo").asString()).orElse(null);
        if (gpo == null) return;
        String json = gpo.getSettingsJson() == null || gpo.getSettingsJson().isEmpty() ? "{}" : gpo.getSettingsJson();
        ObjectNode settings = (ObjectNode) mapper.readTree(json);
        String server = new Org(organizations.load()).srv("FS01");
        boolean changed = false;
        for (JsonNode def : reference.path("fileShares")) {
            if (!def.hasNonNull("letter")) continue;
            String name = def.path("name").asString();
            String path = "\\\\" + server + "\\" + name;
            ObjectNode item = null;
            for (JsonNode d : settings.path("drives")) {
                if (d.path("path").asString().toLowerCase(Locale.ROOT).equals(path.toLowerCase(Locale.ROOT))) {
                    item = (ObjectNode) d;
                    break;
                }
            }
            String group = name.equals("Public") ? null : "FS-" + name + "-Modify";
            String itemGroup = item == null || item.path("group").isNull() || item.path("group").isMissingNode() ? null : item.path("group").asString();
            if (item != null && (!item.path("letter").asString().equals(def.path("letter").asString()) || !Objects.equals(itemGroup, group))) {
                item.put("letter", def.path("letter").asString());
                if (group == null) item.putNull("group");
                else item.put("group", group);
                changed = true;
            }
        }
        if (changed) gpo.setSettingsJson(mapper.writeValueAsString(settings));
    }
}
