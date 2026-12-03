package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.JsText;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of workstationService.ts: Task Manager, Disk Management and File Explorer, all derived from real state. */
@Service
@Transactional
public class WorkstationService {

    private static final List<String[]> CRITICAL = List.of(new String[] {"System", "NT Kernel & System"}, new String[] {"smss.exe", "Windows Session Manager"},
            new String[] {"csrss.exe", "Client Server Runtime Process"}, new String[] {"wininit.exe", "Windows Start-Up Application"},
            new String[] {"services.exe", "Services and Controller app"}, new String[] {"lsass.exe", "Local Security Authority Process"});
    private static final Map<String, String> SERVICE_IMAGE = Map.of("Spooler", "spoolsv.exe", "WinDefend", "MsMpEng.exe", "MpsSvc", "svchost.exe", "Dnscache",
            "svchost.exe", "wuauserv", "svchost.exe", "Dhcp", "svchost.exe");
    private static final List<Object[]> APP_IMAGES = List.of(
            new Object[] {Pattern.compile("microsoft 365|office", Pattern.CASE_INSENSITIVE), "OUTLOOK.EXE"},
            new Object[] {Pattern.compile("chrome", Pattern.CASE_INSENSITIVE), "chrome.exe"},
            new Object[] {Pattern.compile("edge", Pattern.CASE_INSENSITIVE), "msedge.exe"},
            new Object[] {Pattern.compile("teams", Pattern.CASE_INSENSITIVE), "ms-teams.exe"},
            new Object[] {Pattern.compile("acrobat|adobe reader", Pattern.CASE_INSENSITIVE), "Acrobat.exe"},
            new Object[] {Pattern.compile("creative cloud|adobe cc", Pattern.CASE_INSENSITIVE), "Creative Cloud.exe"},
            new Object[] {Pattern.compile("visio", Pattern.CASE_INSENSITIVE), "VISIO.EXE"},
            new Object[] {Pattern.compile("project", Pattern.CASE_INSENSITIVE), "WINPROJ.EXE"},
            new Object[] {Pattern.compile("zoom", Pattern.CASE_INSENSITIVE), "Zoom.exe"},
            new Object[] {Pattern.compile("7-zip", Pattern.CASE_INSENSITIVE), "7zFM.exe"},
            new Object[] {Pattern.compile("vpn|globalprotect|anyconnect", Pattern.CASE_INSENSITIVE), "vpnagent.exe"});

    public record ProcessRow(int pid, String name, String description, String kind, String service, long memoryMB, boolean critical) {
    }

    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;
    private final DeviceService devices;
    private final ShareAccessService access;
    private final DriveMapService drives;

    public WorkstationService(DeviceOps ops, Db db, SimAuditService audit, ApiJson json, DeviceService devices, ShareAccessService access, DriveMapService drives) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.json = json;
        this.devices = devices;
        this.access = access;
        this.drives = drives;
    }

    public static String imageForApp(String appName) {
        for (Object[] a : APP_IMAGES) if (((Pattern) a[0]).matcher(appName).find()) return (String) a[1];
        String s = appName.replaceAll("[^A-Za-z0-9]", "");
        s = s.substring(0, Math.min(16, s.length()));
        return (s.isEmpty() ? "app" : s) + ".exe";
    }

    private static Set0 ended(Device d) {
        return new Set0(Arrays.stream(d.getEndedProcesses().split(",", -1)).filter(x -> !x.isEmpty()).collect(Collectors.toCollection(LinkedHashSet::new)));
    }

    private record Set0(LinkedHashSet<String> names) {
    }

    public List<ProcessRow> listProcesses(String deviceId) {
        Device d = ops.device(deviceId);
        if (!"ONLINE".equals(d.getOnlineStatus())) return List.of();
        var services = db.list("from DeviceService s where s.environmentId = :env and s.deviceId = :d order by s.serviceName, s.id",
                io.mrta.simulator.domain.model.DeviceService.class, "d", deviceId);
        var apps = db.list("from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.status = 'SUCCEEDED' order by i.id", SoftwareInstallation.class,
                "d", deviceId);
        LinkedHashSet<String> ended = ended(d).names();
        List<ProcessRow> rows = new ArrayList<>();
        for (String[] c : CRITICAL) rows.add(row(d, c[0], c[1], "System", null, true));
        for (var svc : services) {
            if (!"Running".equals(svc.getStatus())) continue;
            String image = SERVICE_IMAGE.get(svc.getServiceName());
            boolean host = image == null || image.equals("svchost.exe");
            rows.add(row(d, image != null ? image : "svchost.exe", svc.getDisplayName() + (host ? " (svchost -s " + svc.getServiceName() + ")" : ""), "Service",
                    svc.getServiceName(), false));
        }
        if (!ended.contains("explorer.exe")) rows.add(row(d, "explorer.exe", "Windows Explorer", "App", null, false));
        for (var app : apps) {
            String image = imageForApp(app.getAppName());
            if (!ended.contains(image) && rows.stream().noneMatch(r -> r.name().equals(image))) rows.add(row(d, image, app.getAppName(), "App", null, false));
        }
        rows.sort((a, b) -> {
            int k = JsText.localeCompare(a.kind(), b.kind());
            return k != 0 ? k : JsText.localeCompare(a.name(), b.name());
        });
        return rows;
    }

    private static ProcessRow row(Device d, String name, String description, String kind, String service, boolean critical) {
        long h = HardwareCatalog.stableHash(d.getId() + ":" + name + ":" + (service != null ? service : ""));
        return new ProcessRow(name.equals("System") ? 4 : (int) (100 + (h % 9800) * 4), name, description, kind, service, critical ? 2 + h % 30 : 8 + h % 240, critical);
    }

    /** "End task" / Stop-Process / taskkill (by pid, or by name when pid is null). */
    public String endProcess(String deviceId, Integer pid, String name, SimActor actor) {
        Device device = ops.device(deviceId);
        LinkedHashSet<String> endedBefore = ended(device).names();
        List<ProcessRow> matches = listProcesses(deviceId).stream()
                .filter(p -> pid != null ? p.pid() == pid : p.name().equalsIgnoreCase(name == null ? "" : name)).toList();
        if (matches.isEmpty()) throw ApiException.status(400, "The process \"" + (pid != null ? pid : name) + "\" not found.");
        if (matches.stream().anyMatch(ProcessRow::critical)) {
            throw ApiException.status(400, "Access is denied. " + matches.get(0).name() + " is a critical system process; ending it would crash " + device.getHostname() + ".");
        }
        List<String> out = new ArrayList<>();
        for (ProcessRow p : matches) {
            if (p.service() != null) {
                devices.setServiceStatus(deviceId, p.service(), "Stopped", actor);
                ops.event(deviceId, "Error", "Service Control Manager", 7034, "The " + p.description().replaceAll(" \\(svchost.*\\)$", "") + " service terminated unexpectedly.");
                out.add("SUCCESS: The process \"" + p.name() + "\" with PID " + p.pid() + " has been terminated — the " + p.service() + " service is now stopped.");
            } else {
                LinkedHashSet<String> ended = new LinkedHashSet<>(endedBefore);
                ended.add(p.name());
                DeviceService.touch(device).setEndedProcesses(String.join(",", ended));
                out.add("SUCCESS: The process \"" + p.name() + "\" with PID " + p.pid() + " has been terminated.");
            }
        }
        audit.log(actor, "DEVICE_END_PROCESS", "Device", deviceId, device.getHostname() + ": ended "
                + matches.stream().map(p -> p.name() + " (" + p.pid() + ")").collect(Collectors.joining(", ")));
        return String.join("\n", out);
    }

    /** A JS number as JSON: integral values without a fraction. */
    static void num(ObjectNode o, String key, double v) {
        if (v == Math.rint(v) && Math.abs(v) < 1e15) o.put(key, (long) v);
        else o.put(key, v);
    }

    public ObjectNode listVolumes(String deviceId) {
        Device d = ops.device(deviceId);
        long apps = db.count("select count(i) from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d", "d", deviceId);
        Asset asset = db.first("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", deviceId).orElse(null);
        int storage = d.getStorageGB();
        double cSize = Math.round((storage - 0.85) * 10) / 10.0;
        double used = Math.min(cSize - 1, 38 + apps * 3.5 + HardwareCatalog.stableHash(d.getId()) % Math.max(1, Math.round(storage * 0.35)));
        ObjectNode out = json.object();
        out.set("disk", json.object().put("number", 0).put("sizeGB", storage).put("partitionStyle", "GPT")
                .put("model", (asset != null && asset.getManufacturer() != null ? asset.getManufacturer() : "NVMe") + " SSD " + storage + " GB"));
        ArrayNode vols = out.putArray("volumes");
        ObjectNode efi = vols.addObject();
        efi.putNull("letter");
        efi.put("label", "EFI System Partition").put("fileSystem", "FAT32").put("sizeGB", 0.1);
        efi.putNull("freeGB");
        efi.put("status", "Healthy (EFI System Partition)").put("bitlocker", "n/a");
        ObjectNode c = vols.addObject();
        c.put("letter", "C:").put("label", "Windows").put("fileSystem", "NTFS");
        num(c, "sizeGB", cSize);
        num(c, "freeGB", Math.round((cSize - used) * 10) / 10.0);
        c.put("status", "Healthy (Boot, Page File, Crash Dump, Basic Data Partition)").put("bitlocker", d.isEncryptionEnabled() ? "On" : "Off");
        ObjectNode rec = vols.addObject();
        rec.putNull("letter");
        rec.put("label", "Recovery").put("fileSystem", "NTFS").put("sizeGB", 0.75);
        rec.putNull("freeGB");
        rec.put("status", "Healthy (Recovery Partition)").put("bitlocker", "n/a");
        return out;
    }

    private ObjectNode shareEntry(String shareId, String name, String uncPath, String level, List<String> grantedVia, List<ShareAccessService.Denied> deniedBy) {
        ObjectNode e = json.object().put("shareId", shareId).put("name", name).put("uncPath", uncPath).put("access", level)
                .put("accessLabel", level == null ? null : ShareAccessService.ACCESS_LABEL.get(level));
        e.set("grantedVia", json.mapper().valueToTree(grantedVia));
        e.set("deniedBy", json.mapper().valueToTree(deniedBy));
        return e;
    }

    /** What the device's primary user sees in File Explorer, evaluated as that user from that computer. */
    public ObjectNode explorerView(String deviceId) {
        Device d = ops.device(deviceId);
        Employee user = d.getAssignedEmployeeId() == null ? null : db.find(Employee.class, d.getAssignedEmployeeId());
        boolean online = "ONLINE".equals(d.getOnlineStatus());
        List<ObjectNode> entries = new ArrayList<>();
        if (user != null && online && d.isDomainJoined()) {
            for (FileShare s : db.list("from FileShare s where s.environmentId = :env and s.enabled = true order by s.name, s.id", FileShare.class)) {
                if (drives.probePath(s.getUncPath(), user.getId(), d.getId()).share() == null) continue;
                var a = access.effectiveShareAccess(user.getId(), s.getId());
                entries.add(shareEntry(s.getId(), s.getName(), s.getUncPath(), a.level(), a.grantedVia(), a.deniedBy()));
            }
        }
        ArrayNode driveRows = json.arrayNode();
        if (user != null && d.isDomainJoined()) {
            for (var x : drives.drivesFor(user.getId(), d.getId(), true)) {
                ObjectNode r = json.object().put("letter", x.letter()).put("path", x.uncPath()).put("gpo", x.gpo() != null ? x.gpo() : "").put("source", x.source())
                        .put("status", x.status()).put("error", x.error()).put("detail", x.detail()).put("persistent", x.persistent()).put("credentialUser", x.credentialUser());
                if (x.shareId() == null) r.putNull("share");
                else r.set("share", entries.stream().filter(e -> x.shareId().equals(e.path("shareId").asString())).findFirst()
                        .map(e -> (tools.jackson.databind.JsonNode) e)
                        .orElseGet(() -> shareEntry(x.shareId(), x.shareName() != null ? x.shareName() : "", x.uncPath(), x.access(), List.of(), List.of())
                                .put("accessLabel", x.accessLabel())));
                driveRows.add(r);
            }
        }
        ObjectNode out = json.object().put("hostname", d.getHostname()).put("deviceId", d.getId());
        if (user == null) out.putNull("user");
        else out.set("user", json.object().put("id", user.getId()).put("displayName", user.getDisplayName()).put("username", user.getUsername()));
        out.put("online", online).put("domainJoined", d.isDomainJoined());
        out.put("policyAppliedAt", user == null || user.getGpoAppliedAt() == null ? null : JsonConfig.JS_ISO.format(user.getGpoAppliedAt()));
        ArrayNode shares = out.putArray("shares");
        entries.forEach(shares::add);
        out.set("drives", driveRows);
        out.put("note", !online ? d.getHostname() + " is offline — network locations are unavailable."
                : user == null ? "No primary user is signed in to this device."
                        : !d.isDomainJoined() ? d.getHostname() + " isn't joined to the domain, so domain shares and Group Policy drive maps are unavailable." : null);
        return out;
    }
}
