package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.JsText;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.DeviceIssue;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FirewallRule;
import io.mrta.simulator.domain.model.LocalUser;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Ports of firewallService.ts, localUserService.ts, remoteAccessService.ts, the System Tools half of
 * deviceIssueService.ts, systemIntegrityService.ts (sfc/DISM) and remoteAppService.ts.
 */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class DeviceToolsService {

    static final String CORPORATE_DNS = "10.10.1.10,10.10.1.11";
    static final List<String> CORE_RESOURCES = List.of("HQ-CORE-SW01", "HQ-EDGE-RTR01");
    static final Map<String, String> SITE_SWITCHES = Map.of("North Yard Operations Facility", "NorthYard-SW01", "South Maintenance Depot", "SouthDepot-SW01");
    public static final List<String> PRIVILEGED_GROUPS = List.of("Domain Admins", "IT-SystemAdmins");

    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;
    private final InfrastructureService infra;

    public DeviceToolsService(DeviceOps ops, Db db, SimAuditService audit, ApiJson json, InfrastructureService infra) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.json = json;
        this.infra = infra;
    }

    // ── firewall and local users ─────────────────────────────────────────────────

    /** PATCH /devices/[id]/firewall-rules/[ruleId]: the rule must belong to this device. */
    public ObjectNode setFirewallRuleEnabledById(String deviceId, String ruleId, boolean enabled, SimActor actor) {
        FirewallRule r = db.find(FirewallRule.class, ruleId);
        if (r == null || !r.getDeviceId().equals(deviceId)) throw ApiException.status(404, "Firewall rule not found on this device");
        return setFirewallRuleEnabled(deviceId, r.getName(), enabled, actor);
    }

    public ObjectNode setFirewallRuleEnabled(String deviceId, String name, boolean enabled, SimActor actor) {
        FirewallRule rule = db.first("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.name = :n", FirewallRule.class, "d", deviceId, "n", name)
                .orElseThrow(() -> ApiException.status(400, "Firewall rule '" + name + "' not found on this device."));
        rule.setEnabled(enabled).setUpdatedAt(Instant.now());
        audit.log(actor, enabled ? "FIREWALL_RULE_ENABLE" : "FIREWALL_RULE_DISABLE", "FirewallRule", rule.getId(),
                name + " on device " + deviceId + " " + (enabled ? "enabled" : "disabled"));
        db.flush();
        return json.row(rule);
    }

    /** firewallService.createFirewallRule (New-NetFirewallRule). */
    public FirewallRule createFirewallRule(String deviceId, String name, String direction, String action, String protocol, String localPort, SimActor actor) {
        if (db.first("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.name = :n", FirewallRule.class, "d", deviceId, "n", name).isPresent()) {
            throw ApiException.status(400, "A firewall rule named '" + name + "' already exists on this device.");
        }
        FirewallRule rule = db.persist(new FirewallRule(Db.env(), io.mrta.simulator.common.ids.Ids.newId()).setDeviceId(deviceId).setName(name).setDirection(direction)
                .setAction(action).setProtocol(protocol).setLocalPort(localPort));
        db.flush();
        audit.log(actor, "FIREWALL_RULE_CREATE", "FirewallRule", rule.getId(), name + " created on device " + deviceId + " (" + direction + " " + action + " " + protocol + " "
                + (localPort != null ? localPort : "Any") + ")");
        return rule;
    }

    private LocalUser localUser(String deviceId, String username) {
        return db.first("from LocalUser u where u.environmentId = :env and u.deviceId = :d and u.username = :n", LocalUser.class, "d", deviceId, "n", username)
                .orElseThrow(() -> ApiException.status(400, "Local user '" + username + "' not found on this device."));
    }

    public ObjectNode setLocalUserEnabled(String deviceId, String username, boolean enabled, SimActor actor) {
        LocalUser u = localUser(deviceId, username).setEnabled(enabled).setUpdatedAt(Instant.now());
        audit.log(actor, enabled ? "LOCAL_USER_ENABLE" : "LOCAL_USER_DISABLE", "LocalUser", u.getId(), username + " on device " + deviceId + " " + (enabled ? "enabled" : "disabled"));
        db.flush();
        return json.row(u);
    }

    public ObjectNode setLocalAdmin(String deviceId, String username, boolean isLocalAdmin, SimActor actor) {
        LocalUser u = localUser(deviceId, username).setIsLocalAdmin(isLocalAdmin).setUpdatedAt(Instant.now());
        audit.log(actor, isLocalAdmin ? "LOCAL_USER_ADD_ADMIN" : "LOCAL_USER_REMOVE_ADMIN", "LocalUser", u.getId(),
                username + " on device " + deviceId + " " + (isLocalAdmin ? "added to" : "removed from") + " Administrators");
        db.flush();
        return json.row(u);
    }

    // ── remote access ────────────────────────────────────────────────────────────

    public record RemoteAccess(boolean ok, String code, String message, String deviceId, String hostname, String mode, List<String> warnings, boolean outOfBandAvailable) {
    }

    private String authorizationProblem(Device device, SimActor operator) {
        if (operator.isAdmin()) return null;
        if ("WINDOWS_SERVER".equals(device.getDeviceType())) {
            return "Your account doesn't have permission to sign in to " + device.getHostname() + ". Servers accept remote connections from administrators only.";
        }
        if (device.getAssignedEmployeeId() == null) return null;
        var privileged = db.first("select g.name from GroupMembership m, SecurityGroup g where m.environmentId = :env and g.environmentId = :env and g.id = m.groupId"
                + " and m.employeeId = :e and g.name in :names order by m.id", String.class, "e", device.getAssignedEmployeeId(), "names", PRIVILEGED_GROUPS);
        if (privileged.isEmpty()) return null;
        if (db.count("select count(t) from Ticket t where t.environmentId = :env and t.affectedDeviceId = :d and t.archived = false and t.status not in ('RESOLVED', 'CLOSED')",
                "d", device.getId()) > 0) return null;
        return "Your account doesn't have permission to sign in to " + device.getHostname() + ". Its primary user is in " + privileged.get()
                + ", so technicians need an open ticket for this computer, or an administrator can connect instead.";
    }

    public RemoteAccess evaluateRemoteAccess(String deviceId, SimActor operator, String mode) {
        Device device = db.find(Device.class, deviceId);
        String host = device == null ? null : device.getHostname();
        if (device == null) return new RemoteAccess(false, "NOT_FOUND", "That computer no longer exists in the directory.", deviceId, null, mode, List.of(), false);
        java.util.function.BiFunction<String, String, RemoteAccess> fail = (code, message) -> new RemoteAccess(false, code, message, deviceId, host, mode, List.of(), false);
        if (device.isRetired()) return fail.apply("UNSUPPORTED", "This device is retired, so it no longer accepts remote connections.");
        if (!device.getDeviceType().startsWith("WINDOWS_")) {
            return fail.apply("UNSUPPORTED", "Remote Desktop needs a Windows computer. This device is a " + device.getDeviceType().toLowerCase(Locale.ROOT)
                    + ", which has no compatible remote desktop environment.");
        }
        String denied = authorizationProblem(device, operator);
        if (denied != null) return fail.apply("UNAUTHORIZED", denied);
        Employee user = device.getAssignedEmployeeId() == null ? null : db.find(Employee.class, device.getAssignedEmployeeId());
        String sw = SITE_SWITCHES.get(user == null || user.getOfficeLocation() == null ? "" : user.getOfficeLocation());
        List<String> names = new ArrayList<>(CORE_RESOURCES);
        if (sw != null) names.add(sw);
        List<NetworkResource> path = db.list("from NetworkResource r where r.environmentId = :env and r.name in :n order by r.name", NetworkResource.class, "n", names);
        var down = path.stream().filter(r -> "Offline".equals(r.getStatus())).findFirst();
        if (down.isPresent()) {
            return fail.apply("NETWORK_PATH", "Remote Desktop can't reach " + host + ": " + down.get().getName() + " on the network path is offline. Check Network Administration.");
        }
        List<DeviceDriver> nics = db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.deviceClass = 'Net' order by d.instanceId, d.id",
                DeviceDriver.class, "d", deviceId);
        boolean blocked = db.count("select count(r) from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.enabled = true and r.direction = 'Inbound'"
                + " and r.localPort = '3389' and r.action = 'Block'", "d", deviceId) > 0;
        String code = null;
        String message = null;
        boolean oob = false;
        if (!"ONLINE".equals(device.getOnlineStatus())) {
            code = "OFFLINE";
            message = device.isEthernetEnabled() || device.isWifiEnabled()
                    ? "Remote Desktop can't connect to " + host + ": the computer is " + device.getOnlineStatus().toLowerCase(Locale.ROOT) + " and not responding. It may be turned off."
                    : "Remote Desktop can't connect to " + host + ": the computer is offline because both its Ethernet and Wi-Fi adapters are disabled.";
            oob = !ops.workingAdapter(device, nics);
        } else if (!device.isRemoteDesktopEnabled()) {
            code = "RDP_DISABLED";
            message = "Remote Desktop is turned off on " + host + ". Turn it on from Intune's device details, or with the out-of-band console.";
            oob = true;
        } else if (blocked) {
            code = "FIREWALL_BLOCKED";
            message = host + " is reachable, but an inbound firewall rule is blocking Remote Desktop on port 3389.";
            oob = true;
        }
        if (code != null && "rdp".equals(mode)) return new RemoteAccess(false, code, message, deviceId, host, mode, List.of(), oob);
        if (code != null && !oob) return fail.apply(code, message);
        List<String> warnings = new ArrayList<>();
        if (!CORPORATE_DNS.equals(device.getDnsServers())) {
            warnings.add(host + " is using non-corporate DNS servers (" + device.getDnsServers().replace(",", ", ") + "), so it can't resolve internal names.");
        }
        if (!device.isDomainJoined()) warnings.add(host + " isn't joined to the domain. You're signed in with its local administrator account.");
        path.stream().filter(r -> "Degraded".equals(r.getStatus())).findFirst()
                .ifPresent(r -> warnings.add(r.getName() + " on the network path is degraded, so this session may be slow."));
        return new RemoteAccess(true, "OK", "Connected to " + host + ".", deviceId, host, mode, warnings, false);
    }

    public RemoteAccess connectRemoteSession(String deviceId, SimActor actor, String mode) {
        RemoteAccess r = evaluateRemoteAccess(deviceId, actor, mode);
        String how = "oob".equals(mode) ? "Out-of-band console" : "Remote Desktop";
        audit.log(actor, r.ok() ? "REMOTE_SESSION_CONNECT" : "REMOTE_SESSION_DENIED", "Device", deviceId, r.ok() ? how + " session opened to " + r.hostname()
                : how + " connection to " + (r.hostname() != null ? r.hostname() : deviceId) + " refused (" + r.code() + "): " + r.message(), r.ok(), null);
        return r;
    }

    public void disconnectRemoteSession(String deviceId, SimActor actor, String mode) {
        Device d = db.find(Device.class, deviceId);
        audit.log(actor, "REMOTE_SESSION_DISCONNECT", "Device", deviceId, ("oob".equals(mode) ? "Out-of-band console" : "Remote Desktop") + " session to "
                + (d != null ? d.getHostname() : deviceId) + " closed");
    }

    // ── System Tools ─────────────────────────────────────────────────────────────

    public List<DeviceIssue> activeIssues(String deviceId) {
        return db.list("from DeviceIssue i where i.environmentId = :env and i.deviceId = :d and i.clearedAt is null order by i.createdAt desc, i.id", DeviceIssue.class,
                "d", deviceId);
    }

    private JsonNode issueKind(String kind) {
        JsonNode k = ops.cat().path("deviceIssues").path("kinds").get(kind);
        return k == null || k.isNull() ? null : k;
    }

    public ObjectNode getSystemTools(String deviceId) {
        ObjectNode out = json.object();
        ArrayNode problems = out.putArray("problems");
        for (DeviceIssue i : activeIssues(deviceId)) {
            JsonNode k = issueKind(i.getKind());
            problems.addObject().put("id", i.getId()).put("kind", i.getKind()).put("symptom", k != null ? k.path("symptom").asString() : i.getKind())
                    .put("source", k != null ? k.path("source").asString() : "").put("event", k != null ? k.path("event").asString() : "")
                    .put("since", JsonConfig.JS_ISO.format(i.getCreatedAt()));
        }
        ArrayNode opsOut = out.putArray("operations");
        for (JsonNode o : ops.cat().path("deviceIssues").path("maintenanceOps")) {
            opsOut.addObject().put("id", o.path("id").asString()).put("label", o.path("label").asString()).put("description", o.path("description").asString())
                    .put("group", o.path("group").asString());
        }
        return out;
    }

    public record Maintenance(String message, boolean repaired) {
    }

    public Maintenance runMaintenance(String deviceId, String opId, SimActor actor) {
        JsonNode op = null;
        for (JsonNode o : ops.cat().path("deviceIssues").path("maintenanceOps")) if (o.path("id").asString().equals(opId)) op = o;
        if (op == null) throw ApiException.status(400, "Unknown maintenance operation.");
        Device device = ops.device(deviceId);
        String label = op.path("label").asString();
        if (op.path("needsNetwork").asBoolean(false) && !"ONLINE".equals(device.getOnlineStatus())) {
            throw ApiException.status(400, label + " needs a network connection, and " + device.getHostname() + " is offline.");
        }
        Set<String> kinds = new LinkedHashSet<>();
        ops.cat().path("deviceIssues").path("kinds").properties().forEach(e -> {
            if (opId.equals(e.getValue().path("op").asString(null))) kinds.add(e.getKey());
        });
        Instant now = Instant.now();
        int count = 0;
        for (DeviceIssue i : activeIssues(deviceId)) {
            if (kinds.contains(i.getKind())) {
                i.setClearedAt(now).setClearedBy(actor.displayName());
                count++;
            }
        }
        ops.event(deviceId, "Information", "Maintenance", 1000, label + " ran on " + device.getHostname() + " (" + actor.displayName() + "). "
                + (count > 0 ? "A problem was repaired." : "Nothing needed repairing."));
        audit.log(actor, "DEVICE_MAINTENANCE", "Device", deviceId, device.getHostname() + ": " + label + " — " + (count > 0 ? "repaired a fault" : "no change"));
        return new Maintenance(count > 0 ? label + " completed on " + device.getHostname() + ". The problem it targets is gone."
                : label + " completed on " + device.getHostname() + ". It found nothing to repair, so this isn't what's wrong.", count > 0);
    }

    // ── sfc / DISM ───────────────────────────────────────────────────────────────

    public String runSfc(String deviceId, String mode, SimActor actor) {
        Device d = ops.device(deviceId);
        String head = "Beginning system scan.  This process will take some time.\n\nBeginning verification phase of system scan.\nVerification 100% complete.\n";
        String result;
        if (!d.isSystemFilesCorrupt()) {
            result = "Windows Resource Protection did not find any integrity violations.";
        } else if ("verifyonly".equals(mode)) {
            result = "Windows Resource Protection found integrity violations. Details are included in the CBS.Log windir\\Logs\\CBS\\CBS.log.";
        } else if (d.isComponentStoreCorrupt()) {
            result = "Windows Resource Protection found corrupt files but was unable to fix some of them.\nFor online repairs, details are included in the CBS log file located at windir\\Logs\\CBS\\CBS.log.\n(The component store the repairs come from is itself corrupt — repair it with DISM /Online /Cleanup-Image /RestoreHealth, then run sfc /scannow again.)";
            ops.event(deviceId, "Error", "Wininit", 1001, "Windows Resource Protection found corrupt files but was unable to fix some of them.");
        } else {
            DeviceService.touch(d).setSystemFilesCorrupt(false);
            result = "Windows Resource Protection found corrupt files and successfully repaired them.\nFor online repairs, details are included in the CBS log file located at windir\\Logs\\CBS\\CBS.log.";
            ops.event(deviceId, "Information", "Wininit", 1001, "Windows Resource Protection found corrupt files and successfully repaired them.");
        }
        audit.log(actor, "DEVICE_SFC", "Device", deviceId, d.getHostname() + ": sfc /" + mode + " — " + result.split("\n", -1)[0]);
        return head + "\n" + result;
    }

    public String runDism(String deviceId, String op, SimActor actor) {
        Device d = ops.device(deviceId);
        String head = "Deployment Image Servicing and Management tool\nVersion: 10.0.22621.2792\n\nImage Version: 10.0.22631.4317\n\n[==========================100.0%==========================]\n";
        String result;
        if ("checkhealth".equals(op) || "scanhealth".equals(op)) {
            result = d.isComponentStoreCorrupt() ? "The component store is repairable.\nThe operation completed successfully."
                    : "No component store corruption detected.\nThe operation completed successfully.";
        } else if (!d.isComponentStoreCorrupt()) {
            result = "The restore operation completed successfully.\nThe operation completed successfully.";
        } else if (!"ONLINE".equals(d.getOnlineStatus())) {
            result = "Error: 0x800f081f\n\nThe source files could not be found.\nUse the \"Source\" option to specify the location of the files that are required to restore the feature. (DISM downloads repair files from Windows Update; the device has no network connection.)";
            audit.log(actor, "DEVICE_DISM", "Device", deviceId, d.getHostname() + ": RestoreHealth failed — offline (0x800f081f)", false, null);
            return head + "\n" + result;
        } else {
            DeviceService.touch(d).setComponentStoreCorrupt(false);
            ops.event(deviceId, "Information", "Servicing", 4, "Component store corruption was repaired.");
            result = "The restore operation completed successfully.\nThe component store corruption was repaired.\nThe operation completed successfully.";
        }
        audit.log(actor, "DEVICE_DISM", "Device", deviceId, d.getHostname() + ": DISM /" + op + " — " + result.split("\n", -1)[0]);
        return head + "\n" + result;
    }

    // ── remote apps ──────────────────────────────────────────────────────────────

    private static String slug(String s) {
        return s.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-").replaceAll("^-|-$", "");
    }

    private List<JsonNode> shortcutsForInstall(String appName) {
        JsonNode list = ops.cat().path("remoteApps").path("softwareShortcuts").get(appName);
        if (list != null && list.isArray()) {
            List<JsonNode> out = new ArrayList<>();
            list.forEach(out::add);
            return out;
        }
        return List.of(json.object().put("key", "sw-" + slug(appName)).put("title", appName).put("iconKey", "application").put("keywords", appName.toLowerCase(Locale.ROOT)));
    }

    public ArrayNode listRemoteApps(String deviceId) {
        Device d = ops.device(deviceId);
        ArrayNode out = json.arrayNode();
        if (!d.getOperatingSystem().toLowerCase(Locale.ROOT).contains("windows")) return out;
        LinkedHashSet<String> installed = new LinkedHashSet<>(db.list("select i.appName from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d"
                + " and i.status = 'SUCCEEDED' order by i.id", String.class, "d", deviceId));
        List<ObjectNode> tools = new ArrayList<>();
        for (JsonNode a : ops.cat().path("remoteApps").path("tools")) {
            tools.add(json.object().put("id", a.path("id").asString()).put("title", a.path("title").asString()).put("iconKey", "remote:" + a.path("id").asString())
                    .put("keywords", a.path("keywords").asString()).put("kind", "tool"));
        }
        List<ObjectNode> software = new ArrayList<>();
        for (JsonNode s : ops.cat().path("remoteApps").path("windowsShortcuts")) {
            software.add(json.object().put("id", "app:" + s.path("key").asString()).put("title", s.path("title").asString()).put("iconKey", s.path("iconKey").asString())
                    .put("keywords", s.path("keywords").asString()).put("kind", "software").put("product", "Windows"));
        }
        for (String name : installed) {
            for (JsonNode s : shortcutsForInstall(name)) {
                software.add(json.object().put("id", "app:" + s.path("key").asString()).put("title", s.path("title").asString()).put("iconKey", s.path("iconKey").asString())
                        .put("keywords", s.path("keywords").asString() + " " + name.toLowerCase(Locale.ROOT)).put("kind", "software").put("product", name));
            }
        }
        software.sort((a, b) -> JsText.localeCompare(a.path("title").asString(), b.path("title").asString()));
        Set<String> seen = new java.util.HashSet<>();
        for (ObjectNode a : tools) if (seen.add(a.path("id").asString())) out.add(a);
        for (ObjectNode a : software) if (seen.add(a.path("id").asString())) out.add(a);
        return out;
    }

    private static List<String> strings(JsonNode n) {
        List<String> out = new ArrayList<>();
        if (n != null) n.forEach(x -> out.add(x.asString()));
        return out;
    }

    public ObjectNode launchRemoteApp(String deviceId, String key) {
        Device d = ops.device(deviceId);
        List<SoftwareInstallation> installed = db.list("from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.status = 'SUCCEEDED' order by i.id",
                SoftwareInstallation.class, "d", deviceId);
        JsonNode shortcut = null;
        String product = null;
        for (JsonNode s : ops.cat().path("remoteApps").path("windowsShortcuts")) {
            if (s.path("key").asString().equals(key)) {
                shortcut = s;
                product = "Windows";
            }
        }
        if (shortcut == null) {
            outer:
            for (SoftwareInstallation i : installed) {
                for (JsonNode s : shortcutsForInstall(i.getAppName())) {
                    if (s.path("key").asString().equals(key)) {
                        shortcut = s;
                        product = i.getAppName();
                        break outer;
                    }
                }
            }
        }
        if (shortcut == null) throw ApiException.status(400, "That application isn't installed on " + d.getHostname() + ".");
        final String prod = product;
        String version = "Windows".equals(prod) ? null : installed.stream().filter(a -> a.getAppName().equals(prod)).map(SoftwareInstallation::getVersion).findFirst().orElse(null);
        List<String> issues = activeIssues(deviceId).stream().map(DeviceIssue::getKind).toList();
        var outage = infra.outageState();
        boolean online = "ONLINE".equals(d.getOnlineStatus());
        Employee user = d.getAssignedEmployeeId() == null ? null : db.find(Employee.class, d.getAssignedEmployeeId());
        String signedInAs = user == null ? null : user.getEmail();
        List<String> failsOn = strings(shortcut.get("failsOn"));
        List<String> degradedBy = strings(shortcut.get("degradedBy"));
        java.util.function.Function<String, String> eventOf = k -> {
            JsonNode ik = issueKind(k);
            return ik != null && ik.hasNonNull("event") ? ik.path("event").asString() : k;
        };
        List<String> failures = issues.stream().filter(failsOn::contains).map(eventOf).toList();
        List<String> warnings = new ArrayList<>(issues.stream().filter(degradedBy::contains).map(eventOf).toList());
        String title = shortcut.path("title").asString();
        boolean needsNetwork = shortcut.path("needsNetwork").asBoolean(false);
        if (needsNetwork && !online) warnings.add(title + " can't connect: this computer has no working network connection.");
        if ("outlook".equals(key) && online && outage.exchangeDown()) warnings.add("Disconnected: Outlook is trying to connect to Microsoft Exchange. New mail isn't arriving.");
        if ("outlook".equals(key) && online && outage.dnsDown()) warnings.add("Outlook can't find the mail server: name resolution is failing.");
        String state = !failures.isEmpty() ? "FAILED" : !warnings.isEmpty() ? "DEGRADED" : "RUNNING";
        String ok = title + " started normally" + (signedInAs != null && needsNetwork ? " and is signed in as " + signedInAs : "") + ".";
        ObjectNode out = json.object().put("key", key).put("title", title).put("product", prod).put("version", version).put("state", state);
        out.set("messages", json.mapper().valueToTree(!failures.isEmpty() ? failures : !warnings.isEmpty() ? warnings : List.of(ok)));
        out.put("signedInAs", signedInAs);
        return out;
    }
}
