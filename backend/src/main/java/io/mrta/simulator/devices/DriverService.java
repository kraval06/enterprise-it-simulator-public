package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.DevicePrinter;
import io.mrta.simulator.domain.model.DeviceUpdate;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of driverService.ts: Device Manager over each PC's DeviceDriver rows. */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class DriverService {

    private static final String PNP = "Microsoft-Windows-Kernel-PnP";
    private static final List<String> LOG_SOURCES = List.of("Microsoft-Windows-Kernel-PnP", "Display", "disk", "Kernel-Power", "Hardware-Monitor");

    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;
    private final DeviceService devices;
    private final WindowsUpdateService updates;
    private final RegistryService registry;

    public DriverService(DeviceOps ops, Db db, SimAuditService audit, ApiJson json, DeviceService devices, WindowsUpdateService updates, RegistryService registry) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.json = json;
        this.devices = devices;
        this.updates = updates;
        this.registry = registry;
    }

    private Asset assetOf(String deviceId) {
        return db.first("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", deviceId).orElse(null);
    }

    /** Seeds the image's devices the first time they're needed. */
    public void ensureDrivers(String deviceId) {
        List<String> classes = db.list("select d.deviceClass from DeviceDriver d where d.environmentId = :env and d.deviceId = :d", String.class, "d", deviceId);
        if (classes.contains("System")) return;
        Device device = ops.device(deviceId);
        if (!device.getDeviceType().startsWith("WINDOWS")) return;
        boolean laptop = "WINDOWS_LAPTOP".equals(device.getDeviceType());
        Asset asset = assetOf(deviceId);
        JsonNode cat = ops.cat();
        JsonNode profile = HardwareCatalog.profileFor(cat, asset == null ? null : asset.getModel(), device.getDeviceType());
        if (classes.isEmpty()) {
            for (JsonNode c : cat.path("drivers").path("catalog")) {
                if (!laptop && c.path("laptopOnly").asBoolean(false)) continue;
                JsonNode v = DriverCatalog.version(cat, c.path("instanceId").asString(), c.path("baseline").asString());
                db.persist(new DeviceDriver(Db.env(), Ids.newId()).setDeviceId(deviceId).setInstanceId(c.path("instanceId").asString())
                        .setFriendlyName(c.path("friendlyName").asString()).setDeviceClass(c.path("deviceClass").asString()).setProvider(c.path("provider").asString())
                        .setVersion(c.path("baseline").asString()).setDriverDate(DeviceOps.catalogDate(v.path("date").asString()))
                        .setPreviousVersion(c.hasNonNull("baselinePrevious") ? c.path("baselinePrevious").asString() : null));
            }
            db.flush();
        }
        // The model's own hardware names on the shared driver rows (entity updates, so callers' loaded rows stay current).
        List<DeviceDriver> rows = db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d order by d.id", DeviceDriver.class, "d", deviceId);
        Map<String, String> names = Map.of("Display", "graphics", "AudioEndpoint", "audio", "Camera", "webcam");
        for (DeviceDriver r : rows) {
            String field = names.get(r.getDeviceClass());
            if (field != null && profile.hasNonNull(field) && !profile.path(field).asString().isEmpty()) r.setFriendlyName(profile.path(field).asString());
        }
        String ethernet = null;
        String wifi = null;
        for (JsonNode c : cat.path("drivers").path("catalog")) {
            if (ethernet == null && "ethernetEnabled".equals(c.path("adapter").asString(null))) ethernet = c.path("instanceId").asString();
            if (wifi == null && "wifiEnabled".equals(c.path("adapter").asString(null))) wifi = c.path("instanceId").asString();
        }
        for (DeviceDriver r : rows) {
            if (r.getInstanceId().equals(ethernet)) r.setFriendlyName(profile.path("ethernet").asString());
            if (r.getInstanceId().equals(wifi) && profile.hasNonNull("wifi") && !profile.path("wifi").asString().isEmpty()) r.setFriendlyName(profile.path("wifi").asString());
        }
        for (HardwareCatalog.Pnp r : HardwareCatalog.pnpFor(profile)) {
            db.persist(new DeviceDriver(Db.env(), Ids.newId()).setDeviceId(deviceId).setInstanceId(r.instanceId()).setFriendlyName(r.friendlyName())
                    .setDeviceClass(r.deviceClass()).setProvider(r.provider()).setManufacturer(r.manufacturer()).setHardwareId(r.hardwareId()).setVersion(r.version())
                    .setDriverDate(DeviceOps.catalogDate(r.date())));
        }
        db.flush();
    }

    /** The code Device Manager shows: disabled beats everything; a bad version reports its code. */
    public int effectiveProblem(DeviceDriver d, Device device) {
        JsonNode cd = DriverCatalog.device(ops.cat(), d.getInstanceId());
        String adapter = cd == null ? null : cd.path("adapter").asString(null);
        boolean enabled = adapter != null && device != null
                ? ("ethernetEnabled".equals(adapter) ? device.isEthernetEnabled() : device.isWifiEnabled()) : d.isEnabled();
        if (!enabled) return 22;
        if (d.isHardwareFailed()) return 43;
        return d.getProblemCode() != 0 ? d.getProblemCode() : DriverCatalog.problemCode(ops.cat(), d.getInstanceId(), d.getVersion());
    }

    public ArrayNode listDrivers(String deviceId) {
        ensureDrivers(deviceId);
        Device device = ops.device(deviceId);
        JsonNode cat = ops.cat();
        List<DeviceDriver> drivers = db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.installed = true order by d.deviceClass, d.friendlyName, d.id",
                DeviceDriver.class, "d", deviceId);
        List<EventLogEntry> logs = db.top(80, "from EventLogEntry l where l.environmentId = :env and l.deviceId = :d and l.source in :s order by l.timestamp desc, l.id",
                EventLogEntry.class, "d", deviceId, "s", LOG_SOURCES);
        ArrayNode rows = json.arrayNode();
        for (DeviceDriver d : drivers) {
            int code = effectiveProblem(d, device);
            JsonNode v = DriverCatalog.version(cat, d.getInstanceId(), d.getVersion());
            String[] parts = d.getInstanceId().split("\\\\", -1);
            String hwId = parts.length > 1 ? parts[1] : "";
            ArrayNode events = json.arrayNode();
            logs.stream().filter(l -> l.getMessage().contains(d.getInstanceId()) || l.getMessage().contains(d.getFriendlyName()) || (!hwId.isEmpty() && l.getMessage().contains(hwId)))
                    .limit(6).forEach(l -> events.add(json.object().put("timestamp", JsonConfig.JS_ISO.format(l.getTimestamp())).put("level", l.getLevel())
                            .put("eventId", l.getEventId()).put("message", l.getMessage())));
            ObjectNode o = json.object();
            o.put("manufacturer", d.getManufacturer() != null ? d.getManufacturer() : d.getProvider());
            o.put("hardwareId", d.getHardwareId() != null ? d.getHardwareId() : String.join("\\", java.util.Arrays.asList(parts).subList(0, Math.min(2, parts.length))));
            o.put("pendingVersion", d.getPendingVersion());
            o.put("hardwareFailed", d.isHardwareFailed());
            o.set("events", events);
            o.put("id", d.getId());
            o.put("instanceId", d.getInstanceId());
            o.put("friendlyName", d.getFriendlyName());
            o.put("deviceClass", d.getDeviceClass());
            o.put("provider", d.getProvider());
            o.put("version", d.getVersion());
            o.put("driverDate", JsonConfig.JS_ISO.format(d.getDriverDate()));
            o.put("previousVersion", d.getPreviousVersion());
            o.put("enabled", code != 22);
            o.put("installed", true);
            o.put("problemCode", code);
            o.put("status", DriverCatalog.problemText(cat, code));
            o.put("note", v != null && v.hasNonNull("note") ? v.path("note").asString() : null);
            o.put("canUpdate", DriverCatalog.newerGoodVersion(cat, d.getInstanceId(), d.getVersion()) != null);
            rows.add(o);
        }
        if ("WINDOWS_LAPTOP".equals(device.getDeviceType())) {
            JsonNode usb = cat.path("drivers").path("usbStorageDevice");
            int code = registry.usbStorageBlocked(deviceId) ? 39 : 0;
            String[] parts = usb.path("instanceId").asString().split("\\\\", -1);
            ObjectNode o = json.object();
            o.putNull("id");
            o.put("instanceId", usb.path("instanceId").asString()).put("friendlyName", usb.path("friendlyName").asString()).put("deviceClass", "USB")
                    .put("provider", usb.path("provider").asString()).put("version", usb.path("version").asString());
            o.putNull("driverDate");
            o.putNull("previousVersion");
            o.put("enabled", true).put("installed", true).put("problemCode", code).put("status", DriverCatalog.problemText(cat, code));
            if (code != 0) o.put("note", "Its driver is the USBSTOR service. Check HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR\\Start (3 = load on demand, 4 = disabled).");
            else o.putNull("note");
            o.put("canUpdate", false).put("manufacturer", "Realtek").put("hardwareId", parts[0] + "\\" + parts[1]);
            o.putNull("pendingVersion");
            o.put("hardwareFailed", false);
            o.set("events", json.arrayNode());
            rows.insert(0, o);
        }
        for (DevicePrinter c : db.list("from DevicePrinter p where p.environmentId = :env and p.deviceId = :d order by p.printerId, p.id", DevicePrinter.class, "d", deviceId)) {
            Printer p = db.find(Printer.class, c.getPrinterId());
            boolean offline = !"Online".equals(p.getStatus()) || !p.isSpoolerRunning();
            ObjectNode o = json.object();
            o.putNull("id");
            o.put("instanceId", "SWD\\PRINTENUM\\" + p.getName()).put("friendlyName", p.getName() + (c.isIsDefault() ? " (default)" : "")).put("deviceClass", "PrintQueue")
                    .put("provider", "Microsoft").put("version", "10.0.22621.1");
            o.putNull("driverDate");
            o.putNull("previousVersion");
            o.put("enabled", true).put("installed", true).put("problemCode", 0)
                    .put("status", offline ? "This print queue is working, but the printer is " + p.getStatus() + "." : DriverCatalog.problemText(cat, 0));
            o.putNull("note");
            o.put("canUpdate", false).put("manufacturer", p.getModel()).put("hardwareId", "PRINTENUM\\" + p.getDriverName());
            o.putNull("pendingVersion");
            o.put("hardwareFailed", false);
            o.set("events", json.arrayNode());
            rows.add(o);
        }
        return rows;
    }

    private DeviceDriver driverFor(String deviceId, String idOrInstance) {
        ensureDrivers(deviceId);
        return db.first("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and (d.id = :x or d.instanceId = :x) order by d.id", DeviceDriver.class,
                "d", deviceId, "x", idOrInstance).orElseThrow(() -> ApiException.status(400, "No device with instance ID \"" + idOrInstance + "\" on this computer."));
    }

    private void event(String deviceId, String level, int eventId, String message) {
        ops.event(deviceId, level, PNP, eventId, message);
    }

    private void auditChange(SimActor actor, DeviceDriver d, String what) {
        audit.log(actor, "DEVICE_DRIVER_CHANGE", "Device", d.getDeviceId(), ops.device(d.getDeviceId()).getHostname() + ": " + d.getFriendlyName() + " — " + what, true, d.getId());
    }

    private void applyVersion(DeviceDriver d, String version, String previous) {
        JsonNode v = DriverCatalog.version(ops.cat(), d.getInstanceId(), version);
        d.setVersion(version).setPreviousVersion(previous).setDriverDate(v != null ? DeviceOps.catalogDate(v.path("date").asString()) : d.getDriverDate()).setProblemCode(0);
    }

    public String rollBackDriver(String deviceId, String driverId, SimActor actor) {
        DeviceDriver d = driverFor(deviceId, driverId);
        String target = d.getPreviousVersion();
        if (target == null) throw ApiException.status(400, "Roll Back Driver isn't available for " + d.getFriendlyName() + ": no previous driver is installed.");
        String from = d.getVersion();
        applyVersion(d, target, null);
        d.setPendingVersion(null);
        db.flush();
        ops.refreshConnectivity(deviceId);
        event(deviceId, "Information", 400, "Device " + d.getInstanceId() + " was configured. Driver version " + target + " (rolled back from " + from + ").");
        auditChange(actor, d, "rolled back " + from + " → " + target);
        return d.getFriendlyName() + " rolled back from " + from + " to " + target + ".";
    }

    public String updateDriver(String deviceId, String driverId, SimActor actor) {
        DeviceDriver d = driverFor(deviceId, driverId);
        JsonNode newer = DriverCatalog.newerGoodVersion(ops.cat(), d.getInstanceId(), d.getVersion());
        if (newer == null) return "The best drivers for " + d.getFriendlyName() + " are already installed (" + d.getVersion() + ").";
        Device device = ops.device(deviceId);
        if (!"ONLINE".equals(device.getOnlineStatus())) throw ApiException.status(400, "Windows couldn't search for drivers: " + device.getHostname() + " has no network connection.");
        String version = newer.path("version").asString();
        String wuKb = newer.hasNonNull("wuKb") ? newer.path("wuKb").asString() : null;
        String from = d.getVersion();
        DeviceUpdate wuRow = wuKb == null ? null : db.first("from DeviceUpdate u where u.environmentId = :env and u.deviceId = :d and u.kb = :k", DeviceUpdate.class,
                "d", deviceId, "k", wuKb).orElse(null);
        if (newer.path("requiresRestart").asBoolean(false)) {
            d.setPendingVersion(version).setProblemCode(0);
            event(deviceId, "Information", 400, "Device " + d.getInstanceId() + ": driver " + version + " installed; a restart is required before it takes effect.");
            auditChange(actor, d, "updated to " + version + " (restart pending)");
            return d.getFriendlyName() + " " + version + " is installed. Restart " + device.getHostname() + " to finish.";
        }
        if (wuKb != null && (wuRow == null || !"Installed".equals(wuRow.getStatus()))) {
            updates.checkForUpdates(deviceId, actor);
            updates.installUpdates(deviceId, List.of(wuKb), actor);
        } else {
            ops.installDriverVersion(deviceId, d.getInstanceId(), version);
        }
        db.flush();
        ops.refreshConnectivity(deviceId);
        auditChange(actor, d, "updated " + from + " → " + version);
        return "Windows has successfully updated your drivers: " + d.getFriendlyName() + " " + version + ".";
    }

    public String setDriverEnabled(String deviceId, String driverId, boolean enabled, SimActor actor) {
        DeviceDriver d = driverFor(deviceId, driverId);
        JsonNode cd = DriverCatalog.device(ops.cat(), d.getInstanceId());
        String adapter = cd == null ? null : cd.path("adapter").asString(null);
        if (adapter != null) {
            devices.setNetworkAdapter(deviceId, "ethernetEnabled".equals(adapter) ? enabled : null, "wifiEnabled".equals(adapter) ? enabled : null, actor);
        } else {
            d.setEnabled(enabled);
            event(deviceId, "Information", enabled ? 400 : 420, "Device " + d.getInstanceId() + " " + d.getFriendlyName() + " was " + (enabled ? "enabled" : "disabled") + ".");
            auditChange(actor, d, enabled ? "enabled" : "disabled");
        }
        return d.getFriendlyName() + " " + (enabled ? "enabled" : "disabled") + ".";
    }

    public String uninstallDevice(String deviceId, String driverId, boolean removeDriver, SimActor actor) {
        DeviceDriver d = driverFor(deviceId, driverId);
        JsonNode cd = DriverCatalog.device(ops.cat(), d.getInstanceId());
        if (cd != null && cd.hasNonNull("adapter")) {
            throw ApiException.status(400, "Uninstalling " + d.getFriendlyName() + " would disconnect " + ops.device(deviceId).getHostname()
                    + " from the network and end this remote session. Disable/enable it instead, or do this on-site.");
        }
        String reinstall = removeDriver && d.getPreviousVersion() != null ? d.getPreviousVersion() : d.getVersion();
        d.setInstalled(false).setVersion(reinstall).setPreviousVersion(removeDriver ? null : d.getPreviousVersion());
        event(deviceId, "Information", 420, "Device " + d.getInstanceId() + " was deleted." + (removeDriver ? " Driver package removed from the driver store." : ""));
        auditChange(actor, d, "uninstalled" + (removeDriver ? " (driver package removed)" : ""));
        return d.getFriendlyName() + " was uninstalled. Run \"Scan for hardware changes\" (or restart) to detect it again.";
    }

    public String scanForHardwareChanges(String deviceId, SimActor actor) {
        ensureDrivers(deviceId);
        Device device = ops.device(deviceId);
        List<DeviceDriver> missing = db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.installed = false order by d.id", DeviceDriver.class,
                "d", deviceId);
        for (DeviceDriver d : missing) {
            d.setInstalled(true).setEnabled(true).setProblemCode(0);
            event(deviceId, "Information", 400, "Device " + d.getInstanceId() + " was configured. Driver version " + d.getVersion() + ".");
        }
        db.flush();
        ops.refreshConnectivity(deviceId);
        audit.log(actor, "DEVICE_HARDWARE_SCAN", "Device", deviceId, device.getHostname() + ": scan for hardware changes — "
                + (missing.isEmpty() ? "no changes" : "reinstalled " + missing.stream().map(DeviceDriver::getFriendlyName).collect(Collectors.joining(", "))));
        return missing.isEmpty() ? "Scan complete. No hardware changes were detected."
                : "Detected and installed: " + missing.stream().map(d -> d.getFriendlyName() + " (" + d.getVersion() + ")").collect(Collectors.joining(", ")) + ".";
    }

    public record Health(boolean ok, String reason) {
    }

    /** For the resolution check: installed, enabled, and no problem code. */
    public Health driverHealthy(String driverId) {
        DeviceDriver d = db.find(DeviceDriver.class, driverId);
        if (d == null) return new Health(false, "Referenced device driver no longer exists.");
        Device device = ops.device(d.getDeviceId());
        if (!d.isInstalled()) return new Health(false, d.getFriendlyName() + " on " + device.getHostname() + " is uninstalled — scan for hardware changes to detect it again.");
        int code = effectiveProblem(d, device);
        if (code != 0) return new Health(false, d.getFriendlyName() + " on " + device.getHostname() + " still reports: " + DriverCatalog.problemText(ops.cat(), code));
        return new Health(true, d.getFriendlyName() + " on " + device.getHostname() + " is working properly (" + d.getVersion() + ").");
    }

    public List<DriverCatalog.DriverPackage> listDriverPackages(String deviceId, String driverId) {
        DeviceDriver d = driverFor(deviceId, driverId);
        return DriverCatalog.packagesFor(ops.cat(), d.getInstanceId(), d.getDeviceClass());
    }

    public String installDriverPackage(String deviceId, String driverId, String packageId, SimActor actor) {
        DeviceDriver d = driverFor(deviceId, driverId);
        String[] split = packageId.split("\\|", -1);
        String instanceId = split[0];
        String version = split.length > 1 ? split[1] : null;
        var pkg = DriverCatalog.packagesFor(ops.cat(), d.getInstanceId(), d.getDeviceClass()).stream().filter(p -> p.id().equals(packageId)).findFirst()
                .orElseThrow(() -> ApiException.status(400, "That driver package isn't in the driver store."));
        Device device = ops.device(deviceId);
        if (!pkg.compatible()) {
            String[] ip = instanceId.split("\\\\", -1);
            event(deviceId, "Error", 411, "Device " + d.getInstanceId() + " " + d.getFriendlyName() + ": driver install failed. " + pkg.deviceName() + " " + version
                    + " doesn't match this hardware ID (" + (ip.length > 1 ? ip[1] : "undefined") + ").");
            audit.log(actor, "DEVICE_DRIVER_INSTALL_FAILED", "Device", deviceId, device.getHostname() + ": " + pkg.deviceName() + " " + version + " refused for " + d.getFriendlyName(),
                    false, null);
            throw ApiException.status(400, "Windows could not install this driver: " + pkg.deviceName() + " " + version + " is not intended for " + d.getFriendlyName()
                    + ". The folder doesn't contain a compatible driver for your device.");
        }
        if (d.getVersion().equals(version) && d.getProblemCode() == 0) return d.getFriendlyName() + " is already using " + version + ".";
        if (pkg.requiresRestart()) {
            d.setPendingVersion(version).setProblemCode(0);
            event(deviceId, "Information", 400, "Device " + d.getInstanceId() + ": driver " + version + " installed; a restart is required before it takes effect.");
            auditChange(actor, d, "installed " + version + " from the driver store (restart pending)");
            return d.getFriendlyName() + " " + version + " is installed. Restart " + device.getHostname() + " to finish.";
        }
        String was = d.getVersion();
        applyVersion(d, version, "Not installed".equals(was) ? null : was);
        db.flush();
        ops.refreshConnectivity(deviceId);
        int known = DriverCatalog.problemCode(ops.cat(), d.getInstanceId(), version);
        event(deviceId, known != 0 ? "Warning" : "Information", 400, "Device " + d.getInstanceId() + " was configured. Driver version " + version + ".");
        auditChange(actor, d, "installed " + version + " from the driver store (was " + was + ")");
        return known != 0 ? d.getFriendlyName() + " " + version + " installed, but the device reports a problem: " + DriverCatalog.problemText(ops.cat(), known)
                : d.getFriendlyName() + " " + version + " installed.";
    }

    /** Disable then enable, like pnputil /restart-device. */
    public String restartPnpDevice(String deviceId, String driverId, SimActor actor) {
        DeviceDriver d = driverFor(deviceId, driverId);
        int code = effectiveProblem(d, ops.device(deviceId));
        if (code == 22) throw ApiException.status(400, d.getFriendlyName() + " is disabled. Enable it instead.");
        event(deviceId, "Information", 400, "Device " + d.getInstanceId() + " " + d.getFriendlyName() + " was restarted.");
        auditChange(actor, d, "restarted");
        return code != 0 ? d.getFriendlyName() + " restarted, and it still reports Code " + code + "." : d.getFriendlyName() + " restarted.";
    }
}
