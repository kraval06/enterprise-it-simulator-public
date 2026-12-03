package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/devices/** for the ported consoles (Intune actions, network, services, software, drivers, registry, Windows Update). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/devices")
class DeviceController {

    static final List<String> VALID_ACTIONS = List.of("sync", "restart", "rename", "retire", "wipe", "reset-passcode", "rotate-bitlocker", "enable-bitlocker", "join-domain",
            "remove-domain", "enable-remote-desktop", "enroll", "set-primary-user");

    private final DeviceService devices;
    private final DeviceQueryService queries;
    private final DriverService drivers;
    private final RegistryService registry;
    private final WindowsUpdateService updates;
    private final SimSessionService sessions;
    private final WorkstationService workstation;
    private final DeviceSettingsService settings;
    private final DeviceToolsService tools;
    private final HardwareService hardware;
    private final io.mrta.simulator.shares.ExplorerService explorer;
    private final double syncFailureProbability;
    private final long syncMinMs;
    private final long syncMaxMs;
    private final double deployFailureProbability;

    DeviceController(DeviceService devices, DeviceQueryService queries, DriverService drivers, RegistryService registry, WindowsUpdateService updates,
            SimSessionService sessions, WorkstationService workstation, DeviceSettingsService settings, DeviceToolsService tools, HardwareService hardware, io.mrta.simulator.shares.ExplorerService explorer, @Value("${mrta.sim.sync-failure-probability:0.08}") double syncFailureProbability,
            @Value("${mrta.sim.sync-latency-min-ms:500}") long syncMinMs, @Value("${mrta.sim.sync-latency-max-ms:1600}") long syncMaxMs,
            @Value("${mrta.sim.deploy-failure-probability:0.12}") double deployFailureProbability) {
        this.devices = devices;
        this.queries = queries;
        this.drivers = drivers;
        this.registry = registry;
        this.updates = updates;
        this.sessions = sessions;
        this.workstation = workstation;
        this.settings = settings;
        this.tools = tools;
        this.hardware = hardware;
        this.explorer = explorer;
        this.syncFailureProbability = syncFailureProbability;
        this.syncMinMs = syncMinMs;
        this.syncMaxMs = syncMaxMs;
        this.deployFailureProbability = deployFailureProbability;
    }

    private static Map<String, Object> body(Map<String, Object> b) {
        return b == null ? Map.of() : b;
    }

    private static ApiException bad(String m) {
        return ApiException.status(400, m);
    }

    private static boolean truthy(Object o) {
        return o != null && !Boolean.FALSE.equals(o) && !"".equals(o) && !(o instanceof Number n && n.doubleValue() == 0);
    }

    private static void sleep(long min, long max) throws InterruptedException {
        Thread.sleep(min + (long) (ThreadLocalRandom.current().nextDouble() * (max - min)));
    }

    private static Map<String, Object> m(Object... kv) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) out.put((String) kv[i], kv[i + 1]);
        return out;
    }

    @GetMapping
    Map<String, Object> list(SimActor actor, @RequestParam(required = false) String q, @RequestParam(required = false) String organizationalUnitId,
            @RequestParam(required = false) String complianceStatus, @RequestParam(required = false) String includeRetired) {
        String query = q == null ? null : q.strip();
        return m("devices", queries.list(query == null || query.isEmpty() ? null : query, organizationalUnitId, complianceStatus, "true".equals(includeRetired)));
    }

    @PostMapping
    ResponseEntity<Map<String, Object>> create(SimActor actor, @RequestBody(required = false) Map<String, Object> b) {
        sessions.requireAdmin(actor, "create device");
        Map<String, Object> x = body(b);
        if (!truthy(x.get("hostname")) || !truthy(x.get("deviceType"))) throw bad("hostname and deviceType are required");
        var device = devices.createDevice(String.valueOf(x.get("hostname")), String.valueOf(x.get("deviceType")), str(x.get("organizationalUnitId")),
                str(x.get("assignedEmployeeId")), str(x.get("ipAddress")), actor);
        return ResponseEntity.status(HttpStatus.CREATED).body(m("device", device));
    }

    private static String str(Object o) {
        return o == null ? null : o.toString();
    }

    @GetMapping("/{id}")
    Map<String, Object> detail(SimActor actor, @PathVariable String id) {
        var d = queries.detail(id);
        if (d == null) throw ApiException.notFound("Device");
        return m("device", d);
    }

    @DeleteMapping("/{id}")
    Map<String, Object> delete(SimActor actor, @PathVariable String id) {
        sessions.requireAdmin(actor, "delete device");
        devices.deleteDevice(id, actor);
        return m("ok", true);
    }

    @PostMapping("/{id}/actions")
    Map<String, Object> action(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) throws InterruptedException {
        Map<String, Object> x = body(b);
        Object action = x.get("action");
        if (!(action instanceof String a) || !VALID_ACTIONS.contains(a)) throw bad("action must be one of: " + String.join(", ", VALID_ACTIONS));
        return switch (a) {
            case "enroll" -> m("device", devices.enrollInIntune(id, actor));
            case "set-primary-user" -> m("device", devices.setPrimaryUser(id, str(x.get("employeeId")), actor));
            case "sync" -> {
                sleep(syncMinMs, syncMaxMs);
                if (ThreadLocalRandom.current().nextDouble() < syncFailureProbability) {
                    devices.logFailedSync(id, actor);
                    throw ApiException.status(502, "Device check-in failed: no response from the endpoint. It may be offline or asleep — try again.");
                }
                var s = devices.syncDevice(id, actor);
                yield m("device", s.device(), "checks", s.checks());
            }
            case "restart" -> m("device", devices.restartDevice(id, actor));
            case "rename" -> {
                if (!truthy(x.get("hostname"))) throw bad("hostname is required");
                yield m("device", devices.renameDevice(id, String.valueOf(x.get("hostname")), actor));
            }
            case "retire" -> m("device", devices.retireDevice(id, actor));
            case "wipe" -> m("device", devices.wipeDevice(id, actor));
            case "reset-passcode" -> m("newPasscode", devices.resetDevicePasscode(id, actor));
            case "rotate-bitlocker" -> m("device", devices.rotateBitlockerKey(id, actor));
            case "enable-bitlocker" -> m("device", devices.enableBitlocker(id, actor));
            case "join-domain" -> m("device", devices.setDomainJoined(id, true, actor));
            case "remove-domain" -> m("device", devices.setDomainJoined(id, false, actor));
            case "enable-remote-desktop" -> m("device", devices.setRemoteDesktopEnabled(id, true, actor));
            default -> throw bad("Action failed");
        };
    }

    @PatchMapping("/{id}/network")
    Map<String, Object> network(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        Object device = null;
        if (x.containsKey("dnsServers")) device = devices.setDnsServers(id, str(x.get("dnsServers")), actor);
        if (x.containsKey("ethernetEnabled") || x.containsKey("wifiEnabled")) {
            device = devices.setNetworkAdapter(id, x.get("ethernetEnabled") instanceof Boolean e ? e : null, x.get("wifiEnabled") instanceof Boolean w ? w : null, actor);
        }
        Object mode = x.get("ipMode");
        if ("dhcp".equals(mode) || "static".equals(mode)) {
            device = devices.setIpConfiguration(id, (String) mode, x.get("ipAddress") == null ? "" : String.valueOf(x.get("ipAddress")), actor);
        }
        if (device == null) throw bad("No recognized network fields provided");
        return m("device", device);
    }

    @PatchMapping("/{id}/services/{serviceName}")
    Map<String, Object> service(SimActor actor, @PathVariable String id, @PathVariable String serviceName, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        Object status = x.get("status");
        Object startType = x.get("startType");
        if (status == null && startType == null) throw bad("status or startType is required");
        if (status != null && !"Running".equals(status) && !"Stopped".equals(status)) throw bad("status must be \"Running\" or \"Stopped\"");
        if (startType != null && !List.of("Automatic", "Manual", "Disabled").contains(startType)) throw bad("startType must be \"Automatic\", \"Manual\" or \"Disabled\"");
        Object service = startType != null ? devices.setServiceStartType(id, serviceName, (String) startType, actor) : null;
        if (status != null) service = devices.setServiceStatus(id, serviceName, (String) status, actor);
        return m("service", service);
    }

    @PostMapping("/{id}/software")
    Map<String, Object> deploy(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) throws InterruptedException {
        Object appName = body(b).get("appName");
        if (!(appName instanceof String name) || name.isEmpty()) throw bad("appName is required");
        sleep(800, 2200);
        boolean failed = ThreadLocalRandom.current().nextDouble() < deployFailureProbability;
        return m("installation", devices.deployApp(id, name.strip(), null, failed ? "FAILED" : "SUCCEEDED", null, actor));
    }

    @DeleteMapping("/{id}/software/{installId}")
    Map<String, Object> uninstall(SimActor actor, @PathVariable String id, @PathVariable String installId) {
        devices.uninstallApp(installId, actor);
        return m("ok", true);
    }

    @GetMapping("/{id}/drivers")
    Map<String, Object> drivers(SimActor actor, @PathVariable String id, @RequestParam(required = false) String packagesFor) {
        if (packagesFor != null) return m("packages", drivers.listDriverPackages(id, packagesFor));
        return m("drivers", drivers.listDrivers(id));
    }

    @PostMapping("/{id}/drivers")
    Map<String, Object> driverAction(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        Object action = x.get("action");
        if (!"scan".equals(action) && !(x.get("driverId") instanceof String)) throw bad("driverId is required");
        String driverId = (String) x.get("driverId");
        String message = switch (String.valueOf(action)) {
            case "rollback" -> drivers.rollBackDriver(id, driverId, actor);
            case "update" -> drivers.updateDriver(id, driverId, actor);
            case "enable", "disable" -> drivers.setDriverEnabled(id, driverId, "enable".equals(action), actor);
            case "uninstall" -> drivers.uninstallDevice(id, driverId, Boolean.TRUE.equals(x.get("removeDriver")), actor);
            case "scan" -> drivers.scanForHardwareChanges(id, actor);
            case "restart-device" -> drivers.restartPnpDevice(id, driverId, actor);
            case "install" -> drivers.installDriverPackage(id, driverId, x.get("packageId") == null ? "" : String.valueOf(x.get("packageId")), actor);
            default -> throw bad("Unknown action");
        };
        return m("message", message, "drivers", drivers.listDrivers(id));
    }

    @GetMapping("/{id}/registry")
    Object readKey(SimActor actor, @PathVariable String id, @RequestParam(required = false) String path) {
        return registry.readKey(id, path == null ? "HKLM" : path);
    }

    @PutMapping("/{id}/registry")
    Object setValue(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        if (!(x.get("path") instanceof String p) || !(x.get("name") instanceof String n) || !(x.get("type") instanceof String t) || !(x.get("data") instanceof String d)) {
            throw bad("path, name, type and data are required");
        }
        return registry.setRegistryValue(id, p, n, t, d, actor);
    }

    @DeleteMapping("/{id}/registry")
    Object deleteValue(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        if (!(x.get("path") instanceof String p) || !(x.get("name") instanceof String n)) throw bad("path and name are required");
        return registry.deleteRegistryValue(id, p, n, actor);
    }

    @GetMapping("/{id}/updates")
    Map<String, Object> updates(SimActor actor, @PathVariable String id) {
        return m("updates", updates.getUpdateState(id));
    }

    /** Legacy answers every Windows Update failure with 409. */
    @PostMapping("/{id}/updates")
    Map<String, Object> updateAction(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        Object action = x.get("action");
        try {
            return switch (String.valueOf(action)) {
                case "check" -> m("updates", updates.checkForUpdates(id, actor));
                case "install" -> m("updates", updates.installUpdates(id, x.get("kbs") instanceof List<?> l ? l.stream().map(String::valueOf).toList() : null, actor));
                case "pause" -> {
                    Object raw = x.get("days") == null ? 7 : x.get("days");
                    double days = raw instanceof Number n ? n.doubleValue() : parse(String.valueOf(raw));
                    if (!List.of(7.0, 14.0, 21.0, 28.0, 35.0).contains(days)) throw bad("days must be 7, 14, 21, 28 or 35");
                    yield m("updates", updates.setUpdatesPaused(id, (int) days, actor));
                }
                case "resume" -> m("updates", updates.setUpdatesPaused(id, null, actor));
                default -> throw bad("action must be one of: check, install, pause, resume");
            };
        } catch (ApiException e) {
            if (e.getMessage().startsWith("days must") || e.getMessage().startsWith("action must")) throw e;
            throw ApiException.status(409, e.getMessage());
        }
    }

    @GetMapping("/{id}/settings")
    Map<String, Object> settings(SimActor actor, @PathVariable String id) {
        return m("settings", settings.getDeviceSettings(id));
    }

    @PatchMapping("/{id}/settings")
    Map<String, Object> applySetting(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        return m("settings", settings.applyDeviceSetting(id, body(b), actor));
    }

    @GetMapping("/{id}/processes")
    Map<String, Object> processes(SimActor actor, @PathVariable String id) {
        return m("processes", workstation.listProcesses(id));
    }

    /** Task Manager "End task": { pid }. */
    @PostMapping("/{id}/processes")
    Map<String, Object> endTask(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        if (!(body(b).get("pid") instanceof Number pid)) throw bad("pid (number) is required");
        if (pid.doubleValue() != Math.rint(pid.doubleValue())) throw ApiException.status(400, "The process \"" + pid + "\" not found.");
        return m("message", workstation.endProcess(id, pid.intValue(), null, actor));
    }

    @GetMapping("/{id}/volumes")
    Object volumes(SimActor actor, @PathVariable String id) {
        return workstation.listVolumes(id);
    }

    @GetMapping("/{id}/explorer")
    Object explorer(SimActor actor, @PathVariable String id) {
        return workstation.explorerView(id);
    }

    @PatchMapping("/{id}/firewall-rules/{ruleId}")
    Map<String, Object> firewallRule(SimActor actor, @PathVariable String id, @PathVariable String ruleId, @RequestBody(required = false) Map<String, Object> b) {
        if (!(body(b).get("enabled") instanceof Boolean enabled)) throw bad("enabled must be a boolean");
        return m("rule", tools.setFirewallRuleEnabledById(id, ruleId, enabled, actor));
    }

    /** Settings > Accounts > Other users: { username, enabled?, isLocalAdmin? }. */
    @PatchMapping("/{id}/local-users")
    Map<String, Object> localUser(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        Object enabled = x.get("enabled");
        Object admin = x.get("isLocalAdmin");
        if (!(x.get("username") instanceof String username) || (!(enabled instanceof Boolean) && !(admin instanceof Boolean))) {
            throw bad("username and enabled or isLocalAdmin (boolean) are required");
        }
        Object user = null;
        if (enabled instanceof Boolean e) user = tools.setLocalUserEnabled(id, username, e, actor);
        if (admin instanceof Boolean a) user = tools.setLocalAdmin(id, username, a, actor);
        return m("user", user);
    }

    @GetMapping("/{id}/system-tools")
    Object systemTools(SimActor actor, @PathVariable String id) {
        return tools.getSystemTools(id);
    }

    @PostMapping("/{id}/system-tools")
    Object maintenance(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Object op = body(b).get("op");
        var r = tools.runMaintenance(id, op == null ? "" : String.valueOf(op), actor);
        var out = tools.getSystemTools(id);
        out.put("message", r.message()).put("repaired", r.repaired());
        return out;
    }

    private static String mode(Object v) {
        return "oob".equals(v) ? "oob" : "rdp";
    }

    /** Is this session still possible? Polled by an open session; not audited. */
    @GetMapping("/{id}/remote-session")
    Object remoteSession(SimActor actor, @PathVariable String id, @RequestParam(required = false) String mode) {
        return tools.evaluateRemoteAccess(id, actor, mode(mode));
    }

    /** { action: "connect" | "disconnect", mode? }. A refused connection is a normal result, not an HTTP error. */
    @PostMapping("/{id}/remote-session")
    Object remoteSessionAction(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        Map<String, Object> x = body(b);
        if ("connect".equals(x.get("action"))) return tools.connectRemoteSession(id, actor, mode(x.get("mode")));
        if ("disconnect".equals(x.get("action"))) {
            tools.disconnectRemoteSession(id, actor, mode(x.get("mode")));
            return m("ok", true);
        }
        throw bad("action must be \"connect\" or \"disconnect\"");
    }

    @GetMapping("/{id}/apps")
    Map<String, Object> apps(SimActor actor, @PathVariable String id, @RequestParam(required = false) String launch) {
        if (launch == null || launch.isEmpty()) return m("apps", tools.listRemoteApps(id));
        return m("launch", tools.launchRemoteApp(id, launch));
    }

    @GetMapping("/{id}/hardware")
    Map<String, Object> hardware(SimActor actor, @PathVariable String id) {
        return m("hardware", hardware.getHardware(id));
    }

    /** Runs read-only OEM diagnostics. Nothing here changes hardware. */
    @PostMapping("/{id}/hardware")
    Map<String, Object> diagnostics(SimActor actor, @PathVariable String id) {
        var run = hardware.runHardwareDiagnostics(id, actor, null);
        return m("run", run, "hardware", hardware.getHardware(id));
    }

    /** A visit to the desk: { action: "reconnect-cable" }. */
    @PostMapping("/{id}/onsite")
    Map<String, Object> onsite(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        if (!"reconnect-cable".equals(body(b).get("action"))) throw bad("Unknown action");
        hardware.reconnectCable(id, actor);
        return m("message", "Cable reconnected.");
    }

    /** File Explorer on this computer, as its signed-in user. ?path= lists a folder; ?file= opens a file. */
    @GetMapping("/{id}/files")
    Object files(SimActor actor, @PathVariable String id, @RequestParam(required = false) String path, @RequestParam(required = false) String file) {
        var who = explorer.identityForDevice(id);
        if (file != null && !file.isEmpty()) return m("file", explorer.open(who, file));
        if (path != null && !path.isEmpty()) return m("listing", explorer.browse(who, path));
        return explorer.thisPc(who, true);
    }

    @PostMapping("/{id}/files")
    Object filesAction(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> b) {
        return explorer.action(explorer.identityForDevice(id), body(b), actor);
    }

    private static double parse(String s) {
        try {
            return Double.parseDouble(s.strip());
        } catch (NumberFormatException e) {
            return Double.NaN;
        }
    }
}
