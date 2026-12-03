package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.ConfigurationPolicy;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceUpdate;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.SoftwareCatalogApp;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** Port of deviceService.ts: the Intune compliance engine and the device actions every console shares. */
@Service
@Transactional
public class DeviceService {

    static final int UPDATE_STALE_AFTER_DAYS = 30;
    static final List<String[]> DEFAULT_SERVICES = List.of(new String[] {"Spooler", "Print Spooler"}, new String[] {"Dnscache", "DNS Client"},
            new String[] {"WinDefend", "Windows Defender Antivirus Service"}, new String[] {"MpsSvc", "Windows Defender Firewall"},
            new String[] {"wuauserv", "Windows Update"}, new String[] {"Dhcp", "DHCP Client"});
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Pattern IPV4 = Pattern.compile("^\\d+\\.\\d+\\.\\d+\\.\\d+$");

    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;
    private final InfrastructureService infra;
    private final DriveMapService drives;

    public DeviceService(DeviceOps ops, Db db, SimAuditService audit, ApiJson json, InfrastructureService infra, DriveMapService drives) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.json = json;
        this.infra = infra;
        this.drives = drives;
    }

    /** The row as the legacy API returns it (after flushing, so updatedAt is current). */
    public ObjectNode shape(Device d) {
        db.flush();
        return json.row(d);
    }

    /** Prisma's update() always bumps @updatedAt, even when nothing changed. */
    static Device touch(Device d) {
        return d.setUpdatedAt(Instant.now());
    }

    // ── compliance ───────────────────────────────────────────────────────────────

    public record PolicyCheck(String policyName, String policyType, boolean compliant, String reason) {
    }

    public record Compliance(boolean compliant, List<PolicyCheck> checks) {
    }

    static boolean truthy(JsonNode n) {
        if (n == null || n.isNull() || n.isMissingNode()) return false;
        if (n.isBoolean()) return n.asBoolean();
        if (n.isNumber()) return n.asDouble() != 0 && !Double.isNaN(n.asDouble());
        if (n.isString()) return !n.asString().isEmpty();
        return true;
    }

    /** `${x}` of a JSON value as JS would print it. */
    static String js(JsonNode n) {
        if (n == null || n.isNull() || n.isMissingNode()) return "undefined";
        if (n.isString()) return n.asString();
        if (n.isNumber()) {
            double v = n.asDouble();
            return v == Math.rint(v) && Math.abs(v) < 1e21 ? String.valueOf((long) v) : String.valueOf(v);
        }
        return n.toString();
    }

    private String serviceStatus(String deviceId, String name) {
        return db.first("select s.status from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = :n", String.class, "d", deviceId, "n", name)
                .orElse(null);
    }

    private List<ConfigurationPolicy> applicablePolicies(Device device) {
        List<ConfigurationPolicy> all = db.list("from ConfigurationPolicy p where p.environmentId = :env order by p.id", ConfigurationPolicy.class);
        if (device.getAssignedEmployeeId() == null) {
            return all.stream().filter(p -> p.getAssignedGroup() == null || p.getAssignedGroup().isEmpty() || "All-Employees".equals(p.getAssignedGroup())).toList();
        }
        Set<String> groups = new HashSet<>(db.list("select g.name from GroupMembership m, SecurityGroup g where m.environmentId = :env and g.environmentId = :env"
                + " and g.id = m.groupId and m.employeeId = :e", String.class, "e", device.getAssignedEmployeeId()));
        return all.stream().filter(p -> p.getAssignedGroup() == null || p.getAssignedGroup().isEmpty() || "All-Employees".equals(p.getAssignedGroup())
                || groups.contains(p.getAssignedGroup())).toList();
    }

    private PolicyCheck evaluate(Device device, ConfigurationPolicy policy) {
        JsonNode s = JSON.readTree(policy.getSettingsJson());
        String n = policy.getName();
        String t = policy.getType();
        String id = device.getId();
        switch (t) {
            case "BITLOCKER": {
                boolean ok = !truthy(s.get("requireEncryption")) || device.isEncryptionEnabled();
                return new PolicyCheck(n, t, ok, ok ? "BitLocker encryption is enabled." : "BitLocker encryption is disabled but the policy requires it.");
            }
            case "DEFENDER": {
                String st = serviceStatus(id, "WinDefend");
                boolean ok = !truthy(s.get("realTimeProtection")) || "Running".equals(st);
                return new PolicyCheck(n, t, ok, ok ? "Windows Defender is running."
                        : "Windows Defender service is " + (st != null ? st : "not installed") + ", but real-time protection is required.");
            }
            case "FIREWALL": {
                String st = serviceStatus(id, "MpsSvc");
                boolean ok = !"On".equals(s.path("domainProfile").asString(null)) || !s.path("domainProfile").isString() || "Running".equals(st);
                return new PolicyCheck(n, t, ok, ok ? "Windows Firewall domain profile is active."
                        : "Windows Firewall service is " + (st != null ? st : "not installed") + ", but the domain profile must be enforced.");
            }
            case "WINDOWS_UPDATE": {
                long deferral = s.path("deferralDays").isNumber() ? (long) s.path("deferralDays").asDouble() : 0;
                long window = UPDATE_STALE_AFTER_DAYS + deferral;
                Instant last = device.getLastUpdateCheck();
                boolean ok = last != null && System.currentTimeMillis() - last.toEpochMilli() < window * 86_400_000L;
                return new PolicyCheck(n, t, ok, ok ? "Last update check was within the allowed " + window + "-day window."
                        : last != null ? "Last update check was " + LegacyFormat.localeDate(last) + ", outside the allowed window."
                                : "No update check has ever been recorded for this device.");
            }
            case "DEVICE_COMPLIANCE": {
                List<String> reasons = new ArrayList<>();
                if (truthy(s.get("requireEncryption")) && !device.isEncryptionEnabled()) reasons.add("encryption disabled");
                if (truthy(s.get("requireDefender")) && !"Running".equals(serviceStatus(id, "WinDefend"))) reasons.add("Defender not running");
                if (truthy(s.get("requireFirewall")) && !"Running".equals(serviceStatus(id, "MpsSvc"))) reasons.add("Firewall not running");
                boolean ok = reasons.isEmpty();
                return new PolicyCheck(n, t, ok, ok ? "All device compliance checks passed." : "Failed: " + String.join(", ", reasons) + ".");
            }
            case "PASSWORD": {
                if (!"MOBILE".equals(device.getDeviceType()) && !"TABLET".equals(device.getDeviceType())) {
                    return new PolicyCheck(n, t, true, "Not applicable: mobile passcode policy, and this is a Windows PC (domain password policy applies instead).");
                }
                boolean ok = device.isIntuneEnrolled();
                JsonNode min = s.get("minLength");
                return new PolicyCheck(n, t, ok, ok ? "Passcode of at least " + (min == null || min.isNull() ? "4" : js(min)) + " characters is enforced by the Intune enrollment profile."
                        : "Device isn't enrolled, so no passcode policy is enforced.");
            }
            case "SECURITY_BASELINE": {
                List<String> failing = new ArrayList<>();
                if (!device.isEncryptionEnabled()) failing.add("BitLocker off");
                if (!"Running".equals(serviceStatus(id, "WinDefend"))) failing.add("Defender not running");
                if (!"Running".equals(serviceStatus(id, "MpsSvc"))) failing.add("Firewall not running");
                long now = System.currentTimeMillis();
                List<String> overdue = ops.missingRequiredUpdates(id).missing().stream()
                        .filter(u -> now - DeviceOps.catalogDate(u.path("released").asString()).toEpochMilli() > UPDATE_STALE_AFTER_DAYS * 86_400_000L)
                        .map(u -> u.path("kb").asString()).toList();
                if (!overdue.isEmpty()) failing.add("overdue updates " + String.join(", ", overdue));
                JsonNode b = s.get("baseline");
                String baseline = b == null || b.isNull() ? "Security baseline" : js(b);
                return new PolicyCheck(n, t, failing.isEmpty(), failing.isEmpty() ? baseline + " controls are in place." : baseline + " not met: " + String.join(", ", failing) + ".");
            }
            case "APP_INSTALL": {
                String app = s.path("appName").isString() ? s.path("appName").asString() : null;
                if (app == null || app.isEmpty()) return new PolicyCheck(n, t, true, "No required app is configured in this policy.");
                boolean installed = db.count("select count(i) from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.appName = :a and i.status = 'SUCCEEDED'",
                        "d", id, "a", app) > 0;
                return new PolicyCheck(n, t, installed, installed ? app + " is installed." : "Required app " + app + " is not installed.");
            }
            default:
                return new PolicyCheck(n, t, true, "Unknown policy type — assumed satisfied.");
        }
    }

    public Compliance evaluateDeviceCompliance(String deviceId) {
        Device device = ops.device(deviceId);
        List<PolicyCheck> checks = applicablePolicies(device).stream().map(p -> evaluate(device, p)).toList();
        return new Compliance(checks.stream().allMatch(PolicyCheck::compliant), checks);
    }

    /** Why an app's license/approval requirement isn't met for a device's primary user, or null. */
    public String unmetSoftwareRequirement(SoftwareCatalogApp app, String employeeId) {
        boolean lic = app.getRequiredLicenseSku() != null && !app.getRequiredLicenseSku().isEmpty();
        boolean grp = app.getRequiredGroupName() != null && !app.getRequiredGroupName().isEmpty();
        if (!lic && !grp) return null;
        if (employeeId == null) return app.getName() + " requires a licensed primary user, but the device has none.";
        if (lic && db.count("select count(a) from LicenseAssignment a, License l where a.environmentId = :env and l.environmentId = :env and l.id = a.licenseId"
                + " and a.employeeId = :e and l.skuName = :s", "e", employeeId, "s", app.getRequiredLicenseSku()) == 0) {
            return app.getName() + " requires a " + app.getRequiredLicenseSku() + " license assigned to the device's primary user.";
        }
        if (grp && db.count("select count(m) from GroupMembership m, SecurityGroup g where m.environmentId = :env and g.environmentId = :env and g.id = m.groupId"
                + " and m.employeeId = :e and g.name = :n", "e", employeeId, "n", app.getRequiredGroupName()) == 0) {
            return app.getName() + " requires approval: the primary user must be a member of " + app.getRequiredGroupName() + ".";
        }
        return null;
    }

    // ── lifecycle ────────────────────────────────────────────────────────────────

    /** The device record itself, with the standard services and the baseline updates of a current image. */
    public Device insertManagedDevice(String hostname, String deviceType, String organizationalUnitId, String assignedEmployeeId, String ipAddress) {
        if (db.first("from Device d where d.environmentId = :env and d.hostname = :h", Device.class, "h", hostname).isPresent()) {
            throw ApiException.status(400, "A device named " + hostname + " already exists.");
        }
        Instant now = Instant.now();
        Device device = db.persist(new Device(Db.env(), Ids.newId()).setHostname(hostname).setDeviceType(deviceType).setOrganizationalUnitId(organizationalUnitId)
                .setAssignedEmployeeId(assignedEmployeeId).setIpAddress(ipAddress).setEnrollmentDate(now).setLastCheckIn(now).setLastUpdateCheck(now));
        for (String[] s : DEFAULT_SERVICES) {
            db.persist(new io.mrta.simulator.domain.model.DeviceService(Db.env(), Ids.newId()).setDeviceId(device.getId()).setServiceName(s[0]).setDisplayName(s[1])
                    .setStatus("Running"));
        }
        for (String kb : WindowsUpdateCatalog.baselineInstalled(ops.cat())) {
            db.persist(new DeviceUpdate(Db.env(), Ids.newId()).setDeviceId(device.getId()).setKb(kb).setStatus("Installed").setInstalledAt(now));
        }
        return device;
    }

    public ObjectNode createDevice(String hostname, String deviceType, String organizationalUnitId, String assignedEmployeeId, String ipAddress, SimActor actor) {
        Device device = insertManagedDevice(hostname, deviceType, organizationalUnitId, assignedEmployeeId, ipAddress);
        audit.log(actor, "CREATE_DEVICE", "Device", device.getId(), device.getHostname() + " enrolled and joined to the domain");
        return shape(device);
    }

    public record Synced(ObjectNode device, List<PolicyCheck> checks) {
    }

    public Synced syncDevice(String deviceId, SimActor actor) {
        Compliance c = evaluateDeviceCompliance(deviceId);
        Device device = touch(ops.device(deviceId)).setComplianceStatus(c.compliant() ? "COMPLIANT" : "NONCOMPLIANT").setLastCheckIn(Instant.now());
        audit.log(actor, "DEVICE_SYNC", "Device", deviceId, c.compliant()
                ? device.getHostname() + " synced — compliant (" + c.checks().size() + " policy check(s) evaluated)"
                : device.getHostname() + " synced — NONCOMPLIANT: " + c.checks().stream().filter(x -> !x.compliant()).map(PolicyCheck::reason).collect(Collectors.joining(" | ")));
        return new Synced(shape(device), c.checks());
    }

    public void logFailedSync(String deviceId, SimActor actor) {
        audit.log(actor, "DEVICE_SYNC", "Device", deviceId, "Device check-in failed: no response from the endpoint (simulated transient failure)", false, null);
    }

    public ObjectNode restartDevice(String deviceId, SimActor actor) {
        Device current = ops.device(deviceId);
        Instant lastCheckIn = current.getLastCheckIn();
        int finished = ops.completePendingUpdates(deviceId);
        ops.applyPendingDrivers(deviceId);
        db.flush();
        boolean online = ops.hasWorkingAdapter(deviceId);
        Device device = touch(current).setLastCheckIn(online ? Instant.now() : lastCheckIn).setOnlineStatus(online ? "ONLINE" : "OFFLINE").setEndedProcesses("");
        if (online && device.getAssignedEmployeeId() != null && device.isDomainJoined()) {
            db.flush();
            drives.signInUser(device.getAssignedEmployeeId());
        }
        audit.log(actor, "DEVICE_RESTART", "Device", deviceId, device.getHostname() + " restarted" + (finished > 0 ? " — finished installing " + finished + " update(s)" : "")
                + (online ? "" : " — still offline (no network adapter enabled)"));
        return shape(device);
    }

    /** Settings > Network & internet: DHCP, or a static IPv4 address on 10.0.0.0/8. */
    public ObjectNode setIpConfiguration(String deviceId, String mode, String staticAddress, SimActor actor) {
        Device current = ops.device(deviceId);
        String ip;
        if ("static".equals(mode)) {
            ip = staticAddress.strip();
            String[] parts = ip.split("\\.", -1);
            boolean valid = IPV4.matcher(ip).matches() && parts.length == 4;
            int[] octets = new int[4];
            if (valid) {
                for (int i = 0; i < 4; i++) {
                    long v = parts[i].length() > 9 ? Long.MAX_VALUE : Long.parseLong(parts[i]);
                    if (v > 255) valid = false;
                    else octets[i] = (int) v;
                }
            }
            if (!valid) throw ApiException.status(400, "\"" + ip + "\" is not a valid IPv4 address.");
            if (octets[0] != 10) {
                throw ApiException.status(400, ip + " is outside " + ops.org().o().shortName() + "'s corporate network (10.0.0.0/8); the device would not be able to reach anything.");
            }
            if (octets[3] == 0 || octets[3] == 255) throw ApiException.status(400, ip + " is a network or broadcast address.");
            final String want = ip;
            var clash = db.first("from Device d where d.environmentId = :env and d.ipAddress = :ip and d.id <> :id order by d.id", Device.class, "ip", want, "id", deviceId);
            if (clash.isPresent()) {
                throw ApiException.status(400, ip + " is already in use by " + clash.get().getHostname() + " — an IP address conflict would take both devices off the network.");
            }
        } else {
            Set<String> taken = new HashSet<>(db.list("select d.ipAddress from Device d where d.environmentId = :env and d.ipAddress is not null", String.class));
            ip = current.getIpAddress() != null && !current.getIpAddress().isEmpty() && !current.isStaticIp() ? current.getIpAddress() : "";
            for (int host = 50; ip.isEmpty() && host < 250; host++) if (!taken.contains("10.20.0." + host)) ip = "10.20.0." + host;
            if (ip.isEmpty()) throw ApiException.status(400, "The DHCP scope has no free addresses.");
        }
        Device device = touch(current).setStaticIp("static".equals(mode)).setIpAddress(ip);
        audit.log(actor, "DEVICE_IP_CONFIG", "Device", deviceId, device.getHostname() + ": " + ("static".equals(mode) ? "static IP " + ip : "DHCP (lease " + ip + ")"));
        return shape(device);
    }

    public ObjectNode renameDevice(String deviceId, String newHostname, SimActor actor) {
        var existing = db.first("from Device d where d.environmentId = :env and d.hostname = :h", Device.class, "h", newHostname);
        if (existing.isPresent() && !existing.get().getId().equals(deviceId)) throw ApiException.status(400, "A device named " + newHostname + " already exists.");
        Device d = ops.device(deviceId);
        String before = d.getHostname();
        touch(d).setHostname(newHostname);
        audit.log(actor, "DEVICE_RENAME", "Device", deviceId, before + " -> " + newHostname);
        return shape(d);
    }

    public ObjectNode retireDevice(String deviceId, SimActor actor) {
        Device d = touch(ops.device(deviceId)).setRetired(true).setIntuneEnrolled(false).setComplianceStatus("NOT_EVALUATED").setAssignedEmployeeId(null);
        audit.log(actor, "DEVICE_RETIRE", "Device", deviceId, d.getHostname() + " retired and unenrolled");
        return shape(d);
    }

    static String generateRecoveryKey() {
        StringBuilder digits = new StringBuilder();
        for (int i = 0; i < 48; i++) digits.append(RANDOM.nextInt(10));
        return digits.toString().replaceAll("(\\d{6})(?=\\d)", "$1-");
    }

    public ObjectNode wipeDevice(String deviceId, SimActor actor) {
        Device d = ops.device(deviceId);
        db.update("delete from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d", "d", deviceId);
        touch(d).setEncryptionEnabled(true).setComplianceStatus("NOT_EVALUATED").setBitlockerRecoveryKey(generateRecoveryKey()).setLastCheckIn(Instant.now());
        audit.log(actor, "DEVICE_WIPE", "Device", deviceId, d.getHostname() + " wiped — all installed apps removed, device reset to factory defaults");
        return shape(d);
    }

    public void deleteDevice(String deviceId, SimActor actor) {
        Device d = ops.device(deviceId);
        long open = db.count("select count(t) from Ticket t where t.environmentId = :env and t.affectedDeviceId = :d and t.status not in ('RESOLVED', 'CLOSED')", "d", deviceId);
        if (open > 0) throw ApiException.status(400, "Cannot delete: " + open + " open ticket(s) reference this device. Resolve them first.");
        for (Asset a : db.list("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", deviceId)) a.setDeviceId(null);
        db.flush();
        String hostname = d.getHostname();
        db.remove(d);
        db.flush();
        db.em().clear();
        audit.log(actor, "DEVICE_DELETE", "Device", deviceId, hostname + " permanently deleted from Intune/AD");
    }

    public String resetDevicePasscode(String deviceId, SimActor actor) {
        Device d = ops.device(deviceId);
        String passcode = String.valueOf(100000 + RANDOM.nextInt(900000));
        audit.log(actor, "DEVICE_PASSCODE_RESET", "Device", deviceId, d.getHostname() + " passcode reset");
        return passcode;
    }

    public ObjectNode setNetworkAdapter(String deviceId, Boolean ethernet, Boolean wifi, SimActor actor) {
        Device current = ops.device(deviceId);
        boolean eth = ethernet != null ? ethernet : current.isEthernetEnabled();
        boolean wl = wifi != null ? wifi : current.isWifiEnabled();
        touch(current).setEthernetEnabled(eth).setWifiEnabled(wl);
        Device device = ops.refreshConnectivity(deviceId);
        audit.log(actor, "DEVICE_NETWORK_ADAPTER", "Device", deviceId, device.getHostname() + ": Ethernet " + (eth ? "enabled" : "disabled") + ", Wi-Fi "
                + (wl ? "enabled" : "disabled") + " — now " + device.getOnlineStatus());
        return shape(device);
    }

    public ObjectNode setDnsServers(String deviceId, String dnsServers, SimActor actor) {
        Device d = touch(ops.device(deviceId)).setDnsServers(dnsServers);
        audit.log(actor, "DEVICE_DNS_CHANGE", "Device", deviceId, d.getHostname() + " DNS servers set to " + dnsServers);
        return shape(d);
    }

    private io.mrta.simulator.domain.model.DeviceService service(String deviceId, String serviceName) {
        return db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = :n", io.mrta.simulator.domain.model.DeviceService.class,
                "d", deviceId, "n", serviceName).orElseThrow(() -> ApiException.notFound("Device service"));
    }

    public ObjectNode setServiceStatus(String deviceId, String serviceName, String status, SimActor actor) {
        Device device = ops.device(deviceId);
        var current = service(deviceId, serviceName);
        if ("Running".equals(status) && "Disabled".equals(current.getStartType())) {
            throw ApiException.status(400, "Cannot start service " + serviceName + " on " + device.getHostname()
                    + ": the service cannot be started, either because it is disabled or because it has no enabled devices associated with it (1058). Set its startup type to Automatic or Manual first.");
        }
        current.setStatus(status).setUpdatedAt(Instant.now());
        audit.log(actor, "DEVICE_SERVICE_CHANGE", "Device", deviceId, device.getHostname() + ": " + current.getDisplayName() + " set to " + status, true, serviceName);
        db.flush();
        return json.row(current);
    }

    public ObjectNode setServiceStartType(String deviceId, String serviceName, String startType, SimActor actor) {
        Device device = ops.device(deviceId);
        var s = service(deviceId, serviceName).setStartType(startType).setUpdatedAt(Instant.now());
        audit.log(actor, "DEVICE_SERVICE_STARTTYPE", "Device", deviceId, device.getHostname() + ": " + s.getDisplayName() + " startup type set to " + startType);
        db.flush();
        return json.row(s);
    }

    public ObjectNode rotateBitlockerKey(String deviceId, SimActor actor) {
        Device d = touch(ops.device(deviceId)).setBitlockerRecoveryKey(generateRecoveryKey());
        audit.log(actor, "DEVICE_BITLOCKER_ROTATE", "Device", deviceId, d.getHostname() + " BitLocker recovery key rotated");
        return shape(d);
    }

    public ObjectNode enableBitlocker(String deviceId, SimActor actor) {
        Device d = ops.device(deviceId);
        if (d.isEncryptionEnabled()) throw ApiException.status(400, "BitLocker is already enabled on " + d.getHostname() + ".");
        touch(d).setEncryptionEnabled(true).setBitlockerRecoveryKey(d.getBitlockerRecoveryKey() != null ? d.getBitlockerRecoveryKey() : generateRecoveryKey());
        audit.log(actor, "DEVICE_BITLOCKER_ENABLE", "Device", deviceId, d.getHostname() + " BitLocker drive encryption enabled");
        return shape(d);
    }

    public ObjectNode setDomainJoined(String deviceId, boolean joined, SimActor actor) {
        Device d = touch(ops.device(deviceId)).setDomainJoined(joined);
        audit.log(actor, joined ? "DEVICE_DOMAIN_JOIN" : "DEVICE_DOMAIN_REMOVE", "Device", deviceId,
                joined ? d.getHostname() + " joined to the domain" : d.getHostname() + " removed from the domain");
        return shape(d);
    }

    /** Settings > System > Remote Desktop, Intune's "Enable Remote Desktop", and fDenyTSConnections. */
    public ObjectNode setRemoteDesktopEnabled(String deviceId, boolean enabled, SimActor actor) {
        Device d = touch(ops.device(deviceId)).setRemoteDesktopEnabled(enabled);
        audit.log(actor, "DEVICE_REMOTE_DESKTOP", "Device", deviceId, d.getHostname() + ": Remote Desktop " + (enabled ? "enabled" : "disabled"));
        return shape(d);
    }

    /** Deploys an app from the catalog. {@code status} is decided by the caller (simulated latency/failure). */
    public ObjectNode deployApp(String deviceId, String appName, String version, String status, String errorMessage, SimActor actor) {
        Device device = ops.device(deviceId);
        String shortName = ops.org().o().shortName();
        SoftwareCatalogApp app = db.first("from SoftwareCatalogApp a where a.environmentId = :env and a.name = :n", SoftwareCatalogApp.class, "n", appName)
                .orElseThrow(() -> ApiException.status(400, appName + " is not in the " + shortName + " software catalog."));
        if (!app.isAvailableInIntune()) throw ApiException.status(400, app.getName() + " is not packaged for Intune deployment — it must be escalated to Procurement.");
        if (device.isRetired()) throw ApiException.status(400, device.getHostname() + " is retired.");
        SoftwareInstallation existing = db.first("from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.appName = :n order by i.id",
                SoftwareInstallation.class, "d", deviceId, "n", app.getName()).orElse(null);
        if (existing != null && "SUCCEEDED".equals(existing.getStatus())) throw ApiException.status(400, app.getName() + " is already installed on " + device.getHostname() + ".");
        String connector = infra.outageState().intuneConnectorDown()
                ? "0x87D13B9F: the Intune connector on " + ops.org().srv("APP02") + " isn't responding, so the deployment can't start." : null;
        String unmet = connector != null ? connector : unmetSoftwareRequirement(app, device.getAssignedEmployeeId());
        String finalStatus = unmet != null ? "FAILED" : status;
        String error = unmet != null ? unmet : "FAILED".equals(finalStatus) ? (errorMessage != null ? errorMessage : "0x87D1041C: transient download error — retry the deployment") : null;
        String ver = version != null ? version : app.getVersion();
        SoftwareInstallation inst = existing != null ? existing : new SoftwareInstallation(Db.env(), Ids.newId()).setDeviceId(deviceId).setAppName(app.getName());
        inst.setVersion(ver).setStatus(finalStatus).setErrorMessage(error).setInstalledAt("SUCCEEDED".equals(finalStatus) ? Instant.now() : null);
        if (existing == null) db.persist(inst);
        audit.log(actor, "DEVICE_APP_DEPLOY", "Device", deviceId, device.getHostname() + ": " + app.getName() + " " + ver + " deployment "
                + ("SUCCEEDED".equals(finalStatus) ? "succeeded" : "failed — " + error), "SUCCEEDED".equals(finalStatus), app.getName());
        db.flush();
        return json.row(inst);
    }

    public void uninstallApp(String installationId, SimActor actor) {
        SoftwareInstallation inst = db.require(SoftwareInstallation.class, installationId, "Software installation");
        Device device = ops.device(inst.getDeviceId());
        db.remove(inst);
        audit.log(actor, "DEVICE_APP_UNINSTALL", "Device", inst.getDeviceId(), device.getHostname() + ": " + inst.getAppName() + " uninstalled");
    }

    public ObjectNode enrollInIntune(String deviceId, SimActor actor) {
        Instant now = Instant.now();
        Device d = touch(ops.device(deviceId)).setIntuneEnrolled(true).setEnrollmentDate(now).setLastCheckIn(now);
        audit.log(actor, "DEVICE_INTUNE_ENROLL", "Device", deviceId, d.getHostname() + " enrolled in Intune");
        return shape(d);
    }

    public ObjectNode setPrimaryUser(String deviceId, String employeeId, SimActor actor) {
        Device d = touch(ops.device(deviceId)).setAssignedEmployeeId(employeeId);
        Employee e = employeeId == null ? null : db.find(Employee.class, employeeId);
        if (employeeId != null && e == null) throw ApiException.status(400, "Foreign key constraint violated on the foreign key");
        audit.log(actor, "DEVICE_PRIMARY_USER", "Device", deviceId, d.getHostname() + ": primary user set to " + (e != null ? e.getDisplayName() : "none"), true, employeeId);
        ObjectNode out = shape(d);
        if (e == null) out.putNull("assignedEmployee");
        else out.set("assignedEmployee", json.object().put("displayName", e.getDisplayName()));
        return out;
    }
}
