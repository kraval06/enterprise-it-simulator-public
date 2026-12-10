package io.mrta.simulator.scenarios;

import static io.mrta.simulator.scenarios.FactoryScenarios.FaultResult.of;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DriveMapping;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.FolderPermission;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.InfraEvent;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.NestedGroupMembership;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.NtfsPermission;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.ShareItem;
import io.mrta.simulator.domain.model.SharePermission;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.infra.Topology;
import io.mrta.simulator.scenarios.FactoryScenarios.Fault;
import io.mrta.simulator.scenarios.FactoryScenarios.FaultResult;
import io.mrta.simulator.scenarios.FactoryScenarios.Picked;
import io.mrta.simulator.scenarios.FactoryScenarios.Picker;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.FileServerService;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.simaudit.AuditEvent;
import io.mrta.simulator.tickets.ResolutionValidator;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of scenarios/shares.ts: shared-drive troubleshooting. The picker only chooses someone whose drive works right now,
 * from a computer that reaches the server, so the injected fault is the only thing wrong.
 */
@Component
class ShareScenarios implements FactoryScenarios.Faults {

    /** Drive letter without the colon (the check DSL uses ':' as its separator). */
    record ShareTarget(Employee employee, Device device, FileShare share, String letter, String gpo, SecurityGroup modify, SecurityGroup read, SecurityGroup dept,
            NetworkResource server) {
    }

    private record Other(FileShare share, SecurityGroup read, SecurityGroup modify) {
    }

    private static final List<String> FREE_LETTERS = List.of("K", "M", "N", "W", "X", "Y", "Z");

    private final ScenarioSupport s;
    private final Db db;
    private final ShareAccessService access;
    private final DriveMapService drives;
    private final FileServerService files;
    private final DeviceOps ops;
    private final ResolutionValidator validator;
    private final ObjectMapper mapper;

    ShareScenarios(ScenarioSupport s, @Lazy ShareAccessService access, @Lazy DriveMapService drives, @Lazy FileServerService files, @Lazy DeviceOps ops,
            @Lazy ResolutionValidator validator, ObjectMapper mapper) {
        this.s = s;
        this.db = s.db();
        this.access = access;
        this.drives = drives;
        this.files = files;
        this.ops = ops;
        this.validator = validator;
        this.mapper = mapper;
    }

    private static final List<String> GPO_ONLY = List.of("fs_gpo_targeting_wrong", "fs_share_renamed", "fs_wrong_drive_letter");
    /** Retargets the drive to the Read group: someone already in it (even through nesting) would keep the drive. */
    private static final List<String> NOT_IN_READ_GROUP = List.of("fs_gpo_targeting_wrong");

    @Override
    public Map<String, Picker> pickers() {
        Map<String, Picker> p = new LinkedHashMap<>();
        for (String id : faults().keySet()) {
            boolean gpoOnly = GPO_ONLY.contains(id);
            boolean notInRead = NOT_IN_READ_GROUP.contains(id);
            p.put(id, ctx -> {
                ShareTarget t = pickShareUser(ctx, gpoOnly, notInRead);
                return t == null ? null : new Picked(t.employee(), t.device(), t);
            });
        }
        return p;
    }

    // ── helpers ──────────────────────────────────────────────────────────────────

    private List<JsonNode> fileShares() {
        return s.cat().path("reference").path("fileShares").valueStream().toList();
    }

    /** A shared resource is off-limits only while a ticket that involves it is still failing. */
    private boolean blocked(ScenarioContext ctx, String id, boolean checkOnly) {
        if (!ctx.busy().contains(id)) return false;
        String like = "%" + id + "%";
        List<Ticket> tickets = db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED' and (t.resolutionCheck like :q"
                + (checkOnly ? "" : " or t.scenarioDataJson like :q") + ") order by t.id", Ticket.class, "q", like);
        for (Ticket t : tickets) if (t.getResolutionCheck() != null && !validator.validateResolution(t.getResolutionCheck()).ok()) return true;
        return false;
    }

    private boolean blocked(ScenarioContext ctx, String id) {
        return blocked(ctx, id, false);
    }

    private SecurityGroup group(String name) {
        return db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n", SecurityGroup.class, "n", name).orElse(null);
    }

    private FileShare shareByDef(String name, String server) {
        return db.first("from FileShare f where f.environmentId = :env and (f.key = :n or f.name = :n) and f.enabled = true" + (server != null ? " and f.server = :srv" : "")
                + " order by f.id", FileShare.class, server != null ? new Object[] {"n", name, "srv", server} : new Object[] {"n", name}).orElse(null);
    }

    private InfraService infra(String resourceId, String name) {
        return db.first("from InfraService v where v.environmentId = :env and v.resourceId = :r and v.name = :n order by v.id", InfraService.class, "r", resourceId, "n", name)
                .orElse(null);
    }

    /** The share's server, if it's working. */
    private NetworkResource healthyServer(ScenarioContext ctx, FileShare share) {
        NetworkResource server = db.first("from NetworkResource r where r.environmentId = :env and r.name = :n", NetworkResource.class, "n", share.getServer()).orElse(null);
        if (server == null || blocked(ctx, server.getId(), true) || !"Online".equals(server.getStatus())
                || (server.getDnsRecordIp() != null && !server.getDnsRecordIp().isEmpty() && !server.getDnsRecordIp().equals(server.getIpAddress()))) return null;
        InfraService smb = infra(server.getId(), "LanmanServer");
        if (smb == null || !"Running".equals(smb.getStatus()) || (smb.getBlocker() != null && !smb.getBlocker().isEmpty())) return null;
        var vol = files.volumeUsage(server.getName());
        if (vol.freeGB() != null && vol.freeGB() < 5) return null;
        return server;
    }

    /** A department member with exactly Modify on their department share and a working GPO drive for it, on their own online computer. */
    ShareTarget pickShareUser(ScenarioContext ctx, boolean departmentGpoOnly, boolean notInReadGroup) {
        String denyGroup = s.denyGroupName();
        List<String> exclude = db.list("select g.id from SecurityGroup g where g.environmentId = :env and g.name in :n", String.class, "n", List.of("IT-SystemAdmins", denyGroup));
        String departmentGpo = s.cat().path("reference").path("departmentDrivesGpo").asString();
        List<JsonNode> deptShares = fileShares().stream().filter(d -> d.hasNonNull("department")).toList();
        for (JsonNode def : ctx.rng().shuffle(deptShares)) {
            String name = def.path("name").asString();
            FileShare share = shareByDef(name, null);
            if (share == null || blocked(ctx, share.getId())) continue;
            NetworkResource server = healthyServer(ctx, share);
            if (server == null) continue;
            SecurityGroup dept = group(def.path("department").asString());
            SecurityGroup modify = group("FS-" + name + "-Modify");
            SecurityGroup read = group("FS-" + name + "-Read");
            if (dept == null || modify == null || read == null || blocked(ctx, dept.getId()) || blocked(ctx, modify.getId()) || blocked(ctx, read.getId())) continue;
            List<Employee> members = db.list("from Employee e where e.environmentId = :env and e.employmentStatus = 'ACTIVE' and e.adEnabled = true and e.deletedAt is null"
                    + " and exists (select 1 from GroupMembership m where m.environmentId = e.environmentId and m.employeeId = e.id and m.groupId = :dept)"
                    + (exclude.isEmpty() ? "" : " and not exists (select 1 from GroupMembership x where x.environmentId = e.environmentId and x.employeeId = e.id and x.groupId in :ex)")
                    + " and exists (select 1 from Device d where d.environmentId = e.environmentId and d.assignedEmployeeId = e.id and d.retired = false and d.onlineStatus = 'ONLINE'"
                    + " and d.deviceType in ('WINDOWS_LAPTOP', 'WINDOWS_DESKTOP')) order by e.id", Employee.class,
                    exclude.isEmpty() ? new Object[] {"dept", dept.getId()} : new Object[] {"dept", dept.getId(), "ex", exclude});
            List<Employee> free = members.stream().filter(m -> !ctx.busy().contains(m.getId()))
                    .filter(m -> !notInReadGroup || !access.effectiveGroupIds(m.getId()).contains(read.getId())).toList();
            for (Employee employee : ctx.rng().shuffle(free).stream().limit(6).toList()) {
                Device device = drives.primaryDeviceFor(employee.getId());
                if (device == null || !"ONLINE".equals(device.getOnlineStatus()) || ctx.busy().contains(device.getId())) continue;
                if (!"MODIFY".equals(access.effectiveShareAccess(employee.getId(), share.getId()).level())) continue;
                drives.applyUserPolicy(employee.getId(), ctx.now());
                var drive = drives.drivesFor(employee.getId(), device.getId(), false).stream()
                        .filter(d -> "GPO".equals(d.source()) && share.getId().equals(d.shareId()) && "OK".equals(d.status())).findFirst().orElse(null);
                if (drive == null || (departmentGpoOnly && !departmentGpo.equals(drive.gpo()))) continue;
                return new ShareTarget(employee, device, share, drive.letter().replace(":", ""), drive.gpo(), modify, read, dept, server);
            }
        }
        return null;
    }

    /** A share on the same server the employee has no access to and could be granted. */
    private Other otherShare(ScenarioContext ctx, ShareTarget t) {
        List<JsonNode> defs = fileShares().stream().filter(d -> !d.path("deny").asBoolean() && !"Public".equals(d.path("name").asString())).toList();
        for (JsonNode def : ctx.rng().shuffle(defs)) {
            String name = def.path("name").asString();
            FileShare sh = shareByDef(name, t.share().getServer());
            if (sh == null || sh.getId().equals(t.share().getId()) || blocked(ctx, sh.getId())) continue;
            if (!"NONE".equals(access.effectiveShareAccess(t.employee().getId(), sh.getId()).level())) continue;
            SecurityGroup read = group("FS-" + name + "-Read");
            SecurityGroup modify = group("FS-" + name + "-Modify");
            if (read == null || modify == null) continue;
            return new Other(sh, read, modify);
        }
        return null;
    }

    private String freeLetter(ShareTarget t) {
        Set<String> used = new HashSet<>();
        drives.drivesFor(t.employee().getId(), t.device().getId(), false).forEach(d -> used.add(d.letter().replace(":", "")));
        db.list("select m.letter from DriveMapping m where m.environmentId = :env and m.employeeId = :e", String.class, "e", t.employee().getId())
                .forEach(l -> used.add(l.replace(":", "")));
        return FREE_LETTERS.stream().filter(l -> !used.contains(l)).findFirst().orElse(null);
    }

    private static LinkedHashMap<String, String> data(ShareTarget t, String... extra) {
        LinkedHashMap<String, String> m = BuiltScenario.data("shareId", t.share().getId(), "share", t.share().getName(), "unc", t.share().getUncPath(), "letter", t.letter(),
                "serverId", t.server().getId(), "server", t.server().getName(), "deptGroup", t.dept().getName(), "modifyGroup", t.modify().getName(), "readGroup",
                t.read().getName());
        for (int i = 0; i < extra.length; i += 2) m.put(extra[i], extra[i + 1]);
        return m;
    }

    private static FaultResult result(String check, LinkedHashMap<String, String> data) {
        return new FaultResult(check, data, null);
    }

    private GroupPolicyObject departmentDrivesGpo() {
        return db.first("from GroupPolicyObject g where g.environmentId = :env and g.name = :n", GroupPolicyObject.class, "n",
                s.cat().path("reference").path("departmentDrivesGpo").asString()).orElse(null);
    }

    /** Edits one drive item of the department drive-map GPO (by its path). */
    private GroupPolicyObject editGpoItem(ScenarioContext ctx, ShareTarget t, Consumer<ObjectNode> change) {
        GroupPolicyObject gpo = departmentDrivesGpo();
        if (gpo == null || blocked(ctx, gpo.getId())) return null;
        String json = gpo.getSettingsJson() == null || gpo.getSettingsJson().isEmpty() ? "{}" : gpo.getSettingsJson();
        ObjectNode settings = (ObjectNode) mapper.readTree(json);
        ObjectNode item = null;
        for (JsonNode d : settings.path("drives")) {
            if (d.path("path").asString().toLowerCase(Locale.ROOT).equals(t.share().getUncPath().toLowerCase(Locale.ROOT))) {
                item = (ObjectNode) d;
                break;
            }
        }
        if (item == null) return null;
        change.accept(item);
        gpo.setSettingsJson(mapper.writeValueAsString(settings));
        return gpo;
    }

    private String uid(Picked p) {
        return p.employee().getId();
    }

    private boolean effective(ShareTarget t, String shareId, String level) {
        db.flush();
        return level.equals(access.effectiveShareAccess(t.employee().getId(), shareId).level());
    }

    private void systemAudit(ScenarioContext ctx, String targetType, String targetId, String details) {
        s.audit(ctx, "SIMULATED_FAULT", targetType, targetId, details);
    }

    // ── faults ───────────────────────────────────────────────────────────────────

    @Override
    public Map<String, Fault> faults() {
        Map<String, Fault> f = new LinkedHashMap<>();
        f.put("fs_missing_group", (ctx, p) -> {
            ShareTarget t = p.share();
            db.list("from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", GroupMembership.class, "e", uid(p), "g", t.dept().getId())
                    .forEach(db::remove);
            if (!effective(t, t.share().getId(), "NONE")) return null;
            return result("share_access:" + uid(p) + ":" + t.share().getId() + ":MODIFY", data(t));
        });
        f.put("fs_ntfs_wrong", (ctx, p) -> {
            ShareTarget t = p.share();
            NtfsPermission ace = db.first("from NtfsPermission n where n.environmentId = :env and n.shareId = :s and n.groupId = :g and n.type = 'ALLOW'", NtfsPermission.class,
                    "s", t.share().getId(), "g", t.modify().getId()).orElse(null);
            if (ace == null || !"MODIFY".equals(ace.getAccess())) return null;
            ace.setAccess("READ");
            if (!effective(t, t.share().getId(), "READ")) return null;
            systemAudit(ctx, "FileShare", t.share().getId(), t.share().getUncPath() + ": NTFS " + t.modify().getName() + " Modify → Read");
            return result("share_access:" + uid(p) + ":" + t.share().getId() + ":MODIFY", data(t, "modifyGroupId", t.modify().getId()));
        });
        f.put("fs_share_perm_wrong", (ctx, p) -> {
            ShareTarget t = p.share();
            SharePermission perm = db.first("from SharePermission n where n.environmentId = :env and n.shareId = :s and n.groupId = :g", SharePermission.class, "s",
                    t.share().getId(), "g", t.modify().getId()).orElse(null);
            if (perm == null || !"CHANGE".equals(perm.getAccess())) return null;
            perm.setAccess("READ");
            if (!effective(t, t.share().getId(), "READ")) return null;
            systemAudit(ctx, "FileShare", t.share().getId(), t.share().getUncPath() + ": share permission " + t.modify().getName() + " Change → Read");
            return result("share_access:" + uid(p) + ":" + t.share().getId() + ":MODIFY", data(t, "modifyGroupId", t.modify().getId()));
        });
        f.put("fs_drive_not_persistent", (ctx, p) -> {
            ShareTarget t = p.share();
            Other other = otherShare(ctx, t);
            String letter = freeLetter(t);
            if (other == null || letter == null) return null;
            db.persist(new GroupMembership(Db.env(), Ids.newId()).setEmployeeId(uid(p)).setGroupId(other.read().getId()));
            db.list("from DriveMapping m where m.environmentId = :env and m.employeeId = :e and m.letter = :l", DriveMapping.class, "e", uid(p), "l", letter + ":")
                    .forEach(db::remove);
            if (!effective(t, other.share().getId(), "READ")) return null;
            return result("drive_mapped:" + uid(p) + ":" + letter + ":" + other.share().getId() + ":PERSISTENT", data(t, "extra", letter, "extraShare",
                    other.share().getName(), "extraShareId", other.share().getId(), "extraUnc", other.share().getUncPath()));
        });
        f.put("fs_gpo_targeting_wrong", (ctx, p) -> {
            ShareTarget t = p.share();
            GroupPolicyObject gpo = editGpoItem(ctx, t, item -> item.put("group", t.read().getName()));
            if (gpo == null) return null;
            db.flush();
            drives.applyUserPolicy(uid(p), ctx.now());
            return result("drive_mapped:" + uid(p) + ":" + t.letter() + ":" + t.share().getId(), data(t, "gpo", gpo.getName(), "gpoId", gpo.getId()));
        });
        f.put("fs_server_offline", (ctx, p) -> {
            ShareTarget t = p.share();
            t.server().setStatus("Offline");
            systemAudit(ctx, "NetworkResource", t.server().getId(), t.server().getName() + " powered off");
            return result("network_resource_online:" + t.server().getId(), data(t));
        });
        f.put("fs_smb_stopped", (ctx, p) -> {
            ShareTarget t = p.share();
            InfraService svc = infra(t.server().getId(), "LanmanServer");
            if (svc == null) return null;
            svc.setStatus("Stopped");
            t.server().setStatus("Degraded");
            systemAudit(ctx, "NetworkResource", t.server().getId(), t.server().getName() + ": LanmanServer stopped");
            return result("infra_service_running:" + t.server().getId() + ":LanmanServer", data(t));
        });
        f.put("fs_dns_record_stale", (ctx, p) -> {
            ShareTarget t = p.share();
            String ip = t.server().getIpAddress();
            String badIp = ip.replaceFirst("\\.\\d+$", ".199");
            if (badIp.equals(ip)) return null;
            t.server().setDnsRecordIp(badIp);
            systemAudit(ctx, "NetworkResource", t.server().getId(), t.server().getName() + " A record → " + badIp);
            return result("dns_record_correct:" + t.server().getId(), data(t, "badIp", badIp, "serverIp", ip));
        });
        f.put("fs_adapter_disconnected", (ctx, p) -> {
            ShareTarget t = p.share();
            t.device().setEthernetEnabled(false).setWifiEnabled(false);
            db.flush();
            ops.refreshConnectivity(t.device().getId());
            return result("share_reachable:" + t.device().getId() + ":" + t.share().getId(), data(t));
        });
        f.put("fs_share_renamed", (ctx, p) -> {
            ShareTarget t = p.share();
            String newName = t.share().getName() + "-Dept";
            if (db.count("select count(f) from FileShare f where f.environmentId = :env and f.server = :s and f.name = :n", "s", t.share().getServer(), "n", newName) > 0) return null;
            GroupPolicyObject gpo = departmentDrivesGpo();
            if (gpo == null || blocked(ctx, gpo.getId())) return null;
            String oldUnc = t.share().getUncPath();
            var data = data(t, "newName", newName, "gpo", t.gpo(), "gpoId", gpo.getId()); // the share as the employee knew it
            t.share().setName(newName).setUncPath("\\\\" + t.share().getServer() + "\\" + newName);
            systemAudit(ctx, "FileShare", t.share().getId(), oldUnc + " renamed to " + newName);
            return result("drive_mapped:" + uid(p) + ":" + t.letter() + ":" + t.share().getId(), data);
        });
        f.put("fs_stale_server_path", (ctx, p) -> {
            ShareTarget t = p.share();
            String letter = freeLetter(t);
            NetworkResource old = db.first("from NetworkResource r where r.environmentId = :env and r.type = 'FILE_SERVER' and r.name <> :n order by r.id", NetworkResource.class,
                    "n", t.server().getName()).orElse(null);
            if (letter == null) return null;
            String staleServer = old != null ? old.getName() : s.org().srv("FS02");
            String stale = "\\\\" + staleServer + "\\" + t.share().getName();
            db.persist(new DriveMapping(Db.env(), Ids.newId()).setEmployeeId(uid(p)).setLetter(letter + ":").setUncPath(stale).setPersistent(true).setDisconnected(true));
            return result("drive_mapped:" + uid(p) + ":" + letter + ":" + t.share().getId(), data(t, "extra", letter, "stale", stale, "staleServer", staleServer));
        });
        f.put("fs_storage_full", (ctx, p) -> {
            ShareTarget t = p.share();
            var vol = files.volumeUsage(t.server().getName());
            if (vol.capacityGB() == null) return null;
            t.server().setDiskSystemUsedGB(Math.max(0, vol.capacityGB() - vol.sharesUsedGB() - 0.0004));
            systemAudit(ctx, "NetworkResource", t.server().getId(), t.server().getName() + ": D: filled by shadow copies");
            return result("share_writable:" + t.share().getId(), data(t));
        });
        f.put("fs_read_not_modify", (ctx, p) -> {
            ShareTarget t = p.share();
            Other o = otherShare(ctx, t);
            if (o == null) return null;
            db.persist(new GroupMembership(Db.env(), Ids.newId()).setEmployeeId(uid(p)).setGroupId(o.read().getId()));
            if (!effective(t, o.share().getId(), "READ")) return null;
            return result("share_access:" + uid(p) + ":" + o.share().getId() + ":MODIFY", data(t, "extraShare", o.share().getName(), "extraShareId", o.share().getId(),
                    "extraUnc", o.share().getUncPath(), "extraRead", o.read().getName(), "extraModify", o.modify().getName()));
        });
        f.put("fs_subfolder_denied", (ctx, p) -> {
            ShareTarget t = p.share();
            ShareItem folder = db.first("from ShareItem i where i.environmentId = :env and i.shareId = :s and i.parentId is null and i.isFolder = true and i.name = 'Reports'"
                    + " and i.inheritPermissions = true order by i.id", ShareItem.class, "s", t.share().getId()).orElse(null);
            SecurityGroup admins = group("IT-SystemAdmins");
            if (folder == null || admins == null) return null;
            db.list("from FolderPermission x where x.environmentId = :env and x.itemId = :i", FolderPermission.class, "i", folder.getId()).forEach(db::remove);
            db.persist(new FolderPermission(Db.env(), Ids.newId()).setItemId(folder.getId()).setGroupId(admins.getId()).setAccess("FULL_CONTROL").setType("ALLOW"));
            folder.setInheritPermissions(false);
            systemAudit(ctx, "FileShare", t.share().getId(), t.share().getUncPath() + "\\" + folder.getName() + ": inheritance disabled");
            return result("folder_access:" + uid(p) + ":" + folder.getId() + ":MODIFY", data(t, "folder", folder.getName(), "folderId", folder.getId()));
        });
        f.put("fs_nested_group_wrong", (ctx, p) -> {
            ShareTarget t = p.share();
            NestedGroupMembership link = db.first("from NestedGroupMembership n where n.environmentId = :env and n.parentGroupId = :pg and n.childGroupId = :cg",
                    NestedGroupMembership.class, "pg", t.modify().getId(), "cg", t.dept().getId()).orElse(null);
            if (link == null) return null;
            db.remove(link);
            if (db.count("select count(n) from NestedGroupMembership n where n.environmentId = :env and n.parentGroupId = :pg and n.childGroupId = :cg", "pg",
                    t.read().getId(), "cg", t.dept().getId()) == 0) {
                db.persist(new NestedGroupMembership(Db.env(), Ids.newId()).setParentGroupId(t.read().getId()).setChildGroupId(t.dept().getId()));
            }
            if (!effective(t, t.share().getId(), "READ")) return null;
            s.audit(ctx, "SIMULATED_FAULT", "SecurityGroup", t.modify().getId(), t.dept().getName() + " moved from " + t.modify().getName() + " to " + t.read().getName());
            return result("share_access:" + uid(p) + ":" + t.share().getId() + ":MODIFY", data(t, "deptGroupId", t.dept().getId(), "modifyGroupId", t.modify().getId(),
                    "readGroupId", t.read().getId()));
        });
        f.put("fs_temp_access_expired", (ctx, p) -> {
            ShareTarget t = p.share();
            Other o = otherShare(ctx, t);
            if (o == null) return null;
            db.persist(new AuditEvent(Db.env(), Ids.newId(), ctx.actor().id(), "System", "ACCESS_REQUEST_EXPIRED", "SecurityGroup", o.modify().getId(),
                    "Temporary MODIFY access to " + o.share().getUncPath() + " for " + t.employee().getUsername() + " expired; removed from " + o.modify().getName(), true, uid(p))
                    .withTimestamp(ctx.ago(20 * 3_600_000L)));
            return result("share_access:" + uid(p) + ":" + o.share().getId() + ":MODIFY", data(t, "extraShare", o.share().getName(), "extraShareId", o.share().getId(),
                    "extraUnc", o.share().getUncPath(), "extraModify", o.modify().getName()));
        });
        f.put("fs_switch_after_outage", (ctx, p) -> {
            ShareTarget t = p.share();
            NetworkResource sw = db.first("from NetworkResource r where r.environmentId = :env and r.name = :n", NetworkResource.class, "n",
                    Topology.siteSwitchFor(t.employee().getOfficeLocation())).orElse(null);
            InfraService uplink = sw == null ? null : infra(sw.getId(), "Uplink");
            if (sw == null || uplink == null || blocked(ctx, sw.getId()) || !"Running".equals(uplink.getStatus())
                    || (uplink.getBlocker() != null && !uplink.getBlocker().isEmpty())) return null;
            uplink.setStatus("Stopped").setBlocker("The uplink transceiver is reporting errors since the power outage.").setBlockerFix("replace-sfp");
            sw.setStatus("Degraded");
            db.persist(new InfraEvent(Db.env(), Ids.newId()).setResourceId(sw.getId()).setTimestamp(ctx.ago(3_600_000L)).setLevel("Error").setSource("Uplink").setEventId(4010)
                    .setMessage("Te1/0/48: transceiver errors after power restoration; link down."));
            systemAudit(ctx, "NetworkResource", sw.getId(), sw.getName() + ": uplink down after power outage");
            return result("infra_service_running:" + sw.getId() + ":Uplink&&share_reachable:" + t.device().getId() + ":" + t.share().getId(), data(t, "switch", sw.getName(),
                    "switchId", sw.getId()));
        });
        f.put("fs_saved_credentials", (ctx, p) -> {
            ShareTarget t = p.share();
            String letter = freeLetter(t);
            Employee cred = db.first("from Employee e where e.environmentId = :env and e.adEnabled = false and e.deletedAt is null and e.id <> :me order by e.username, e.id",
                    Employee.class, "me", uid(p)).orElse(null);
            if (letter == null) return null;
            String credId = cred != null ? cred.getId() : "removed-" + uid(p);
            String credUser = cred != null ? cred.getUsername() : "a former team lead's account (since removed from AD)";
            db.persist(new DriveMapping(Db.env(), Ids.newId()).setEmployeeId(uid(p)).setLetter(letter + ":").setUncPath(t.share().getUncPath()).setPersistent(true)
                    .setCredentialEmployeeId(credId));
            return result("drive_mapped:" + uid(p) + ":" + letter + ":" + t.share().getId(), data(t, "extra", letter, "credUser", credUser));
        });
        f.put("fs_wrong_drive_letter", (ctx, p) -> {
            ShareTarget t = p.share();
            String wrong = freeLetter(t);
            if (wrong == null) return null;
            GroupPolicyObject gpo = editGpoItem(ctx, t, item -> item.put("letter", wrong + ":"));
            if (gpo == null) return null;
            db.flush();
            drives.applyUserPolicy(uid(p), ctx.now());
            return result("drive_mapped:" + uid(p) + ":" + t.letter() + ":" + t.share().getId(), data(t, "wrongLetter", wrong, "gpo", gpo.getName(), "gpoId", gpo.getId()));
        });
        return f;
    }
}
