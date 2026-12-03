package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DevicePeripheral;
import io.mrta.simulator.domain.model.DevicePrinter;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FirewallRule;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of deviceSettingsService.ts: display, Bluetooth, peripherals, printer connections and Remote Desktop per computer. */
@Service
@Transactional
public class DeviceSettingsService {

    public static final List<String> DISPLAY_RESOLUTIONS = List.of("1366 x 768", "1920 x 1080", "1920 x 1200", "2560 x 1440");
    public static final List<Integer> DISPLAY_SCALES = List.of(100, 125, 150, 175);

    public record Peripheral(String name, String kind, String connection) {
    }

    public static final List<Peripheral> PAIRABLE = List.of(new Peripheral("Microsoft Bluetooth Mouse", "Mouse", "Bluetooth"),
            new Peripheral("Logitech MX Keys Keyboard", "Keyboard", "Bluetooth"), new Peripheral("Jabra Evolve2 65 Headset", "Headset", "Bluetooth"));

    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;
    private final DeviceService devices;
    private final WorkstationService workstation;

    public DeviceSettingsService(DeviceOps ops, Db db, SimAuditService audit, ApiJson json, DeviceService devices, WorkstationService workstation) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.json = json;
        this.devices = devices;
        this.workstation = workstation;
    }

    /** (h * 31 + charCode) >>> 0 over the string's code points (each point's first UTF-16 unit). */
    static long hash(String s) {
        long h = 0;
        for (int i = 0; i < s.length(); ) {
            int cp = s.codePointAt(i);
            h = (h * 31 + s.charAt(i)) & 0xffffffffL;
            i += Character.charCount(cp);
        }
        return h;
    }

    static List<Peripheral> defaultPeripherals(Device d) {
        long h = hash(d.getId());
        Peripheral monitor = new Peripheral("Dell P24" + (10 + (h % 3) * 5) + " Monitor", "Monitor", "DisplayPort");
        if ("WINDOWS_LAPTOP".equals(d.getDeviceType())) {
            return List.of(PAIRABLE.get((int) (h % PAIRABLE.size())), new Peripheral("Dell WD19 USB-C Dock", "Dock", "USB"), monitor);
        }
        return List.of(new Peripheral("Dell USB Keyboard", "Keyboard", "USB"), new Peripheral("Dell USB Optical Mouse", "Mouse", "USB"), monitor);
    }

    private String siteOf(String location) {
        if (location == null || location.isEmpty()) return null;
        String l = location.toLowerCase(Locale.ROOT);
        boolean hq = l.startsWith("hq") || l.startsWith("headquarters")
                || ops.org().allShortNames().stream().anyMatch(n -> l.startsWith(n.toLowerCase(Locale.ROOT) + " headquarters"));
        return hq ? "HQ" : location;
    }

    /** Creates a device's defaults the first time they're read (claimed with a conditional update). */
    public void ensureDeviceSettings(String deviceId) {
        Device device = ops.device(deviceId);
        if (device.getSettingsInitializedAt() != null) return;
        db.flush();
        int claimed = db.update("update Device d set d.settingsInitializedAt = :now, d.updatedAt = :now where d.environmentId = :env and d.id = :id and d.settingsInitializedAt is null",
                "now", Instant.now(), "id", deviceId);
        db.em().refresh(device);
        if (claimed == 0) return;
        for (Peripheral p : defaultPeripherals(device)) {
            db.persist(new DevicePeripheral(Db.env(), Ids.newId()).setDeviceId(deviceId).setName(p.name()).setKind(p.kind()).setConnection(p.connection()));
        }
        Employee e = device.getAssignedEmployeeId() == null ? null : db.find(Employee.class, device.getAssignedEmployeeId());
        List<Printer> printers = db.list("from Printer p where p.environmentId = :env order by p.name, p.id", Printer.class);
        String site = siteOf(e == null ? null : e.getOfficeLocation());
        List<Printer> local = printers.stream().filter(p -> Objects.equals(siteOf(p.getLocation()), site)).toList();
        List<Printer> chosen = (local.isEmpty() ? printers : local).stream().limit(2).toList();
        for (int i = 0; i < chosen.size(); i++) {
            db.persist(new DevicePrinter(Db.env(), Ids.newId()).setDeviceId(deviceId).setPrinterId(chosen.get(i).getId()).setIsDefault(i == 0));
        }
        db.flush();
    }

    private List<DevicePrinter> connections(String deviceId) {
        return db.list("select c from DevicePrinter c, Printer p where c.environmentId = :env and p.environmentId = :env and p.id = c.printerId and c.deviceId = :d"
                + " order by p.name, c.id", DevicePrinter.class, "d", deviceId);
    }

    public ObjectNode getDeviceSettings(String deviceId) {
        ensureDeviceSettings(deviceId);
        Device device = ops.device(deviceId);
        List<DevicePeripheral> peripherals = db.list("from DevicePeripheral p where p.environmentId = :env and p.deviceId = :d order by p.name, p.id", DevicePeripheral.class,
                "d", deviceId);
        List<DevicePrinter> conns = connections(deviceId);
        List<FirewallRule> rdpRules = db.list("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.direction = 'Inbound' and r.localPort = '3389'"
                + " order by r.name, r.id", FirewallRule.class, "d", deviceId);
        Set<String> attached = new HashSet<>(conns.stream().map(DevicePrinter::getPrinterId).toList());
        ArrayNode others = json.arrayNode();
        for (Printer p : db.list("from Printer p where p.environmentId = :env order by p.name, p.id", Printer.class)) {
            if (!attached.contains(p.getId())) others.add(json.pick(p, "id", "name", "location"));
        }
        boolean btSupported = "WINDOWS_LAPTOP".equals(device.getDeviceType());
        if (btSupported) {
            boolean any = false;
            for (JsonNode c : ops.cat().path("drivers").path("catalog")) any |= "Bluetooth".equals(c.path("deviceClass").asString());
            btSupported = any;
        }
        Set<String> paired = new HashSet<>(peripherals.stream().map(DevicePeripheral::getName).toList());
        ObjectNode out = json.object();
        ObjectNode display = out.putObject("display");
        display.put("resolution", device.getDisplayResolution()).put("scale", device.getDisplayScale()).put("nightLight", device.isNightLightEnabled());
        display.set("resolutions", json.mapper().valueToTree(DISPLAY_RESOLUTIONS));
        display.set("scales", json.mapper().valueToTree(DISPLAY_SCALES));
        ObjectNode bt = out.putObject("bluetooth");
        bt.put("supported", btSupported).put("enabled", device.isBluetoothEnabled());
        bt.set("pairable", json.mapper().valueToTree(btSupported ? PAIRABLE.stream().filter(p -> !paired.contains(p.name())).toList() : List.of()));
        out.set("peripherals", json.array(peripherals, p -> json.pick(p, "id", "name", "kind", "connection", "connected")));
        out.set("printers", json.array(conns, c -> json.row(db.find(Printer.class, c.getPrinterId())).put("isDefault", c.isIsDefault())));
        out.set("otherPrinters", others);
        out.putObject("remoteDesktop").put("enabled", device.isRemoteDesktopEnabled())
                .put("firewallBlocked", rdpRules.stream().anyMatch(r -> r.isEnabled() && "Block".equals(r.getAction())));
        out.set("storage", workstation.listVolumes(deviceId));
        return out;
    }

    private DevicePeripheral ownedPeripheral(String deviceId, Object peripheralId) {
        return db.first("from DevicePeripheral p where p.environmentId = :env and p.id = :id and p.deviceId = :d order by p.id", DevicePeripheral.class,
                "id", String.valueOf(peripheralId), "d", deviceId).orElseThrow(() -> ApiException.status(400, "That peripheral isn't attached to this computer."));
    }

    private DevicePrinter ownedPrinter(String deviceId, Object printerId) {
        return db.first("from DevicePrinter c where c.environmentId = :env and c.deviceId = :d and c.printerId = :p order by c.id", DevicePrinter.class,
                "d", deviceId, "p", String.valueOf(printerId)).orElseThrow(() -> ApiException.status(400, "That printer isn't installed on this computer."));
    }

    private static boolean bool(Object o) {
        return Boolean.TRUE.equals(o);
    }

    public ObjectNode applyDeviceSetting(String deviceId, Map<String, Object> input, SimActor actor) {
        Device device = ops.device(deviceId);
        boolean laptop = "WINDOWS_LAPTOP".equals(device.getDeviceType());
        boolean btWasOn = device.isBluetoothEnabled();
        boolean online = "ONLINE".equals(device.getOnlineStatus());
        String hostname = device.getHostname();
        ensureDeviceSettings(deviceId);
        Object action = input.get("action");
        String details;
        switch (action == null ? "" : String.valueOf(action)) {
            case "display" -> {
                Object res = input.get("resolution");
                Object scale = input.get("scale");
                if (input.containsKey("resolution") && !DISPLAY_RESOLUTIONS.contains(res)) {
                    throw ApiException.status(400, "Display resolution must be one of: " + String.join(", ", DISPLAY_RESOLUTIONS) + ".");
                }
                boolean scaleOk = scale instanceof Number n && n.doubleValue() == Math.rint(n.doubleValue()) && DISPLAY_SCALES.contains(n.intValue());
                if (input.containsKey("scale") && !scaleOk) {
                    throw ApiException.status(400, "Display scale must be one of: 100, 125, 150, 175.");
                }
                DeviceService.touch(device);
                if (res != null) device.setDisplayResolution((String) res);
                if (scale != null) device.setDisplayScale(((Number) scale).intValue());
                if (input.get("nightLight") instanceof Boolean b) device.setNightLightEnabled(b);
                details = "display set to " + device.getDisplayResolution() + " at " + device.getDisplayScale() + "%, night light " + (device.isNightLightEnabled() ? "on" : "off");
            }
            case "bluetooth" -> {
                if (!laptop) throw ApiException.status(400, hostname + " doesn't have a Bluetooth adapter.");
                boolean enabled = bool(input.get("enabled"));
                DeviceService.touch(device).setBluetoothEnabled(enabled);
                if (!enabled) {
                    for (DevicePeripheral p : db.list("from DevicePeripheral p where p.environmentId = :env and p.deviceId = :d and p.connection = 'Bluetooth'",
                            DevicePeripheral.class, "d", deviceId)) p.setConnected(false);
                }
                details = "Bluetooth turned " + (enabled ? "on" : "off");
            }
            case "peripheral-connection" -> {
                DevicePeripheral p = ownedPeripheral(deviceId, input.get("peripheralId"));
                boolean connected = bool(input.get("connected"));
                if (connected && "Bluetooth".equals(p.getConnection()) && !btWasOn) throw ApiException.status(400, "Turn Bluetooth on first.");
                p.setConnected(connected);
                details = p.getName() + " " + (connected ? "connected" : "disconnected");
            }
            case "peripheral-remove" -> {
                DevicePeripheral p = ownedPeripheral(deviceId, input.get("peripheralId"));
                db.remove(p);
                details = p.getName() + " removed";
            }
            case "peripheral-pair" -> {
                Peripheral candidate = PAIRABLE.stream().filter(p -> p.name().equals(input.get("name"))).findFirst()
                        .orElseThrow(() -> ApiException.status(400, "That device isn't in pairing range."));
                if (!laptop) throw ApiException.status(400, hostname + " doesn't have a Bluetooth adapter.");
                if (!btWasOn) throw ApiException.status(400, "Turn Bluetooth on first.");
                var existing = db.first("from DevicePeripheral p where p.environmentId = :env and p.deviceId = :d and p.name = :n", DevicePeripheral.class,
                        "d", deviceId, "n", candidate.name());
                if (existing.isPresent()) existing.get().setConnected(true);
                else db.persist(new DevicePeripheral(Db.env(), Ids.newId()).setDeviceId(deviceId).setName(candidate.name()).setKind(candidate.kind())
                        .setConnection(candidate.connection()));
                details = candidate.name() + " paired";
            }
            case "printer-add" -> {
                Printer printer = input.get("printerId") == null ? null : db.find(Printer.class, String.valueOf(input.get("printerId")));
                if (printer == null) throw ApiException.status(400, "That printer doesn't exist.");
                if (!online) throw ApiException.status(400, hostname + " is offline, so it can't connect to " + printer.getName() + ".");
                boolean first = db.count("select count(c) from DevicePrinter c where c.environmentId = :env and c.deviceId = :d", "d", deviceId) == 0;
                if (db.count("select count(c) from DevicePrinter c where c.environmentId = :env and c.deviceId = :d and c.printerId = :p", "d", deviceId, "p", printer.getId()) == 0) {
                    db.persist(new DevicePrinter(Db.env(), Ids.newId()).setDeviceId(deviceId).setPrinterId(printer.getId()).setIsDefault(first));
                }
                details = "printer " + printer.getName() + " added";
            }
            case "printer-remove" -> {
                DevicePrinter c = ownedPrinter(deviceId, input.get("printerId"));
                String name = db.find(Printer.class, c.getPrinterId()).getName();
                db.remove(c);
                db.flush();
                if (c.isIsDefault()) connections(deviceId).stream().findFirst().ifPresent(next -> next.setIsDefault(true));
                details = "printer " + name + " removed";
            }
            case "printer-default" -> {
                DevicePrinter c = ownedPrinter(deviceId, input.get("printerId"));
                for (DevicePrinter x : connections(deviceId)) x.setIsDefault(false);
                c.setIsDefault(true);
                details = "default printer set to " + db.find(Printer.class, c.getPrinterId()).getName();
            }
            case "remote-desktop" -> {
                devices.setRemoteDesktopEnabled(deviceId, bool(input.get("enabled")), actor);
                return getDeviceSettings(deviceId);
            }
            default -> throw ApiException.status(400, "Unknown setting.");
        }
        boolean remove = "printer-remove".equals(action);
        audit.log(actor, remove ? "DEVICE_PRINTER_REMOVE" : "DEVICE_SETTING_CHANGE", "Device", deviceId, hostname + ": " + details, true,
                remove ? String.valueOf(input.get("printerId")) : null);
        db.flush();
        return getDeviceSettings(deviceId);
    }
}
