package io.mrta.simulator.scenarios;

import static io.mrta.simulator.scenarios.FactoryScenarios.FaultResult.of;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceSettingsService;
import io.mrta.simulator.devices.DriverCatalog;
import io.mrta.simulator.devices.DriverService;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.DevicePrinter;
import io.mrta.simulator.domain.model.DeviceService;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EmployeeMailbox;
import io.mrta.simulator.domain.model.EnterpriseApp;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.domain.model.GPOLink;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.LicenseAssignment;
import io.mrta.simulator.domain.model.LocalUser;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.RegistryValue;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.identity.EntraAccessService;
import io.mrta.simulator.identity.LicenseService;
import io.mrta.simulator.scenarios.FactoryScenarios.Fault;
import io.mrta.simulator.scenarios.FactoryScenarios.FaultResult;
import io.mrta.simulator.scenarios.FactoryScenarios.Picked;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/** The faults of scenarios/expanded.ts (identity, Microsoft 365, Windows, Intune, network, print/GPO, security, drivers). */
@Component
class ExpandedFaults implements FactoryScenarios.Faults {

    private static final long DAY = ScenarioSupport.DAY;

    private final ScenarioSupport s;
    private final Db db;
    private final DeviceOps ops;
    private final DriverService drivers;
    private final DeviceSettingsService settings;
    private final LicenseService licenses;
    private final EntraAccessService entra;

    ExpandedFaults(ScenarioSupport s, @Lazy DeviceOps ops, @Lazy DriverService drivers, @Lazy DeviceSettingsService settings, @Lazy LicenseService licenses,
            @Lazy EntraAccessService entra) {
        this.s = s;
        this.db = s.db();
        this.ops = ops;
        this.drivers = drivers;
        this.settings = settings;
        this.licenses = licenses;
        this.entra = entra;
    }

    @Override
    public Map<String, Fault> faults() {
        Map<String, Fault> f = new LinkedHashMap<>();
        // ── identity ──
        f.put("ad_password_expired", (ctx, t) -> {
            t.employee().setAdPasswordLastSet(ctx.ago(400 * DAY)).setAdPasswordNeverExpires(false);
            return of("password_not_expired:" + t.employee().getId());
        });
        f.put("ad_wrong_ou", this::adWrongOu);
        f.put("dept_group_missing", (ctx, t) -> {
            GroupMembership m = deptGroup(t.employee());
            if (m == null) return null;
            SecurityGroup g = db.find(SecurityGroup.class, m.getGroupId());
            db.remove(m);
            return of("group_member:" + t.employee().getId() + ":" + m.getGroupId(), "group", g.getName());
        });
        f.put("vpn_group_missing", (ctx, t) -> {
            SecurityGroup group = dropMembership(t.employee().getId(), "VPN-Users");
            if (group == null) group = group("VPN-FieldTechs");
            if (group == null) return null;
            return of("group_member:" + t.employee().getId() + ":" + group.getId(), "group", group.getName());
        });
        f.put("mfa_new_phone", (ctx, t) -> {
            t.employee().setEntraMfaRegistered(false);
            return of("mfa_registered:" + t.employee().getId());
        });
        f.put("entra_sync_stale", (ctx, t) -> {
            t.employee().setEntraSynced(false).setEntraLastSync(ctx.ago(9 * DAY));
            return of("entra_synced:" + t.employee().getId());
        });
        f.put("entra_cloud_disabled", (ctx, t) -> {
            t.employee().setEntraEnabled(false);
            return of("entra_synced:" + t.employee().getId());
        });
        f.put("license_missing_m365", (ctx, t) -> {
            Object[] row = db.first("select a, l.skuName from LicenseAssignment a, License l where a.environmentId = :env and a.employeeId = :e and l.environmentId ="
                    + " a.environmentId and l.id = a.licenseId and l.skuName in ('Microsoft 365 E3', 'Microsoft 365 F3 (Frontline)') order by a.id", Object[].class, "e",
                    t.employee().getId()).orElse(null);
            if (row == null) return null;
            LicenseAssignment a = (LicenseAssignment) row[0];
            db.remove(a);
            db.flush();
            licenses.syncAssignedSeats(a.getLicenseId());
            return of("license_assigned:" + t.employee().getId() + ":" + a.getLicenseId(), "sku", (String) row[1]);
        });
        f.put("enterprise_app_unassigned", (ctx, t) -> {
            List<EnterpriseApp> apps = db.list("from EnterpriseApp a where a.environmentId = :env and a.assignmentRequired = true and a.enabled = true"
                    + " and a.name <> 'Microsoft 365' order by a.name, a.id", EnterpriseApp.class);
            for (EnterpriseApp app : ctx.rng().shuffle(apps)) {
                if (!entra.appAccess(app.getId(), t.employee().getId()).allowed()) {
                    return of("app_access:" + t.employee().getId() + ":" + app.getId(), "app", app.getName(), "appPortalId", app.getId());
                }
            }
            return null;
        });
        f.put("entra_role_request", (ctx, t) -> {
            if (db.count("select count(r) from EntraRoleAssignment r where r.environmentId = :env and r.employeeId = :e", "e", t.employee().getId()) > 0) return null;
            return of("entra_role:" + t.employee().getId() + ":Reports Reader");
        });
        f.put("password_never_expires_audit", (ctx, t) -> {
            t.employee().setAdPasswordNeverExpires(true);
            return of("password_policy_enforced:" + t.employee().getId());
        });
        // ── Microsoft 365 ──
        f.put("outlook_mailbox_full", (ctx, t) -> {
            ensureMailbox(t.employee().getId()).setUsedGB(49.8).setQuotaGB(50).setArchiveEnabled(false);
            return of("mailbox_has_space:" + t.employee().getId());
        });
        f.put("mail_forwarding_rule", (ctx, t) -> {
            String forward = ctx.rng().pickOf("archive.backup.mail@outlook.test", "m.reports-22@webmail.test");
            ensureMailbox(t.employee().getId()).setForwardingAddress(forward);
            return of("mailbox_no_forwarding:" + t.employee().getId(), "forward", forward);
        });
        f.put("shared_mailbox_request", (ctx, t) -> {
            Employee e = t.employee();
            ensureMailbox(e.getId());
            List<Employee> peers = db.top(12, "from Employee p where p.environmentId = :env and " + (e.getDepartmentId() == null ? "p.departmentId is null" : "p.departmentId = :dept")
                    + " and p.id <> :me and p.employmentStatus = 'ACTIVE' order by p.username, p.id", Employee.class,
                    e.getDepartmentId() == null ? new Object[] {"me", e.getId()} : new Object[] {"dept", e.getDepartmentId(), "me", e.getId()});
            if (peers.isEmpty()) return null;
            Employee d = ctx.rng().pick(peers);
            return of("mailbox_delegate:" + e.getId() + ":" + d.getUsername(), "delegate", d.getUsername());
        });
        // ── Windows / Intune ──
        f.put("windows_update_paused", (ctx, t) -> {
            t.device().setUpdatesPausedUntil(ctx.now().plusMillis(21 * DAY));
            return of("updates_not_paused:" + t.device().getId());
        });
        f.put("display_resolution_wrong", (ctx, t) -> {
            String bad = "1280 x 720";
            t.device().setDisplayResolution(bad);
            return of("display_resolution:" + t.device().getId() + ":1920_x_1080", "bad", bad);
        });
        f.put("night_light", (ctx, t) -> {
            t.device().setNightLightEnabled(true);
            return of("night_light_off:" + t.device().getId());
        });
        f.put("bluetooth_off", (ctx, t) -> {
            t.device().setBluetoothEnabled(false);
            return of("bluetooth_on:" + t.device().getId());
        });
        f.put("intune_unenrolled", (ctx, t) -> {
            t.device().setIntuneEnrolled(false);
            return of("intune_enrolled:" + t.device().getId());
        });
        f.put("intune_stale_checkin", (ctx, t) -> {
            t.device().setLastCheckIn(ctx.ago(15 * DAY));
            return of("checked_in_since:" + t.device().getId() + ":" + ctx.nowMs());
        });
        f.put("bitlocker_off", (ctx, t) -> {
            t.device().setEncryptionEnabled(false).setComplianceStatus("NONCOMPLIANT");
            return of("encryption_enabled:" + t.device().getId());
        });
        f.put("primary_user_wrong", (ctx, t) -> {
            Employee e = t.employee();
            Employee other = db.first("from Employee p where p.environmentId = :env and " + (e.getDepartmentId() == null ? "p.departmentId is null" : "p.departmentId = :dept")
                    + " and p.id <> :me and p.employmentStatus = 'ACTIVE' order by p.username, p.id", Employee.class,
                    e.getDepartmentId() == null ? new Object[] {"me", e.getId()} : new Object[] {"dept", e.getDepartmentId(), "me", e.getId()}).orElse(null);
            if (other == null) return null;
            t.device().setAssignedEmployeeId(other.getId());
            return of("primary_user:" + t.device().getId() + ":" + e.getId(), "wrong", other.getDisplayName());
        });
        // ── network ──
        f.put("wrong_static_ip", (ctx, t) -> {
            String badIp = "192.168.77." + (10 + (int) Math.floor(ctx.rng().next() * 200));
            t.device().setStaticIp(true).setIpAddress(badIp);
            return of("ip_dhcp:" + t.device().getId(), "badIp", badIp);
        });
        f.put("dhcp_client_stopped", stopped("Dhcp"));
        f.put("dns_client_stopped", stopped("Dnscache"));
        f.put("ethernet_cable_unplugged", (ctx, t) -> {
            t.device().setEthernetCableConnected(false);
            refresh(t.device());
            return of("cable_connected:" + t.device().getId());
        });
        f.put("proxy_setting", (ctx, t) -> {
            String path = s.cat().path("deviceIssues").path("registryProxyPath").asString();
            RegistryValue v = db.first("from RegistryValue r where r.environmentId = :env and r.deviceId = :d and r.path = :p and r.name = 'ProxyEnable'", RegistryValue.class,
                    "d", t.device().getId(), "p", path).orElse(null);
            if (v != null) v.setData("1");
            else db.persist(new RegistryValue(Db.env(), Ids.newId()).setDeviceId(t.device().getId()).setPath(path).setName("ProxyEnable").setType("REG_DWORD").setData("1"));
            return of("proxy_disabled:" + t.device().getId());
        });
        f.put("wifi_driver_missing", (ctx, t) -> {
            DeviceDriver d = driverRow(t.device().getId(), adapter("wifiEnabled"));
            if (d == null) return null;
            d.setProblemCode(28).setVersion("Not installed").setPreviousVersion(null);
            t.device().setEthernetCableConnected(false).setWifiEnabled(true);
            pnpEvent(ctx, t.device().getId(), d, 411, "failed to start. The drivers for this device are not installed (Code 28).");
            refresh(t.device());
            return of("driver_ok:" + d.getId() + "&&device_online:" + t.device().getId(), "driver", d.getFriendlyName(), "driverId", d.getId());
        });
        f.put("ethernet_driver_missing", (ctx, t) -> {
            DeviceDriver d = driverRow(t.device().getId(), adapter("ethernetEnabled"));
            if (d == null) return null;
            d.setProblemCode(28).setVersion("Not installed").setPreviousVersion(null);
            pnpEvent(ctx, t.device().getId(), d, 411, "failed to start. The drivers for this device are not installed (Code 28).");
            refresh(t.device());
            return of("driver_ok:" + d.getId() + "&&device_online:" + t.device().getId(), "driver", d.getFriendlyName(), "driverId", d.getId());
        });
        // ── print / GPO ──
        f.put("mapped_drive_gpo_unlinked", (ctx, t) -> {
            GroupPolicyObject gpo = gpo("Map Network Drives - Finance");
            OrganizationalUnit ou = ou(s.org().ouPath("Finance"));
            if (gpo == null || ou == null) return null;
            if (ctx.busy().contains(gpo.getId())) return null;
            List<GPOLink> links = db.list("from GPOLink l where l.environmentId = :env and l.gpoId = :g and l.ouId = :o", GPOLink.class, "g", gpo.getId(), "o", ou.getId());
            links.forEach(db::remove);
            return links.isEmpty() ? null : of("gpo_linked:" + gpo.getId() + ":" + ou.getId(), "gpoId", gpo.getId());
        });
        f.put("gpo_restriction_wrong_ou", (ctx, t) -> {
            GroupPolicyObject gpo = gpo("Desktop Restriction Policy - Standard Users");
            OrganizationalUnit ou = ou(s.org().ouPath("Finance"));
            if (gpo == null || ou == null || ctx.busy().contains(gpo.getId())) return null;
            if (db.count("select count(l) from GPOLink l where l.environmentId = :env and l.gpoId = :g and l.ouId = :o", "g", gpo.getId(), "o", ou.getId()) == 0) {
                db.persist(new GPOLink(Db.env(), Ids.newId()).setGpoId(gpo.getId()).setOuId(ou.getId()));
            }
            return of("gpo_not_linked:" + gpo.getId() + ":" + ou.getId(), "gpoId", gpo.getId());
        });
        f.put("printer_queue_stuck", (ctx, t) -> {
            Printer p = healthyPrinter(ctx);
            if (p == null) return null;
            p.setQueuedJobs(8 + (int) Math.floor(ctx.rng().next() * 20));
            return of("print_queue_clear:" + p.getId(), "printerId", p.getId(), "printer", p.getName());
        });
        f.put("printer_toner", consumables("Low Toner"));
        f.put("printer_fuser", consumables("Needs Maintenance"));
        f.put("printer_wrong_default", (ctx, t) -> {
            String deviceId = t.device().getId();
            settings.ensureDeviceSettings(deviceId);
            List<Printer> printers = db.list("from Printer p where p.environmentId = :env and p.status = 'Online' order by p.name, p.id", Printer.class);
            List<Printer> pair = ctx.rng().shuffle(printers.stream().filter(p -> !ctx.busy().contains(p.getId())).toList()).stream().limit(2).toList();
            if (pair.size() < 2) return null;
            db.list("from DevicePrinter x where x.environmentId = :env and x.deviceId = :d and x.printerId in :p", DevicePrinter.class, "d", deviceId, "p",
                    pair.stream().map(Printer::getId).toList()).forEach(db::remove);
            db.flush();
            db.list("from DevicePrinter x where x.environmentId = :env and x.deviceId = :d", DevicePrinter.class, "d", deviceId).forEach(x -> x.setIsDefault(false));
            db.persist(new DevicePrinter(Db.env(), Ids.newId()).setDeviceId(deviceId).setPrinterId(pair.get(0).getId()).setIsDefault(false));
            db.persist(new DevicePrinter(Db.env(), Ids.newId()).setDeviceId(deviceId).setPrinterId(pair.get(1).getId()).setIsDefault(true));
            return of("default_printer:" + deviceId + ":" + pair.get(0).getId(), "printer", pair.get(0).getName(), "printerId", pair.get(0).getId(), "wrongPrinter",
                    pair.get(1).getName());
        });
        f.put("printer_missing_on_device", (ctx, t) -> {
            String deviceId = t.device().getId();
            settings.ensureDeviceSettings(deviceId);
            Printer p = healthyPrinter(ctx);
            if (p == null) return null;
            db.list("from DevicePrinter x where x.environmentId = :env and x.deviceId = :d and x.printerId = :p", DevicePrinter.class, "d", deviceId, "p", p.getId())
                    .forEach(db::remove);
            return of("printer_connected:" + deviceId + ":" + p.getId(), "printerId", p.getId(), "printer", p.getName());
        });
        // ── security / services ──
        f.put("defender_stopped", stopped("WinDefend"));
        f.put("firewall_service_stopped", stopped("MpsSvc"));
        f.put("wuauserv_disabled", (ctx, t) -> {
            DeviceService svc = s.service(t.device().getId(), "wuauserv");
            if (svc == null) return null;
            svc.setStatus("Stopped").setStartType("Disabled");
            String id = t.device().getId();
            return of("service_running:" + id + ":wuauserv&&service_not_disabled:" + id + ":wuauserv");
        });
        f.put("rdp_disabled", (ctx, t) -> {
            t.device().setRemoteDesktopEnabled(false);
            return of("remote_desktop_enabled:" + t.device().getId());
        });
        f.put("local_admin_request", (ctx, t) -> {
            Employee e = t.employee();
            LocalUser u = localUser(t.device().getId(), e.getUsername());
            if (u != null) u.setIsLocalAdmin(false).setEnabled(true);
            else db.persist(new LocalUser(Db.env(), Ids.newId()).setDeviceId(t.device().getId()).setUsername(e.getUsername()).setFullName(e.getDisplayName()).setEnabled(true)
                    .setIsLocalAdmin(false));
            return of("local_admin:" + t.device().getId() + ":" + e.getUsername(), "exception", String.valueOf(1000 + (int) Math.floor(ctx.rng().next() * 8999)));
        });
        f.put("rogue_local_admin", (ctx, t) -> {
            String rogue = ctx.rng().pickOf("svc_tmp", "helpdesk2", "support_local");
            LocalUser u = localUser(t.device().getId(), rogue);
            if (u != null) u.setEnabled(true).setIsLocalAdmin(true);
            else db.persist(new LocalUser(Db.env(), Ids.newId()).setDeviceId(t.device().getId()).setUsername(rogue).setFullName("").setEnabled(true).setIsLocalAdmin(true));
            return of("not_local_admin:" + t.device().getId() + ":" + rogue, "rogue", rogue);
        });
        // ── drivers ──
        f.put("wifi_driver_regression", regression("wifiEnabled", "23.70.0.3", "23.60.0.10"));
        f.put("nic_regression", regression("ethernetEnabled", "12.19.3.0", "12.19.2.45"));
        f.put("audio_driver_outdated", (ctx, t) -> {
            DeviceDriver d = driverRow(t.device().getId(), x -> "AudioEndpoint".equals(x.getDeviceClass()));
            if (d == null) return null;
            d.setVersion("6.0.9400.1").setPreviousVersion(null).setDriverDate(Instant.parse("2025-08-12T00:00:00Z"));
            pnpEvent(ctx, t.device().getId(), d, 411, "failed to start (Code 10), driver 6.0.9400.1.");
            return of("driver_ok:" + d.getId(), "driver", d.getFriendlyName(), "driverId", d.getId());
        });
        f.put("bluetooth_device_disabled", (ctx, t) -> {
            DeviceDriver d = driverRow(t.device().getId(), x -> "Bluetooth".equals(x.getDeviceClass()));
            if (d == null) return null;
            d.setEnabled(false);
            return of("driver_ok:" + d.getId(), "driver", d.getFriendlyName(), "driverId", d.getId());
        });
        f.put("touchpad_driver_31", (ctx, t) -> {
            DeviceDriver d = driverRow(t.device().getId(), x -> "Mouse".equals(x.getDeviceClass()));
            if (d == null) return null;
            d.setProblemCode(31);
            pnpEvent(ctx, t.device().getId(), d, 411, "failed to load (Code 31).");
            return of("driver_ok:" + d.getId(), "driver", d.getFriendlyName(), "driverId", d.getId());
        });
        return f;
    }

    // ── helpers ──────────────────────────────────────────────────────────────────

    private FaultResult adWrongOu(ScenarioContext ctx, Picked t) {
        Employee e = t.employee();
        OrganizationalUnit right = e.getOrganizationalUnitId() == null ? null : db.find(OrganizationalUnit.class, e.getOrganizationalUnitId());
        boolean dept = e.getDepartmentId() != null && db.find(io.mrta.simulator.domain.model.Department.class, e.getDepartmentId()) != null;
        if (right == null || !dept) return null;
        var org = s.org();
        List<OrganizationalUnit> others = db.list("from OrganizationalUnit o where o.environmentId = :env and o.id <> :right and o.path in :paths order by o.path, o.id",
                OrganizationalUnit.class, "right", right.getId(), "paths", List.of(org.ouPath("Procurement"), org.ouPath("Legal and Compliance"), org.ouPath("Customer Service")));
        if (others.isEmpty()) return null;
        OrganizationalUnit wrong = ctx.rng().pick(others);
        e.setOrganizationalUnitId(wrong.getId());
        return of("employee_in_ou:" + e.getId() + ":" + right.getId(), "wrongOu", wrong.getPath(), "rightOu", right.getPath());
    }

    private GroupMembership deptGroup(Employee e) {
        return db.first("select m from GroupMembership m, SecurityGroup g where m.environmentId = :env and m.employeeId = :e and g.environmentId = m.environmentId"
                + " and g.id = m.groupId and g.name like 'Dept-%' order by m.id", GroupMembership.class, "e", e.getId()).orElse(null);
    }

    private SecurityGroup group(String name) {
        return db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n", SecurityGroup.class, "n", name).orElse(null);
    }

    private SecurityGroup dropMembership(String employeeId, String groupName) {
        SecurityGroup group = group(groupName);
        if (group == null) return null;
        db.list("from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", GroupMembership.class, "e", employeeId, "g", group.getId())
                .forEach(db::remove);
        return group;
    }

    /** deviceIssueService.ensureMailbox: a mailbox with a stable size derived from the employee id. */
    EmployeeMailbox ensureMailbox(String employeeId) {
        EmployeeMailbox m = db.first("from EmployeeMailbox m where m.environmentId = :env and m.employeeId = :e", EmployeeMailbox.class, "e", employeeId).orElse(null);
        if (m != null) return m;
        int h = 0;
        for (char c : employeeId.toCharArray()) h = (h * 31 + c) % 997;
        return db.persist(new EmployeeMailbox(Db.env(), Ids.newId()).setEmployeeId(employeeId).setUsedGB(8 + (h % 30)).setQuotaGB(50));
    }

    private Fault stopped(String service) {
        return (ctx, t) -> s.stopService(t.device().getId(), service) ? of("service_running:" + t.device().getId() + ":" + service) : null;
    }

    private void refresh(Device d) {
        db.flush();
        ops.refreshConnectivity(d.getId());
    }

    private Predicate<DeviceDriver> adapter(String adapter) {
        return d -> {
            JsonNode cd = DriverCatalog.device(s.cat(), d.getInstanceId());
            return cd != null && adapter.equals(cd.path("adapter").asString(null));
        };
    }

    private DeviceDriver driverRow(String deviceId, Predicate<DeviceDriver> match) {
        drivers.ensureDrivers(deviceId);
        return db.list("from DeviceDriver x where x.environmentId = :env and x.deviceId = :d and x.installed = true and x.enabled = true order by x.id", DeviceDriver.class,
                "d", deviceId).stream().filter(match).findFirst().orElse(null);
    }

    private void pnpEvent(ScenarioContext ctx, String deviceId, DeviceDriver d, int eventId, String message) {
        db.persist(new EventLogEntry(Db.env(), Ids.newId()).setDeviceId(deviceId).setTimestamp(ctx.minutesAgo(35)).setLevel("Error")
                .setSource("Microsoft-Windows-Kernel-PnP").setEventId(eventId).setMessage("Device " + d.getInstanceId() + " " + d.getFriendlyName() + ": " + message));
    }

    private Fault regression(String adapter, String bad, String base) {
        return (ctx, t) -> {
            DeviceDriver d = driverRow(t.device().getId(), adapter(adapter));
            if (d == null) return null;
            JsonNode v = DriverCatalog.version(s.cat(), d.getInstanceId(), bad);
            d.setVersion(bad).setPreviousVersion(base);
            if (v != null) d.setDriverDate(DeviceOps.catalogDate(v.path("date").asString()));
            if (adapter.equals("wifiEnabled")) t.device().setEthernetCableConnected(false);
            pnpEvent(ctx, t.device().getId(), d, 411, "problem started after driver " + bad + " installed.");
            refresh(t.device());
            return of("driver_ok:" + d.getId() + "&&device_online:" + t.device().getId(), "driver", d.getFriendlyName(), "driverId", d.getId());
        };
    }

    private GroupPolicyObject gpo(String name) {
        return db.first("from GroupPolicyObject g where g.environmentId = :env and g.name = :n", GroupPolicyObject.class, "n", name).orElse(null);
    }

    private OrganizationalUnit ou(String path) {
        return db.first("from OrganizationalUnit o where o.environmentId = :env and o.path = :p order by o.id", OrganizationalUnit.class, "p", path).orElse(null);
    }

    /** A printer that isn't already in trouble. */
    private Printer healthyPrinter(ScenarioContext ctx) {
        List<Printer> printers = db.list("from Printer p where p.environmentId = :env and p.status = 'Online' and p.spoolerRunning = true and p.queuedJobs = 0"
                + " and p.consumablesStatus = 'OK' order by p.name, p.id", Printer.class).stream().filter(p -> !ctx.busy().contains(p.getId())).toList();
        return printers.isEmpty() ? null : ctx.rng().pick(printers);
    }

    private Fault consumables(String status) {
        return (ctx, t) -> {
            Printer p = healthyPrinter(ctx);
            if (p == null) return null;
            p.setConsumablesStatus(status);
            return of("printer_consumables_ok:" + p.getId(), "printerId", p.getId(), "printer", p.getName());
        };
    }

    private LocalUser localUser(String deviceId, String username) {
        return db.first("from LocalUser u where u.environmentId = :env and u.deviceId = :d and u.username = :u", LocalUser.class, "d", deviceId, "u", username).orElse(null);
    }
}
