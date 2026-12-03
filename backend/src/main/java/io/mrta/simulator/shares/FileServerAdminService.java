package io.mrta.simulator.shares;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.FolderPermission;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.NtfsPermission;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.ShareAccessLog;
import io.mrta.simulator.domain.model.ShareItem;
import io.mrta.simulator.domain.model.SharePermission;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.infra.Topology;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import static io.mrta.simulator.common.text.LegacyFormat.jsNumber;

/**
 * Port of fileServerAdminService.ts (File Server Manager). Every change is a real row change that Explorer, net use, the
 * validator and monitoring read next time; nothing keeps its own copy. Renaming a share changes its name and UNC path
 * only: drive mappings and policies keep the old path, as on Windows.
 */
@Service
@Transactional
public class FileServerAdminService {

    static final List<String> SHARE_LEVELS = List.of("READ", "CHANGE", "FULL");
    static final List<String> NTFS_LEVELS = List.of("READ", "MODIFY", "FULL_CONTROL");
    private static final Pattern SHARE_NAME = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}\\$?$");
    private static final Pattern IPV4 = Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");
    private static final Pattern DRIVE_PATH = Pattern.compile("^[A-Za-z]:\\\\");

    private final Db db;
    private final FileServerService fs;
    private final InfrastructureService infra;
    private final SimAuditService audit;

    public FileServerAdminService(Db db, FileServerService fs, InfrastructureService infra, SimAuditService audit) {
        this.db = db;
        this.fs = fs;
        this.infra = infra;
        this.audit = audit;
    }

    /** FileServerAdminError. */
    static ApiException error(String message) {
        return ApiException.status(400, message);
    }

    static ApiException error(String message, int status) {
        return ApiException.status(status, message);
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    private NetworkResource resourceByName(String name) {
        return db.first("from NetworkResource r where r.environmentId = :env and r.name = :n", NetworkResource.class, "n", name).orElse(null);
    }

    private long shareUsedMB(FileServerService.VolumeUsage vol, String shareId) {
        double bytes = vol.shares().stream().filter(x -> x.shareId().equals(shareId)).mapToDouble(FileServerService.ShareUsage::usedBytes).findFirst().orElse(0);
        return Math.round(bytes / 1048576);
    }

    // ── reads ──

    @Transactional(readOnly = true)
    public List<Map<String, Object>> fileServers() {
        Topology topo = infra.loadTopology();
        List<Map<String, Object>> out = new ArrayList<>();
        for (NetworkResource s : db.list("from NetworkResource r where r.environmentId = :env and r.type = 'FILE_SERVER' order by r.name", NetworkResource.class)) {
            FileServerService.VolumeUsage vol = fs.volumeUsage(s.getName());
            InfraService smb = db.first("from InfraService x where x.environmentId = :env and x.resourceId = :r and x.name = 'LanmanServer' order by x.id", InfraService.class,
                    "r", s.getId()).orElse(null);
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("id", s.getId());
            row.put("name", s.getName());
            row.put("ipAddress", s.getIpAddress());
            row.put("dnsRecordIp", s.getDnsRecordIp() != null ? s.getDnsRecordIp() : s.getIpAddress());
            row.put("status", s.getStatus());
            row.put("reachable", topo.fromProbe(s.getName()).ok());
            if (smb == null) {
                row.put("smb", null);
            } else {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("status", smb.getStatus());
                m.put("healthy", "Running".equals(smb.getStatus()) && smb.getBlocker() == null);
                m.put("blocker", smb.getBlocker());
                row.put("smb", m);
            }
            row.put("volume", vol);
            row.put("shareCount", db.count("select count(f) from FileShare f where f.environmentId = :env and f.server = :s", "s", s.getName()));
            out.add(row);
        }
        return out;
    }

    /** An SMB session = a user who touched a share on this server in the last 15 minutes from a computer still online. */
    private List<Map<String, Object>> connectionsFor(String server, Instant now) {
        List<Object[]> logs = db.list("select l, f.name from ShareAccessLog l, FileShare f where l.environmentId = :env and f.environmentId = :env and f.id = l.shareId"
                + " and l.at >= :since and l.result = 'ALLOWED' and f.server = :s order by l.at desc, l.id desc", Object[].class, "since", now.minusSeconds(15 * 60), "s",
                server);
        Set<String> online = new HashSet<>(db.list("select d.hostname from Device d where d.environmentId = :env and d.onlineStatus = 'ONLINE'", String.class));
        Map<String, Map<String, Object>> seen = new LinkedHashMap<>();
        for (Object[] row : logs) {
            ShareAccessLog l = (ShareAccessLog) row[0];
            String share = (String) row[1];
            if (l.getDeviceHostname() != null && !online.contains(l.getDeviceHostname())) continue;
            String key = l.getUserName() + "|" + l.getDeviceHostname() + "|" + share;
            Map<String, Object> s = seen.get(key);
            if (s != null) {
                s.put("opens", (int) s.get("opens") + 1);
            } else {
                s = new LinkedHashMap<>();
                s.put("user", l.getUserName());
                s.put("computer", l.getDeviceHostname());
                s.put("share", share);
                s.put("lastActivity", iso(l.getAt()));
                s.put("opens", 1);
                seen.put(key, s);
            }
        }
        return new ArrayList<>(seen.values());
    }

    private Map<String, Object> owner(String employeeId, boolean withUsername) {
        Employee e = employeeId == null ? null : db.find(Employee.class, employeeId);
        if (e == null) return null;
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", e.getId());
        m.put("displayName", e.getDisplayName());
        if (withUsername) m.put("username", e.getUsername());
        return m;
    }

    private Map<String, Object> historyRow(ShareAccessLog h, String shareName) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", h.getId());
        m.put("at", iso(h.getAt()));
        m.put("user", h.getUserName());
        m.put("computer", h.getDeviceHostname());
        if (shareName != null) m.put("share", shareName);
        m.put("path", h.getPath());
        m.put("action", h.getAction());
        m.put("result", h.getResult());
        m.put("detail", h.getDetail());
        return m;
    }

    @Transactional(readOnly = true)
    public Map<String, Object> serverDetail(String serverName) {
        NetworkResource server = resourceByName(serverName);
        if (server == null || !"FILE_SERVER".equals(server.getType())) throw error("File server not found.", 404);
        FileServerService.VolumeUsage vol = fs.volumeUsage(server.getName());
        Map<String, Object> srv = new LinkedHashMap<>();
        srv.put("id", server.getId());
        srv.put("name", server.getName());
        srv.put("ipAddress", server.getIpAddress());
        srv.put("dnsRecordIp", server.getDnsRecordIp() != null ? server.getDnsRecordIp() : server.getIpAddress());
        srv.put("status", server.getStatus());
        srv.put("services", db.list("from InfraService x where x.environmentId = :env and x.resourceId = :r order by x.name, x.id", InfraService.class, "r", server.getId())
                .stream().map(s -> {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("name", s.getName());
                    m.put("displayName", s.getDisplayName());
                    m.put("status", s.getStatus());
                    m.put("blocker", s.getBlocker());
                    return m;
                }).toList());
        List<Map<String, Object>> shares = new ArrayList<>();
        for (FileShare s : db.list("from FileShare f where f.environmentId = :env and f.server = :s order by f.name, f.id", FileShare.class, "s", server.getName())) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", s.getId());
            m.put("key", s.getKey());
            m.put("name", s.getName());
            m.put("uncPath", s.getUncPath());
            m.put("localPath", s.getLocalPath());
            m.put("description", s.getDescription());
            m.put("enabled", s.isEnabled());
            m.put("quotaMB", s.getQuotaMB());
            m.put("owner", owner(s.getOwnerEmployeeId(), false));
            m.put("usedMB", shareUsedMB(vol, s.getId()));
            shares.add(m);
        }
        List<Map<String, Object>> history = new ArrayList<>();
        for (Object[] row : db.top(100, "select l, f.name from ShareAccessLog l, FileShare f where l.environmentId = :env and f.environmentId = :env and f.id = l.shareId"
                + " and f.server = :s order by l.at desc, l.id desc", Object[].class, "s", server.getName())) {
            history.add(historyRow((ShareAccessLog) row[0], (String) row[1]));
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("server", srv);
        out.put("volume", vol);
        out.put("shares", shares);
        out.put("connections", connectionsFor(server.getName(), Instant.now()));
        out.put("history", history);
        return out;
    }

    private Map<String, Object> ace(String groupId, String access, String type) {
        SecurityGroup g = db.find(SecurityGroup.class, groupId);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("groupId", groupId);
        m.put("group", g != null ? g.getName() : null);
        m.put("access", access);
        if (type != null) m.put("type", type);
        return m;
    }

    @Transactional(readOnly = true)
    public Map<String, Object> shareDetail(String shareId) {
        FileShare s = shareId == null ? null : db.find(FileShare.class, shareId);
        if (s == null) throw error("Share not found.", 404);
        FileServerService.VolumeUsage vol = fs.volumeUsage(s.getServer());
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", s.getId());
        out.put("key", s.getKey());
        out.put("name", s.getName());
        out.put("server", s.getServer());
        out.put("uncPath", s.getUncPath());
        out.put("localPath", s.getLocalPath());
        out.put("description", s.getDescription());
        out.put("enabled", s.isEnabled());
        out.put("quotaMB", s.getQuotaMB());
        out.put("owner", owner(s.getOwnerEmployeeId(), true));
        out.put("usedMB", shareUsedMB(vol, s.getId()));
        out.put("sharePermissions", db.list("from SharePermission p where p.environmentId = :env and p.shareId = :s order by p.groupId", SharePermission.class, "s", s.getId())
                .stream().map(p -> ace(p.getGroupId(), p.getAccess(), null)).toList());
        out.put("ntfsPermissions", db.list("from NtfsPermission p where p.environmentId = :env and p.shareId = :s order by p.groupId, p.type", NtfsPermission.class, "s", s.getId())
                .stream().map(p -> ace(p.getGroupId(), p.getAccess(), p.getType())).toList());
        List<Map<String, Object>> folders = new ArrayList<>();
        for (ShareItem f : db.list("from ShareItem i where i.environmentId = :env and i.shareId = :s and i.isFolder = true order by i.name, i.id", ShareItem.class, "s",
                s.getId())) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", f.getId());
            m.put("parentId", f.getParentId());
            m.put("name", f.getName());
            m.put("inheritPermissions", f.isInheritPermissions());
            m.put("permissions", db.list("from FolderPermission p where p.environmentId = :env and p.itemId = :i order by p.groupId, p.type", FolderPermission.class, "i", f.getId())
                    .stream().map(p -> ace(p.getGroupId(), p.getAccess(), p.getType())).toList());
            folders.add(m);
        }
        out.put("folders", folders);
        out.put("history", db.top(50, "from ShareAccessLog l where l.environmentId = :env and l.shareId = :s order by l.at desc, l.id desc", ShareAccessLog.class, "s",
                s.getId()).stream().map(h -> historyRow(h, null)).toList());
        return out;
    }

    // ── shares ──

    private FileShare shareOrThrow(String id) {
        FileShare s = id == null ? null : db.find(FileShare.class, id);
        if (s == null) throw error("Share not found.", 404);
        return s;
    }

    private static String cleanShareName(String raw) {
        String name = raw.strip();
        if (!SHARE_NAME.matcher(name).matches()) throw error("Share names use letters, numbers, spaces, dots, dashes and underscores (up to 80 characters).");
        return name;
    }

    private boolean nameInUse(String server, String name, String exceptId) {
        return db.list("from FileShare f where f.environmentId = :env and f.server = :s", FileShare.class, "s", server).stream()
                .anyMatch(s -> !s.getId().equals(exceptId) && s.getName().toLowerCase(Locale.ROOT).equals(name.toLowerCase(Locale.ROOT)));
    }

    public record NewShare(String server, String name, String description, String localPath, String ownerEmployeeId, Double quotaMB) {
    }

    /** New share; access groups FS-&lt;key&gt;-Read / -Modify are reused when they exist. */
    public FileShare createShare(NewShare in, SimActor actor) {
        NetworkResource server = resourceByName(in.server());
        if (server == null || !"FILE_SERVER".equals(server.getType())) throw error("Choose a file server.");
        String name = cleanShareName(in.name());
        if (nameInUse(server.getName(), name, null)) throw error(server.getName() + " already has a share named " + name + ".", 409);
        if (in.quotaMB() != null && (in.quotaMB().isNaN() || in.quotaMB().isInfinite() || in.quotaMB() < 1)) throw error("A quota must be at least 1 MB.");
        String key = name.replaceFirst("\\$$", "");
        if (db.count("select count(f) from FileShare f where f.environmentId = :env and f.key = :k", "k", key) > 0) {
            throw error("A share with the key " + key + " already exists (it may have been renamed).", 409);
        }
        String uncPath = FileServerService.joinUnc(server.getName(), name, List.of());
        SecurityGroup read = group("FS-" + key + "-Read", "Read access to " + uncPath);
        SecurityGroup modify = group("FS-" + key + "-Modify", "Modify access to " + uncPath);
        SecurityGroup admins = db.first("from SecurityGroup g where g.environmentId = :env and g.name = 'IT-SystemAdmins'", SecurityGroup.class).orElse(null);
        String desc = in.description() != null && !in.description().strip().isEmpty() ? in.description().strip() : name + " shared folder";
        String local = in.localPath() != null && !in.localPath().strip().isEmpty() ? in.localPath().strip() : "D:\\Shares\\" + key;
        Integer quota = in.quotaMB() == null ? null : (int) Math.round(in.quotaMB());
        FileShare s = db.persist(new FileShare(Db.env(), Ids.newId()).setKey(key).setName(name).setServer(server.getName()).setUncPath(uncPath).setDescription(desc)
                .setLocalPath(local).setOwnerEmployeeId(in.ownerEmployeeId()).setQuotaMB(quota));
        db.persist(new SharePermission(Db.env(), Ids.newId()).setShareId(s.getId()).setGroupId(read.getId()).setAccess("READ"));
        db.persist(new SharePermission(Db.env(), Ids.newId()).setShareId(s.getId()).setGroupId(modify.getId()).setAccess("CHANGE"));
        if (admins != null) db.persist(new SharePermission(Db.env(), Ids.newId()).setShareId(s.getId()).setGroupId(admins.getId()).setAccess("FULL"));
        db.persist(new NtfsPermission(Db.env(), Ids.newId()).setShareId(s.getId()).setGroupId(read.getId()).setAccess("READ").setType("ALLOW"));
        db.persist(new NtfsPermission(Db.env(), Ids.newId()).setShareId(s.getId()).setGroupId(modify.getId()).setAccess("MODIFY").setType("ALLOW"));
        if (admins != null) db.persist(new NtfsPermission(Db.env(), Ids.newId()).setShareId(s.getId()).setGroupId(admins.getId()).setAccess("FULL_CONTROL").setType("ALLOW"));
        db.flush();
        audit.log(actor, "FILE_SHARE_CREATE", "FileShare", s.getId(), "Created " + uncPath + " (" + s.getLocalPath() + "); access groups FS-" + key + "-Read / FS-" + key + "-Modify");
        return s;
    }

    private SecurityGroup group(String name, String description) {
        return db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n", SecurityGroup.class, "n", name).orElseGet(() -> {
            SecurityGroup g = db.persist(new SecurityGroup(Db.env(), Ids.newId()).setName(name).setType("SECURITY").setDescription(description).setCreatedAt(Instant.now()));
            db.flush();
            return g;
        });
    }

    public void renameShare(String shareId, String newName, SimActor actor) {
        FileShare s = shareOrThrow(shareId);
        String name = cleanShareName(newName);
        if (name.equals(s.getName())) throw error("That's already the share's name.");
        if (nameInUse(s.getServer(), name, s.getId())) throw error(s.getServer() + " already has a share named " + name + ".", 409);
        String before = s.getUncPath();
        String uncPath = FileServerService.joinUnc(s.getServer(), name, List.of());
        s.setName(name).setUncPath(uncPath);
        db.flush();
        audit.log(actor, "FILE_SHARE_UPDATE", "FileShare", s.getId(), "Renamed " + before + " → " + uncPath + ". Drive mappings and policies using the old path were not changed.");
    }

    /** Patch semantics: a null field is unchanged; ownerGiven/quotaGiven say whether those were sent (null then clears). */
    public record ShareUpdate(String description, String localPath, boolean ownerGiven, String ownerEmployeeId, boolean quotaGiven, Double quotaMB, Boolean enabled) {
    }

    public void updateShare(String shareId, ShareUpdate in, SimActor actor) {
        FileShare s = shareOrThrow(shareId);
        List<String> changes = new ArrayList<>();
        if (in.description() != null && !in.description().strip().equals(s.getDescription())) {
            s.setDescription(in.description().strip());
            changes.add("description");
        }
        if (in.localPath() != null && !in.localPath().strip().isEmpty() && !in.localPath().strip().equals(s.getLocalPath())) {
            if (!DRIVE_PATH.matcher(in.localPath().strip()).find()) throw error("The local path must be a folder on the server, like D:\\Shares\\Finance.");
            s.setLocalPath(in.localPath().strip());
            changes.add("local path " + in.localPath().strip());
        }
        if (in.ownerGiven() && !java.util.Objects.equals(in.ownerEmployeeId(), s.getOwnerEmployeeId())) {
            if (in.ownerEmployeeId() != null) {
                Employee e = db.find(Employee.class, in.ownerEmployeeId());
                if (e == null || e.getDeletedAt() != null || !"ACTIVE".equals(e.getEmploymentStatus())) throw error("The owner must be an active employee.");
                s.setOwnerEmployeeId(e.getId());
                changes.add("owner " + e.getUsername());
            } else {
                s.setOwnerEmployeeId(null);
                changes.add("no owner (requests go to administrative review)");
            }
        }
        if (in.quotaGiven()) {
            Double q = in.quotaMB();
            Integer current = s.getQuotaMB();
            boolean same = q == null ? current == null : current != null && q.doubleValue() == current.doubleValue();
            if (!same) {
                if (q != null && (q.isNaN() || q.isInfinite() || q < 1)) throw error("A quota must be at least 1 MB.");
                s.setQuotaMB(q == null ? null : (int) Math.round(q));
                changes.add(q == null ? "quota removed" : "quota " + jsNumber(q) + " MB");
            }
        }
        if (in.enabled() != null && in.enabled() != s.isEnabled()) {
            s.setEnabled(in.enabled());
            changes.add(in.enabled() ? "enabled (shared)" : "disabled (stopped sharing)");
        }
        if (changes.isEmpty()) return;
        db.flush();
        audit.log(actor, "FILE_SHARE_UPDATE", "FileShare", s.getId(), s.getUncPath() + ": " + String.join(", ", changes));
    }

    // ── permissions ──

    private SecurityGroup groupOrThrow(String groupId) {
        SecurityGroup g = groupId == null || groupId.isEmpty() ? null : db.find(SecurityGroup.class, groupId);
        if (g == null) throw error("Security group not found.", 404);
        if (!"SECURITY".equals(g.getType())) throw error(g.getName() + " is a distribution group; only security groups can be given permissions.");
        return g;
    }

    /** Share (SMB) permission for a group; null access removes the entry. */
    public void setSharePermission(String shareId, String groupId, String access, SimActor actor) {
        FileShare s = shareOrThrow(shareId);
        SecurityGroup g = groupOrThrow(groupId);
        if (access != null && !SHARE_LEVELS.contains(access)) throw error("Share permissions are Read, Change or Full.");
        SharePermission existing = db.first("from SharePermission p where p.environmentId = :env and p.shareId = :s and p.groupId = :g", SharePermission.class, "s", shareId,
                "g", groupId).orElse(null);
        String before = existing != null ? existing.getAccess() : "none";
        if (access == null) {
            if (existing == null) throw error(g.getName() + " has no share permission to remove.");
            db.remove(existing);
        } else if (existing != null) {
            existing.setAccess(access);
        } else {
            db.persist(new SharePermission(Db.env(), Ids.newId()).setShareId(shareId).setGroupId(groupId).setAccess(access));
        }
        db.flush();
        audit.log(actor, "FILE_SHARE_PERMISSION", "FileShare", s.getId(), s.getUncPath() + " share permission: " + g.getName() + " " + before + " → " + (access != null ? access : "removed"));
    }

    private static void checkNtfs(String access, String type) {
        if (access != null && !NTFS_LEVELS.contains(access)) throw error("NTFS permissions are Read, Modify or Full Control.");
        if (!"ALLOW".equals(type) && !"DENY".equals(type)) throw error("Choose Allow or Deny.");
    }

    /** NTFS entry on the share root; null access removes the entry of that type. */
    public void setNtfsPermission(String shareId, String groupId, String access, String type, SimActor actor) {
        FileShare s = shareOrThrow(shareId);
        SecurityGroup g = groupOrThrow(groupId);
        checkNtfs(access, type);
        NtfsPermission existing = db.first("from NtfsPermission p where p.environmentId = :env and p.shareId = :s and p.groupId = :g and p.type = :t", NtfsPermission.class,
                "s", shareId, "g", groupId, "t", type).orElse(null);
        String before = existing != null ? existing.getAccess() : "none";
        if (access == null) {
            if (existing == null) throw error(g.getName() + " has no " + type.toLowerCase(Locale.ROOT) + " entry to remove.");
            db.remove(existing);
        } else if (existing != null) {
            existing.setAccess(access);
        } else {
            db.persist(new NtfsPermission(Db.env(), Ids.newId()).setShareId(shareId).setGroupId(groupId).setAccess(access).setType(type));
        }
        db.flush();
        audit.log(actor, "FILE_SHARE_NTFS", "FileShare", s.getId(), s.getUncPath() + " NTFS " + type + ": " + g.getName() + " " + before + " → "
                + (access != null ? ShareAccessService.ACCESS_LABEL.get(access) : "removed"));
    }

    private ShareItem folderOrThrow(String itemId) {
        ShareItem f = itemId == null || itemId.isEmpty() ? null : db.find(ShareItem.class, itemId);
        if (f == null || !f.isIsFolder()) throw error("Folder not found.", 404);
        return f;
    }

    private String folderPath(String itemId) {
        List<String> parts = new ArrayList<>();
        ShareItem cur = db.find(ShareItem.class, itemId);
        while (cur != null) {
            parts.add(0, cur.getName());
            cur = cur.getParentId() != null ? db.find(ShareItem.class, cur.getParentId()) : null;
        }
        return String.join("\\", parts);
    }

    public void setFolderPermission(String itemId, String groupId, String access, String type, SimActor actor) {
        ShareItem f = folderOrThrow(itemId);
        SecurityGroup g = groupOrThrow(groupId);
        checkNtfs(access, type);
        FolderPermission existing = db.first("from FolderPermission p where p.environmentId = :env and p.itemId = :i and p.groupId = :g and p.type = :t",
                FolderPermission.class, "i", itemId, "g", groupId, "t", type).orElse(null);
        String before = existing != null ? existing.getAccess() : "none";
        if (access == null) {
            if (existing == null) throw error(g.getName() + " has no " + type.toLowerCase(Locale.ROOT) + " entry on this folder.");
            db.remove(existing);
        } else if (existing != null) {
            existing.setAccess(access);
        } else {
            db.persist(new FolderPermission(Db.env(), Ids.newId()).setItemId(itemId).setGroupId(groupId).setAccess(access).setType(type));
        }
        db.flush();
        FileShare share = db.find(FileShare.class, f.getShareId());
        audit.log(actor, "FILE_SHARE_FOLDER_ACL", "FileShare", f.getShareId(), share.getUncPath() + "\\" + folderPath(itemId) + " NTFS " + type + ": " + g.getName() + " " + before
                + " → " + (access != null ? access : "removed"), true, f.getId());
    }

    private record Entry(String groupId, String access, String type) {
    }

    /** Turning inheritance off copies the inherited entries as explicit ones (Windows' "convert") unless copy is false. */
    public void setFolderInheritance(String itemId, boolean inherit, boolean copy, SimActor actor) {
        ShareItem f = folderOrThrow(itemId);
        if (f.isInheritPermissions() == inherit) throw error("Inheritance is already " + (inherit ? "on" : "off") + ".");
        if (!inherit && copy) {
            List<String> chain = new ArrayList<>();
            ShareItem cur = f.getParentId() != null ? db.find(ShareItem.class, f.getParentId()) : null;
            while (cur != null) {
                chain.add(0, cur.getId());
                cur = cur.getParentId() != null ? db.find(ShareItem.class, cur.getParentId()) : null;
            }
            List<Entry> acl = new ArrayList<>(db.list("from NtfsPermission p where p.environmentId = :env and p.shareId = :s order by p.id", NtfsPermission.class, "s",
                    f.getShareId()).stream().map(p -> new Entry(p.getGroupId(), p.getAccess(), p.getType())).toList());
            for (String id : chain) {
                ShareItem a = db.find(ShareItem.class, id);
                List<Entry> own = db.list("from FolderPermission p where p.environmentId = :env and p.itemId = :i order by p.id", FolderPermission.class, "i", id).stream()
                        .map(p -> new Entry(p.getGroupId(), p.getAccess(), p.getType())).toList();
                if (a.isInheritPermissions()) {
                    acl.addAll(own);
                } else {
                    acl = new ArrayList<>(own);
                }
            }
            for (Entry e : acl) {
                boolean exists = db.count("select count(p) from FolderPermission p where p.environmentId = :env and p.itemId = :i and p.groupId = :g and p.type = :t", "i", itemId,
                        "g", e.groupId(), "t", e.type()) > 0;
                if (!exists) {
                    db.persist(new FolderPermission(Db.env(), Ids.newId()).setItemId(itemId).setGroupId(e.groupId()).setAccess(e.access()).setType(e.type()));
                    db.flush();
                }
            }
        }
        f.setInheritPermissions(inherit);
        db.flush();
        FileShare share = db.find(FileShare.class, f.getShareId());
        audit.log(actor, "FILE_SHARE_FOLDER_ACL", "FileShare", f.getShareId(), share.getUncPath() + "\\" + folderPath(itemId) + ": inheritance "
                + (inherit ? "enabled" : "disabled" + (copy ? " (inherited entries copied)" : " (inherited entries removed)")), true, f.getId());
    }

    // ── servers ──

    private NetworkResource fileServerOrThrow(String serverName) {
        NetworkResource r = resourceByName(serverName);
        if (r == null || !"FILE_SERVER".equals(r.getType())) throw error("File server not found.", 404);
        return r;
    }

    /** Grows (or shrinks, if the data still fits) the file server's data volume. capacityGB follows JavaScript Number(). */
    public void setVolumeCapacity(String serverName, double capacityGB, SimActor actor) {
        NetworkResource r = fileServerOrThrow(serverName);
        if (Double.isNaN(capacityGB) || Double.isInfinite(capacityGB) || capacityGB < 1 || capacityGB > 16384) throw error("Capacity must be between 1 GB and 16 TB.");
        FileServerService.VolumeUsage vol = fs.volumeUsage(serverName);
        if (capacityGB < vol.usedGB() + 1) {
            throw error("D: holds " + jsNumber(vol.usedGB()) + " GB; it can't shrink below " + jsNumber(Math.ceil(vol.usedGB() + 1)) + " GB.");
        }
        Double before = r.getDiskCapacityGB();
        r.setDiskCapacityGB(capacityGB);
        db.flush();
        audit.log(actor, "FILE_SERVER_STORAGE", "NetworkResource", r.getId(), serverName + " D: " + (before != null ? jsNumber(before) : "?") + " GB → " + jsNumber(capacityGB) + " GB");
    }

    /** Frees space by clearing the server's non-share data on D: (shadow copies, old logs). */
    public void cleanupVolume(String serverName, SimActor actor) {
        NetworkResource r = fileServerOrThrow(serverName);
        double[] vol = Topology.defaultVolumeFor(r.getType());
        double baseline = vol != null ? vol[1] : 40;
        double before = r.getDiskSystemUsedGB() != null ? r.getDiskSystemUsedGB() : 0;
        if (before <= baseline) {
            throw error("Only " + jsNumber(before) + " GB of D: is outside the shares; there's nothing to clean up. Extend the volume or remove data from the shares.");
        }
        r.setDiskSystemUsedGB(baseline);
        db.flush();
        audit.log(actor, "FILE_SERVER_STORAGE", "NetworkResource", r.getId(), serverName + " D: cleanup freed " + jsNumber(Math.round((before - baseline) * 10) / 10.0)
                + " GB (old shadow copies and logs)");
    }

    /** Any network resource by name (the dns / power-on actions), or null. */
    @Transactional(readOnly = true)
    public String resourceIdNamed(String name) {
        NetworkResource r = resourceByName(name);
        return r == null ? null : r.getId();
    }

    /** The A record clients resolve the server's name to. */
    public void setDnsRecord(String resourceId, String ip, SimActor actor) {
        NetworkResource r = db.find(NetworkResource.class, resourceId);
        if (r == null) throw error("Resource not found.", 404);
        boolean valid = IPV4.matcher(ip).matches();
        if (valid) {
            for (String o : ip.split("\\.")) if (Integer.parseInt(o) > 255) valid = false;
        }
        if (!valid) throw error(ip + " isn't an IPv4 address.");
        String before = r.getDnsRecordIp() != null ? r.getDnsRecordIp() : r.getIpAddress();
        r.setDnsRecordIp(ip.equals(r.getIpAddress()) ? null : ip);
        db.flush();
        audit.log(actor, "DNS_RECORD_CHANGE", "NetworkResource", r.getId(), r.getName() + " A " + before + " → " + ip);
    }

    @Transactional(readOnly = true)
    public List<Map<String, Object>> dnsRecords() {
        return db.list("from NetworkResource r where r.environmentId = :env order by r.name, r.id", NetworkResource.class).stream().map(r -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", r.getId());
            m.put("name", r.getName());
            m.put("type", "A");
            m.put("data", r.getDnsRecordIp() != null ? r.getDnsRecordIp() : r.getIpAddress());
            m.put("actualIp", r.getIpAddress());
            m.put("stale", r.getDnsRecordIp() != null && !r.getDnsRecordIp().equals(r.getIpAddress()));
            return m;
        }).toList();
    }

    @Transactional(readOnly = true)
    public List<Map<String, Object>> securityGroupsForPicker() {
        return db.list("from SecurityGroup g where g.environmentId = :env and g.type = 'SECURITY' order by g.name, g.id", SecurityGroup.class).stream().map(g -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", g.getId());
            m.put("name", g.getName());
            return m;
        }).toList();
    }

    /** Out-of-band power on (iLO/iDRAC) for a server that's powered off. */
    public void startServer(String resourceId, SimActor actor) {
        NetworkResource r = db.find(NetworkResource.class, resourceId);
        if (r == null) throw error("Server not found.", 404);
        if (!"Offline".equals(r.getStatus())) throw error(r.getName() + " is already powered on (" + r.getStatus() + ").", 409);
        infra.setNetworkResourceStatus(r.getId(), "Online", actor);
        infra.syncResourceStatus(r.getId());
    }
}
