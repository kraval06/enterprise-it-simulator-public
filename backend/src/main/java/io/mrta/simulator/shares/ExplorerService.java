package io.mrta.simulator.shares;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimRole;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Port of explorerService.ts: File Explorer on a simulated computer (Remote Desktop) and "My Files"
 * in the portal. Both act as the Windows user signed in to the computer (the device's assigned
 * employee), never as the technician, through the same file server and drive services as net use.
 */
@Service
@Transactional(noRollbackFor = {ApiException.class, FsError.class, DriveError.class})
public class ExplorerService {

    public record Identity(String employeeId, String userName, String displayName, String deviceId, String hostname) {
    }

    private static final Pattern DRIVE = Pattern.compile("^([A-Za-z]):");

    private final Db db;
    private final FileServerService files;
    private final DriveMapService drives;
    private final SimAuditService audit;

    private final tools.jackson.databind.ObjectMapper mapper;

    public ExplorerService(Db db, FileServerService files, DriveMapService drives, SimAuditService audit, tools.jackson.databind.ObjectMapper mapper) {
        this.mapper = mapper;
        this.db = db;
        this.files = files;
        this.drives = drives;
        this.audit = audit;
    }

    public Identity identityForDevice(String deviceId) {
        Device d = db.find(Device.class, deviceId);
        if (d == null) throw ApiException.status(404, "Computer not found.");
        Employee e = d.getAssignedEmployeeId() == null ? null : db.find(Employee.class, d.getAssignedEmployeeId());
        if (e == null) throw ApiException.status(409, "No one is signed in to " + d.getHostname() + ".");
        return new Identity(e.getId(), e.getUsername(), e.getDisplayName(), d.getId(), d.getHostname());
    }

    public Identity identityForEmployee(String employeeId) {
        Employee e = db.find(Employee.class, employeeId);
        if (e == null) throw ApiException.notFound("Employee");
        Device d = drives.primaryDeviceFor(employeeId);
        return new Identity(e.getId(), e.getUsername(), e.getDisplayName(), d == null ? null : d.getId(), d == null ? null : d.getHostname());
    }

    private static FileServerService.FsClient client(Identity id, SimActor actor) {
        return new FileServerService.FsClient(id.employeeId(), id.userName(), id.deviceId(),
                actor != null && actor.role() != SimRole.EMPLOYEE ? actor.displayName() : null);
    }

    /** FsError/DriveError → the legacy ExplorerError: status, winCode and detail. */
    static RuntimeException translate(RuntimeException e) {
        if (e instanceof FsError f) {
            int status = "ACCESS_DENIED".equals(f.code()) ? 403
                    : List.of("FILE_NOT_FOUND", "PATH_NOT_FOUND", "NAME_NOT_FOUND").contains(f.code()) ? 404 : 400;
            return ApiException.status(status, f.getMessage()).with("winCode", FsError.WIN_CODE.get(f.code())).with("detail", emptyToNull(f.detail()));
        }
        if (e instanceof DriveError d) return ApiException.status(400, d.getMessage()).with("winCode", d.winCode()).with("detail", emptyToNull(d.detail()));
        return e;
    }

    private static String emptyToNull(String s) {
        return s == null || s.isEmpty() ? null : s;
    }

    private String unc(Identity id, String path) {
        return drives.resolveDrivePath(id.employeeId(), id.deviceId(), path);
    }

    /** "This PC" and "Network": the user's drive letters and the shares each file server offers. */
    public Map<String, Object> thisPc(Identity id, boolean technician) {
        try {
            List<DriveMapService.DriveStatus> list = drives.drivesFor(id.employeeId(), id.deviceId(), true);
            Device device = id.deviceId() == null ? null : db.find(Device.class, id.deviceId());
            List<FileShare> shares = db.list("from FileShare s where s.environmentId = :env and s.enabled = true order by s.server, s.name, s.id", FileShare.class);
            List<Map<String, Object>> servers = new ArrayList<>();
            for (String server : new LinkedHashSet<>(shares.stream().map(FileShare::getServer).toList())) {
                List<Map<String, Object>> rows = new ArrayList<>();
                for (FileShare s : shares) {
                    if (!s.getServer().equals(server)) continue;
                    Map<String, Object> r = new LinkedHashMap<>();
                    r.put("name", s.getName());
                    r.put("uncPath", s.getUncPath());
                    r.put("description", s.getDescription());
                    rows.add(r);
                }
                servers.add(Map.of("server", server, "shares", rows));
            }
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("computer", id.hostname());
            out.put("user", Map.of("displayName", id.displayName(), "username", id.userName()));
            out.put("online", device == null || "ONLINE".equals(device.getOnlineStatus()));
            // Employees see what Windows would show: legacy sets detail and credentialUser to undefined (absent).
            out.put("drives", technician ? list : list.stream().map(d -> {
                Map<String, Object> m = mapper.convertValue(d, new tools.jackson.core.type.TypeReference<LinkedHashMap<String, Object>>() {});
                m.remove("detail");
                m.remove("credentialUser");
                return m;
            }).toList());
            out.put("network", servers);
            return out;
        } catch (FsError | DriveError e) {
            throw translate(e);
        }
    }

    public FileServerService.FolderListing browse(Identity id, String path) {
        try {
            Matcher m = DRIVE.matcher(path);
            // Opening a disconnected drive tries to reconnect it, as Explorer does.
            if (m.find()) drives.reconnectDrive(id.employeeId(), id.deviceId(), m.group(1), null);
            return files.listFolder(unc(id, path), client(id, null));
        } catch (FsError | DriveError e) {
            throw translate(e);
        }
    }

    public FileServerService.FileContent open(Identity id, String path) {
        try {
            return files.readFile(unc(id, path), client(id, null));
        } catch (FsError | DriveError e) {
            throw translate(e);
        }
    }

    private static String str(Map<String, Object> b, String k) {
        Object v = b.get(k);
        return v == null ? null : String.valueOf(v);
    }

    private static boolean truthy(Object v) {
        return v != null && !Boolean.FALSE.equals(v) && !"".equals(v) && !(v instanceof Number n && n.doubleValue() == 0);
    }

    public Map<String, Object> action(Identity id, Map<String, Object> b, SimActor actor) {
        try {
            var c = client(id, actor);
            Object op = b.get("op");
            Map<String, Object> out = new LinkedHashMap<>();
            switch (op instanceof String s ? s : "") {
                case "create" -> out.put("item", files.createItem(unc(id, str(b, "folder")), str(b, "name"), truthy(b.get("isFolder")), str(b, "content"), c));
                case "write" -> out.put("item", files.writeFile(unc(id, str(b, "path")), b.get("content") == null ? "" : str(b, "content"), c));
                case "rename" -> out.put("item", files.renameItem(unc(id, str(b, "path")), str(b, "name"), c));
                // Legacy deleteItem returns { deleted: name }, and the route nests it again.
                case "delete" -> out.put("deleted", Map.of("deleted", files.deleteItem(unc(id, str(b, "path")), c)));
                case "copy", "move" -> out.put("item", files.copyItem(unc(id, str(b, "path")), unc(id, str(b, "destination")), c, "move".equals(op)));
                case "map" -> {
                    String user = str(b, "username");
                    drives.mapDrive(id.employeeId(), id.deviceId(), str(b, "letter"), str(b, "uncPath"), b.get("persistent") == null ? Boolean.TRUE : (Boolean) b.get("persistent"),
                            user == null || user.isEmpty() ? null : user, actor);
                    out.put("drives", drives.drivesFor(id.employeeId(), id.deviceId(), false));
                }
                case "unmap" -> {
                    drives.unmapDrive(id.employeeId(), str(b, "letter"), actor, id.deviceId());
                    out.put("drives", drives.drivesFor(id.employeeId(), id.deviceId(), false));
                }
                case "reconnect" -> {
                    var r = drives.reconnectDrive(id.employeeId(), id.deviceId(), str(b, "letter"), actor);
                    if (!r.reconnected() && r.error() != null) throw ApiException.status(400, r.error()).with("detail", emptyToNull(r.detail()));
                    out.put("drives", drives.drivesFor(id.employeeId(), id.deviceId(), false));
                }
                case "gpupdate" -> {
                    if (id.deviceId() != null) {
                        Device d = db.find(Device.class, id.deviceId());
                        if (d != null && !"ONLINE".equals(d.getOnlineStatus())) {
                            throw ApiException.status(409, "Group Policy couldn't be updated: no network connectivity to a domain controller.");
                        }
                    }
                    var r = drives.applyUserPolicy(id.employeeId(), Instant.now());
                    audit.log(actor, "GPUPDATE", "Device", id.deviceId() != null ? id.deviceId() : id.employeeId(),
                            "gpupdate /force as " + id.userName() + ": " + r.drives().size() + " drive map(s)", true, id.employeeId());
                    out.put("added", r.added());
                    out.put("removed", r.removed());
                    out.put("drives", drives.drivesFor(id.employeeId(), id.deviceId(), false));
                }
                default -> throw ApiException.status(400, "Unknown action.");
            }
            return out;
        } catch (FsError | DriveError e) {
            throw translate(e);
        }
    }
}
