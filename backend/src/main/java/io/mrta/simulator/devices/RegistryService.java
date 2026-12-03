package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.JsText;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.RegistryValue;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.math.BigInteger;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Port of registryService.ts: per-device HKLM built from real state. Mapped values (a service's
 * Start, Tcpip NameServer, fDenyTSConnections) read live state and write through the same
 * services as every other console; only differences from the image defaults are stored.
 */
@Service
// Legacy deletes the value, audits, and only then fails to re-read an emptied custom key (400): keep the delete.
@Transactional(noRollbackFor = ApiException.class)
public class RegistryService {

    public static final List<String> REG_TYPES = List.of("REG_SZ", "REG_EXPAND_SZ", "REG_MULTI_SZ", "REG_DWORD", "REG_QWORD");
    public static final String USBSTOR_PATH = "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR";
    private static final String SERVICES_PATH = "HKLM\\SYSTEM\\CurrentControlSet\\Services";
    private static final String TCPIP_PARAMS = SERVICES_PATH + "\\Tcpip\\Parameters";
    private static final Map<Integer, String> START_TO_TYPE = Map.of(2, "Automatic", 3, "Manual", 4, "Disabled");
    private static final Map<String, Integer> TYPE_TO_START = Map.of("Automatic", 2, "Manual", 3, "Disabled", 4);

    private static final Pattern REGISTRY_PREFIX = Pattern.compile("^Registry::", Pattern.CASE_INSENSITIVE);
    private static final Pattern HKLM = Pattern.compile("^(HKEY_LOCAL_MACHINE|HKLM:?)(?=\\\\|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern HKCU = Pattern.compile("^(HKEY_CURRENT_USER|HKCU:?)(?=\\\\|$)", Pattern.CASE_INSENSITIVE);

    /** mapped: "serviceStart:<name>", "dns", "rdp", or null. */
    record DefaultValue(String name, String type, String data, String readOnly, String mapped) {
        static DefaultValue of(String name, String type, String data) {
            return new DefaultValue(name, type, data, null, null);
        }
    }

    public record ValueView(String name, String type, String data, String source, String readOnly) {
    }

    public record KeyView(String path, List<String> subkeys, List<ValueView> values) {
    }

    private record Loaded(Device device, Map<String, List<DefaultValue>> tree, List<RegistryValue> stored) {
    }

    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final DeviceService devices;

    public RegistryService(DeviceOps ops, Db db, SimAuditService audit, DeviceService devices) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.devices = devices;
    }

    private static ApiException err(String m) {
        return ApiException.status(400, m);
    }

    /** "HKLM:\SYSTEM", "hkey_local_machine\system\" → "HKLM\system". */
    public static String normalizePath(String raw) {
        String p = raw.strip().replace('/', '\\').replaceAll("\\\\+$", "");
        p = REGISTRY_PREFIX.matcher(p).replaceFirst("");
        p = HKLM.matcher(p).replaceFirst("HKLM");
        p = HKCU.matcher(p).replaceFirst("HKCU");
        if (p.regionMatches(true, 0, "HKCU", 0, 4)) {
            throw err("HKEY_CURRENT_USER belongs to the signed-in user's profile, which isn't modeled on simulated devices — only HKEY_LOCAL_MACHINE is available.");
        }
        if (!(p.equals("HKLM") || p.startsWith("HKLM\\"))) throw err("\"" + raw + "\" isn't a registry path. Use HKLM\\... (or HKLM:\\... in PowerShell).");
        return p;
    }

    private Map<String, List<DefaultValue>> defaultTree(Device device, List<io.mrta.simulator.domain.model.DeviceService> services) {
        Map<String, List<DefaultValue>> t = new LinkedHashMap<>();
        java.util.function.BiConsumer<String, List<DefaultValue>> add = (path, values) -> t.computeIfAbsent(path, k -> new ArrayList<>()).addAll(values);
        Org org = ops.org();
        String build = device.getOsVersion().compareTo("24H2") >= 0 ? "26100" : "22631";
        String fu = "Changes when a feature update installs (Settings > Windows Update).";
        add.accept("HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", List.of(
                new DefaultValue("ProductName", "REG_SZ", "Windows 11 Enterprise", "Set by the Windows edition.", null),
                new DefaultValue("DisplayVersion", "REG_SZ", device.getOsVersion(), fu, null),
                new DefaultValue("CurrentBuild", "REG_SZ", build, fu, null),
                DefaultValue.of("RegisteredOrganization", "REG_SZ", org.o().name())));
        add.accept("HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System", List.of(DefaultValue.of("EnableLUA", "REG_DWORD", "1"),
                DefaultValue.of("ConsentPromptBehaviorAdmin", "REG_DWORD", "5")));
        add.accept("HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU", List.of(DefaultValue.of("AUOptions", "REG_DWORD", "4")));
        add.accept("HKLM\\SOFTWARE\\" + org.o().shortName(), List.of(DefaultValue.of("ImageVersion", "REG_SZ", org.o().hostnamePrefix() + "-W11-2026.09")));
        add.accept("HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ComputerName", List.of(new DefaultValue("ComputerName", "REG_SZ", device.getHostname(),
                "Rename the PC in Settings > System > Rename (it also renames the AD computer object).", null)));
        for (var s : services) {
            add.accept(SERVICES_PATH + "\\" + s.getServiceName(), List.of(new DefaultValue("DisplayName", "REG_SZ", s.getDisplayName(), "Set by the service's installer.", null),
                    new DefaultValue("Start", "REG_DWORD", String.valueOf(TYPE_TO_START.getOrDefault(s.getStartType(), 2)), null, "serviceStart:" + s.getServiceName())));
        }
        add.accept(USBSTOR_PATH, List.of(new DefaultValue("DisplayName", "REG_SZ", "USB Mass Storage Driver", "Set by the driver's installer.", null),
                DefaultValue.of("Start", "REG_DWORD", "3")));
        add.accept(TCPIP_PARAMS, List.of(new DefaultValue("Hostname", "REG_SZ", device.getHostname().toLowerCase(Locale.ROOT), "Rename the PC in Settings > System > Rename.", null),
                new DefaultValue("Domain", "REG_SZ", device.isDomainJoined() ? org.o().adDomain() : "", "Set by joining or leaving the domain.", null),
                new DefaultValue("NameServer", "REG_SZ", device.getDnsServers(), null, "dns")));
        add.accept("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server",
                List.of(new DefaultValue("fDenyTSConnections", "REG_DWORD", device.isRemoteDesktopEnabled() ? "0" : "1", null, "rdp")));
        for (String path : new ArrayList<>(t.keySet())) {
            String[] parts = path.split("\\\\", -1);
            for (int i = 1; i < parts.length; i++) {
                String a = String.join("\\", Arrays.asList(parts).subList(0, i));
                t.putIfAbsent(a, new ArrayList<>());
            }
        }
        return t;
    }

    private Loaded load(String deviceId) {
        Device device = ops.device(deviceId);
        var services = db.list("from DeviceService s where s.environmentId = :env and s.deviceId = :d order by s.serviceName, s.id",
                io.mrta.simulator.domain.model.DeviceService.class, "d", deviceId);
        List<RegistryValue> stored = db.list("from RegistryValue v where v.environmentId = :env and v.deviceId = :d order by v.path, v.name, v.id", RegistryValue.class,
                "d", deviceId);
        Map<String, List<DefaultValue>> tree = defaultTree(device, services);
        for (RegistryValue v : stored) {
            String[] parts = v.getPath().split("\\\\", -1);
            for (int i = 1; i <= parts.length; i++) {
                String p = String.join("\\", Arrays.asList(parts).subList(0, i));
                if (findKey(tree, p) == null) tree.put(p, new ArrayList<>());
            }
        }
        return new Loaded(device, tree, stored);
    }

    private static String findKey(Map<String, List<DefaultValue>> tree, String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        for (String k : tree.keySet()) if (k.toLowerCase(Locale.ROOT).equals(lower)) return k;
        return null;
    }

    private static boolean same(String a, String b) {
        return a.toLowerCase(Locale.ROOT).equals(b.toLowerCase(Locale.ROOT));
    }

    public KeyView readKey(String deviceId, String rawPath) {
        Loaded l = load(deviceId);
        String normalized = normalizePath(rawPath);
        String path = findKey(l.tree(), normalized);
        if (path == null) throw err("ERROR: The system was unable to find the specified registry key or value. (" + normalized + ")");
        String prefix = path.toLowerCase(Locale.ROOT) + "\\";
        LinkedHashSet<String> sub = new LinkedHashSet<>();
        for (String k : l.tree().keySet()) {
            if (k.toLowerCase(Locale.ROOT).startsWith(prefix)) sub.add(k.substring(prefix.length()).split("\\\\", -1)[0]);
        }
        List<String> subkeys = new ArrayList<>(sub);
        subkeys.sort(JsText.LOCALE);
        List<RegistryValue> stored = l.stored().stream().filter(v -> same(v.getPath(), path)).toList();
        List<DefaultValue> defaults = l.tree().getOrDefault(path, List.of());
        List<ValueView> values = new ArrayList<>();
        for (DefaultValue d : defaults) {
            RegistryValue o = stored.stream().filter(s -> same(s.getName(), d.name())).findFirst().orElse(null);
            if (o != null && "DELETED".equals(o.getType())) continue;
            if (d.mapped() != null || d.readOnly() != null) values.add(new ValueView(d.name(), d.type(), d.data(), "live", d.readOnly()));
            else values.add(o != null ? new ValueView(d.name(), o.getType(), o.getData(), "modified", null) : new ValueView(d.name(), d.type(), d.data(), "default", null));
        }
        for (RegistryValue s : stored) {
            if (!"DELETED".equals(s.getType()) && defaults.stream().noneMatch(d -> same(d.name(), s.getName()))) {
                values.add(new ValueView(s.getName(), s.getType(), s.getData(), "custom", null));
            }
        }
        values.sort((a, b) -> JsText.localeCompare(a.name(), b.name()));
        return new KeyView(path, subkeys, values);
    }

    /** The effective data of one value, or null if it doesn't exist. */
    public String getRegistryValue(String deviceId, String rawPath, String name) {
        try {
            return readKey(deviceId, rawPath).values().stream().filter(v -> same(v.name(), name)).map(ValueView::data).findFirst().orElse(null);
        } catch (ApiException e) {
            return null;
        }
    }

    /** JS Number(text) for the forms a registry editor accepts; null when NaN. */
    static Double jsNumber(String s) {
        String t = s.strip();
        if (t.isEmpty()) return 0.0;
        try {
            if (t.matches("(?i)^0x[0-9a-f]+$")) return new BigInteger(t.substring(2), 16).doubleValue();
            if (t.matches("(?i)^0b[01]+$")) return new BigInteger(t.substring(2), 2).doubleValue();
            if (t.matches("(?i)^0o[0-7]+$")) return new BigInteger(t.substring(2), 8).doubleValue();
            if (t.matches("^[+-]?(Infinity|(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?)$")) return Double.parseDouble(t.replace("Infinity", "Infinity"));
        } catch (NumberFormatException e) {
            return null;
        }
        return null;
    }

    static String validateData(String type, String data) {
        if (type.equals("REG_DWORD") || type.equals("REG_QWORD")) {
            String t = data.strip();
            Double n = t.matches("(?i)^0x[0-9a-f]+$") ? new BigInteger(t.substring(2), 16).doubleValue() : jsNumber(t);
            double max = type.equals("REG_DWORD") ? 4294967295.0 : 9007199254740991.0;
            if (n == null || n.isInfinite() || n != Math.rint(n) || n < 0 || n > max) {
                throw err("\"" + data + "\" isn't a valid " + type + " value (a whole number" + (type.equals("REG_DWORD") ? " from 0 to 4294967295" : "") + ").");
            }
            return String.valueOf(n.longValue());
        }
        if (data.length() > 2048) throw err("Value data is too long (2048 characters max).");
        return data;
    }

    private RegistryValue upsert(String deviceId, String path, String name, String type, String data) {
        RegistryValue v = db.first("from RegistryValue v where v.environmentId = :env and v.deviceId = :d and v.path = :p and v.name = :n", RegistryValue.class,
                "d", deviceId, "p", path, "n", name).orElse(null);
        if (v == null) {
            // Every column is set before persist: Hibernate snapshots the INSERT values at persist time.
            return db.persist(new RegistryValue(Db.env(), Ids.newId()).setDeviceId(deviceId).setPath(path).setName(name).setType(type).setData(data));
        }
        return v.setType(type).setData(data).setUpdatedAt(Instant.now());
    }

    public KeyView setRegistryValue(String deviceId, String rawPath, String name, String type, String data, SimActor actor) {
        if (!REG_TYPES.contains(type)) throw err("Unsupported value type \"" + type + "\". Use " + String.join(", ", REG_TYPES) + ".");
        String valueName = name.strip();
        if (valueName.isEmpty() || valueName.length() > 255 || valueName.contains("\\")) throw err("Value name must be 1–255 characters with no backslash.");
        String clean = validateData(type, data);
        Loaded l = load(deviceId);
        String normalized = normalizePath(rawPath);
        String found = findKey(l.tree(), normalized);
        if (found == null && !normalized.regionMatches(true, 0, "HKLM\\SOFTWARE\\", 0, 14)) {
            throw err("ERROR: The system was unable to find the specified registry key (" + normalized + "). New keys can only be created under HKLM\\SOFTWARE.");
        }
        String path = found != null ? found : normalized;
        DefaultValue def = l.tree().getOrDefault(path, List.of()).stream().filter(d -> same(d.name(), valueName)).findFirst().orElse(null);
        if (def != null && def.readOnly() != null) throw err("Access is denied: " + path + "\\" + def.name() + " is managed by Windows. " + def.readOnly());
        if (def != null && def.mapped() != null) {
            if (!type.equals(def.type())) throw err(def.name() + " must be " + def.type() + ".");
            if (def.mapped().startsWith("serviceStart:")) {
                String service = def.mapped().substring("serviceStart:".length());
                Double n = jsNumber(clean);
                String startType = n != null && n == Math.rint(n) ? START_TO_TYPE.get(n.intValue()) : null;
                if (startType == null) {
                    throw err("Start must be 2 (Automatic), 3 (Manual) or 4 (Disabled) for " + service + "; 0 and 1 are reserved for boot and kernel drivers.");
                }
                devices.setServiceStartType(deviceId, service, startType, actor);
            } else if (def.mapped().equals("rdp")) {
                if (!clean.equals("0") && !clean.equals("1")) throw err("fDenyTSConnections must be 0 (Remote Desktop allowed) or 1 (denied).");
                devices.setRemoteDesktopEnabled(deviceId, clean.equals("0"), actor);
            } else {
                List<String> servers = Arrays.stream(clean.split("[,\\s]+", -1)).filter(x -> !x.isEmpty()).toList();
                if (servers.isEmpty() || servers.stream().anyMatch(x -> !x.matches("^\\d{1,3}(\\.\\d{1,3}){3}$"))) {
                    throw err("NameServer must be one or more IPv4 addresses separated by commas or spaces.");
                }
                devices.setDnsServers(deviceId, String.join(",", servers), actor);
            }
        } else {
            if (def != null && !def.type().equals(type)) throw err(def.name() + " is " + def.type() + "; delete it first to change its type.");
            upsert(deviceId, path, def != null ? def.name() : valueName, type, clean);
        }
        audit.log(actor, "REGISTRY_SET", "Device", deviceId, l.device().getHostname() + ": " + path + "\\" + (def != null ? def.name() : valueName) + " = " + clean + " (" + type + ")");
        db.flush();
        return readKey(deviceId, path);
    }

    public KeyView deleteRegistryValue(String deviceId, String rawPath, String name, SimActor actor) {
        Loaded l = load(deviceId);
        String normalized = normalizePath(rawPath);
        String path = findKey(l.tree(), normalized);
        if (path == null) throw err("ERROR: The system was unable to find the specified registry key (" + normalized + ").");
        DefaultValue def = l.tree().getOrDefault(path, List.of()).stream().filter(d -> same(d.name(), name)).findFirst().orElse(null);
        if (def != null && (def.readOnly() != null || def.mapped() != null)) {
            throw err("Access is denied: " + path + "\\" + def.name() + " is required by Windows and can't be deleted." + (def.readOnly() != null ? " " + def.readOnly() : ""));
        }
        RegistryValue stored = l.stored().stream().filter(v -> same(v.getPath(), path) && same(v.getName(), name)).findFirst().orElse(null);
        if (def != null) {
            if (stored != null && "DELETED".equals(stored.getType())) throw err("ERROR: The value " + name + " doesn't exist in " + path + ".");
            upsert(deviceId, path, def.name(), "DELETED", "");
        } else {
            if (stored == null || "DELETED".equals(stored.getType())) throw err("ERROR: The value " + name + " doesn't exist in " + path + ".");
            db.remove(stored);
        }
        audit.log(actor, "REGISTRY_DELETE", "Device", deviceId, l.device().getHostname() + ": deleted " + path + "\\" + (def != null ? def.name() : name));
        db.flush();
        try {
            return readKey(deviceId, path);
        } catch (ApiException e) {
            String[] parts = path.split("\\\\", -1);
            return readKey(deviceId, String.join("\\", Arrays.asList(parts).subList(0, parts.length - 1)));
        }
    }

    /** USBSTOR Start = 4 blocks USB storage (Device Manager shows the card reader with Code 39). */
    public boolean usbStorageBlocked(String deviceId) {
        String v = getRegistryValue(deviceId, USBSTOR_PATH, "Start");
        return v == null || v.equals("4");
    }
}
