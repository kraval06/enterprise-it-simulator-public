package io.mrta.simulator.scenarios;

import static io.mrta.simulator.scenarios.BuiltScenario.data;
import static io.mrta.simulator.scenarios.ScenarioSupport.BAD_DNS;
import static io.mrta.simulator.scenarios.ScenarioSupport.FIREWALL_BLOCK_RULE;
import static io.mrta.simulator.scenarios.ScenarioSupport.escalate;
import static io.mrta.simulator.scenarios.ScenarioSupport.kind;
import static io.mrta.simulator.scenarios.ScenarioSupport.source;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.devices.DriverService;
import io.mrta.simulator.devices.RegistryService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.AssetMaintenanceEvent;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.FirewallRule;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.LocalUser;
import io.mrta.simulator.domain.model.NestedGroupMembership;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.RegistryValue;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.SignInLog;
import io.mrta.simulator.domain.model.SoftwareCatalogApp;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.onboarding.OnboardingStatusService;
import io.mrta.simulator.scenarios.ScenarioSupport.Target;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.tickets.ResolutionValidator;
import java.time.Instant;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;
import org.springframework.stereotype.Component;

/** The hand-written scenarios of scenarios/definitions.ts (the 34 before the factory ones), in the same order. */
@Component
class CoreScenarios implements ScenarioSource {

    private final ScenarioSupport s;
    private final Db db;
    private final DriverService drivers;
    private final DeviceService devices;
    private final DeviceOps ops;
    private final ShareAccessService shares;

    CoreScenarios(ScenarioSupport s, DriverService drivers, DeviceService devices, DeviceOps ops, ShareAccessService shares) {
        this.s = s;
        this.db = s.db();
        this.drivers = drivers;
        this.devices = devices;
        this.ops = ops;
        this.shares = shares;
    }

    @Override
    public Map<String, ScenarioDef.Creator> creators() {
        Map<String, ScenarioDef.Creator> c = new LinkedHashMap<>();
        c.put("account_lockout", this::accountLockout);
        c.put("account_expired", this::accountExpired);
        c.put("system_file_corruption", this::systemFileCorruption);
        c.put("display_driver_regression", this::displayDriverRegression);
        c.put("webcam_code10", this::webcamCode10);
        c.put("usb_storage_blocked", this::usbStorageBlocked);
        c.put("spooler_disabled", this::spoolerDisabled);
        c.put("new_hire_onboarding", this::newHireOnboarding);
        c.put("compromised_account", this::compromisedAccount);
        c.put("entra_device_disabled", this::entraDeviceDisabled);
        c.put("password_reset", this::passwordReset);
        c.put("account_disabled_return", this::accountDisabledReturn);
        c.put("entra_signin_blocked", this::entraSigninBlocked);
        c.put("print_spooler_stopped", this::printSpoolerStopped);
        c.put("printer_offline", this::printerOffline);
        c.put("software_install", this::softwareInstall);
        c.put("share_access_read", ctx -> shareAccessRequest(ctx, "READ"));
        c.put("device_offline", this::deviceOffline);
        c.put("dns_misconfigured", this::dnsMisconfigured);
        c.put("device_noncompliant", this::deviceNoncompliant);
        c.put("hardware_replacement", this::hardwareReplacement);
        c.put("software_failed_deployment", this::softwareFailedDeployment);
        c.put("software_license_required", this::softwareLicenseRequired);
        c.put("software_approval_group", this::softwareApprovalGroup);
        c.put("share_access_modify", ctx -> shareAccessRequest(ctx, "MODIFY"));
        c.put("domain_trust_failure", this::domainTrustFailure);
        c.put("local_admin_disabled", this::localAdminDisabled);
        c.put("bitlocker_recovery_rotation", this::bitlockerRecoveryRotation);
        c.put("lockout_and_password_reset", this::lockoutAndPasswordReset);
        c.put("firewall_block_rule", this::firewallBlockRule);
        c.put("network_multi_fault", this::networkMultiFault);
        c.put("windows_update_stalled", this::windowsUpdateStalled);
        c.put("compliance_multi_fault", this::complianceMultiFault);
        c.put("share_access_denied", this::shareAccessDenied);
        return c;
    }

    private static ScenarioTicket t(String type, String shortDescription, String description, String category, String subcategory, ScenarioTicket.Level p,
            String requester, String device, String source, String voice, String monitoring, String check) {
        return ScenarioTicket.of(type, shortDescription, description, category, subcategory, p, requester, device, null, source, voice, monitoring, check);
    }

    private void event(String deviceId, Instant at, String level, String source, int eventId, String message) {
        db.persist(new EventLogEntry(Db.env(), Ids.newId()).setDeviceId(deviceId).setTimestamp(at).setLevel(level).setSource(source).setEventId(eventId).setMessage(message));
    }

    private void signIn(String employeeId, Instant at, String app, String ip, String location, String result, String failure, boolean mfa) {
        SignInLog l = new SignInLog(Db.env(), Ids.newId()).setEmployeeId(employeeId).setApplication(app).setIpAddress(ip).setLocation(location).setResult(result)
                .setFailureReason(failure).setMfaUsed(mfa);
        if (at != null) l.setTimestamp(at);
        db.persist(l);
    }

    // ── Software helpers ──────────────────────────────────────────────────────────

    private record SoftwareTarget(Device device, Employee employee, SoftwareCatalogApp app) {
    }

    private SoftwareTarget pickSoftwareTarget(ScenarioContext ctx, Predicate<SoftwareCatalogApp> filter) {
        List<SoftwareCatalogApp> apps = db.list("from SoftwareCatalogApp a where a.environmentId = :env and a.availableInIntune = true order by a.name, a.id",
                SoftwareCatalogApp.class).stream().filter(filter).toList();
        if (apps.isEmpty()) return null;
        for (int attempt = 0; attempt < 12; attempt++) {
            Target target = s.pickDevice(ctx, "d.intuneEnrolled = true");
            if (target == null) return null;
            Set<String> installed = new HashSet<>(db.list("select i.appName from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d", String.class,
                    "d", target.device().getId()));
            List<SoftwareCatalogApp> candidates = apps.stream().filter(a -> !installed.contains(a.getName())).toList();
            if (!candidates.isEmpty()) return new SoftwareTarget(target.device(), target.employee(), ctx.rng().pick(candidates));
        }
        return null;
    }

    private String softwareDescription(Employee e, Device d, SoftwareCatalogApp app, String requirement) {
        return String.join("\n",
                "Employee " + e.getDisplayName() + " (" + e.getUsername() + ") requests " + app.getName() + " on " + kind(d) + " " + d.getHostname() + ".",
                "",
                "• Application: " + app.getName() + " " + app.getVersion() + " (" + app.getPublisher() + ") — from the " + s.org().o().shortName() + " software catalog",
                "• Target computer: " + d.getHostname() + " (primary user " + e.getDisplayName() + ")",
                "• Available in Intune: Yes — Intune > Devices > " + d.getHostname() + " > Deploy app",
                "• License / approval: " + requirement,
                "• Expected result: Intune reports the deployment as Succeeded and " + app.getName() + " appears in " + d.getHostname() + "'s installed apps.");
    }

    private record LicenseCount(String id, String skuName, int totalSeats, long assignedSeats, long available) {
    }

    private LicenseCount licenseCount(License l) {
        long assigned = db.count("select count(a) from LicenseAssignment a where a.environmentId = :env and a.licenseId = :l", "l", l.getId());
        return new LicenseCount(l.getId(), l.getSkuName(), l.getTotalSeats(), assigned, l.getTotalSeats() - assigned);
    }

    private License licenseBySku(String sku) {
        return db.first("from License l where l.environmentId = :env and l.skuName = :s", License.class, "s", sku).orElse(null);
    }

    // ── Share helpers ─────────────────────────────────────────────────────────────

    private String shareRequestDescription(Employee e, FileShare share, String level, String current, String extra) {
        SecurityGroup group = shares.approvedGroupFor(share.getId(), level);
        List<String> lines = new ArrayList<>(List.of(
                "Employee " + e.getDisplayName() + " (" + e.getUsername() + ") requires " + ShareAccessService.ACCESS_LABEL.get(level) + " access to the " + share.getName()
                        + " shared drive at " + share.getUncPath() + ".",
                "",
                "• Network share: " + share.getName() + " (" + share.getUncPath() + ")",
                "• Required access level: " + ShareAccessService.ACCESS_LABEL.get(level),
                "• Approved access group: " + (group != null ? group.getName() : "see share permissions"),
                "• Current effective access: " + ShareAccessService.ACCESS_LABEL.get(current),
                "• Expected effective access: " + ShareAccessService.ACCESS_LABEL.get(level) + " — no more, no less"));
        if (extra != null && !extra.isEmpty()) {
            lines.add("");
            lines.add(extra);
        }
        return String.join("\n", lines);
    }

    private record ShareRequest(Employee employee, FileShare share, String current) {
    }

    private ShareRequest pickShareRequest(ScenarioContext ctx, String level) {
        List<FileShare> all = db.list("from FileShare f where f.environmentId = :env order by f.name, f.id", FileShare.class);
        if (all.isEmpty()) return null;
        for (int attempt = 0; attempt < 25; attempt++) {
            Employee employee = s.pickEmployee(ctx, "e.adEnabled = true");
            if (employee == null) return null;
            FileShare share = ctx.rng().pick(all);
            if (ctx.busy().contains(share.getId() + employee.getId())) continue;
            var access = shares.effectiveShareAccess(employee.getId(), share.getId());
            if (ShareAccessService.ACCESS_RANK.get(access.level()) < ShareAccessService.ACCESS_RANK.get(level) && access.deniedBy().isEmpty()) {
                return new ShareRequest(employee, share, access.level());
            }
        }
        return null;
    }

    // ── Scenarios ─────────────────────────────────────────────────────────────────

    private BuiltScenario accountLockout(ScenarioContext ctx) {
        Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and e.adLockedOut = false");
        if (employee == null) return null;
        int bad = ctx.rng().intBetween(5, 8);
        employee.setAdLockedOut(true).setAdBadPasswordCount(bad);
        s.audit(ctx, "SIMULATED_FAULT", "Employee", employee.getId(), employee.getUsername() + " locked out after " + bad + " bad password attempts");
        var p = escalate(employee, "P2", "Low", "High");
        return new BuiltScenario(data("employeeId", employee.getId()), t("INC", employee.getDisplayName() + " is locked out of their AD account",
                employee.getDisplayName() + " (" + employee.getUsername() + ") cannot sign in to their workstation — \"The referenced account is currently locked out\" after "
                        + bad + " failed sign-in attempts. Unlock the AD account.",
                "Account Management", "Lockout", p, employee.getId(), null, source(ctx),
                "Hi, I keep getting \"account locked out\" when I try to sign in. I'm not sure how many times I tried my password before this happened. Can someone unlock it?",
                null, "account_unlocked:" + employee.getId()));
    }

    private BuiltScenario accountExpired(ScenarioContext ctx) {
        Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and e.adLockedOut = false and e.adAccountExpires is null");
        if (employee == null) return null;
        Instant expired = ctx.ago(ScenarioSupport.DAY);
        employee.setAdAccountExpires(expired);
        s.audit(ctx, "SIMULATED_FAULT", "Employee", employee.getId(), employee.getUsername() + ": AD account expired " + LegacyFormat.localeDate(expired));
        var p = escalate(employee, "P3", "Low", "High");
        return new BuiltScenario(data("employeeId", employee.getId()), t("INC", employee.getDisplayName() + " can't sign in — \"Your account has expired\"",
                employee.getDisplayName() + " (" + employee.getUsername() + ") is a contractor whose engagement was extended last month. Since this morning, signing in to their"
                        + " workstation fails with \"Your account has expired. Please contact your system administrator.\" The account isn't locked out. HR confirms the contract"
                        + " now runs until June 30 next year.",
                "Account Management", "Account Expired", p, employee.getId(), null, source(ctx),
                "Windows says my account has expired. My contract was extended — HR said they'd sort it out with IT. Outlook on my phone still works, oddly.", null,
                "account_not_expired:" + employee.getId()));
    }

    private BuiltScenario systemFileCorruption(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.systemFilesCorrupt = false and d.componentStoreCorrupt = false");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        device.setSystemFilesCorrupt(true).setComponentStoreCorrupt(true);
        event(device.getId(), ctx.minutesAgo(180), "Error", "Microsoft-Windows-WindowsUpdateClient", 20,
                "Installation Failure: Windows failed to install the following update with error 0x800F081F: 2026-10 Cumulative Update for Windows 11 for x64-based Systems (KB5066835).");
        event(device.getId(), ctx.minutesAgo(95), "Error", "Application Error", 1000,
                "Faulting application name: StartMenuExperienceHost.exe, version: 10.0.22621.3672, faulting module name: twinapi.appcore.dll, exception code: 0xc0000005.");
        event(device.getId(), ctx.minutesAgo(40), "Error", "Application Error", 1000,
                "Faulting application name: SystemSettings.exe, faulting module name: Windows.UI.Xaml.dll, exception code: 0xc000027b.");
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": protected system files and component store corrupted (interrupted update)");
        var p = escalate(employee, "P3", "Medium", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC", "Start menu and Settings crash on " + device.getHostname(),
                employee.getDisplayName() + " reports that since an update was interrupted by a power cut yesterday, the Start menu flashes and closes and the Settings app"
                        + " crashes on launch on " + device.getHostname() + ". Windows Update also fails to install the October cumulative update. Restarting hasn't helped."
                        + " The device is online and reachable.",
                "Windows", "Operating System", p, employee.getId(), device.getId(), source(ctx),
                "The Start button does nothing — the menu blinks and vanishes — and Settings closes straight away. It started after my " + kind(device)
                        + " lost power mid-update.",
                null, "system_files_healthy:" + device.getId()));
    }

    private DeviceDriver driver(String deviceId, String deviceClass) {
        return db.first("from DeviceDriver x where x.environmentId = :env and x.deviceId = :d and x.deviceClass = :c and x.installed = true and x.enabled = true"
                + " and x.problemCode = 0 order by x.id", DeviceDriver.class, "d", deviceId, "c", deviceClass).orElse(null);
    }

    private BuiltScenario displayDriverRegression(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.deviceType = 'WINDOWS_LAPTOP'");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        drivers.ensureDrivers(device.getId());
        DeviceDriver driver = driver(device.getId(), "Display");
        if (driver == null || !"31.0.101.5186".equals(driver.getVersion())) return null;
        driver.setPreviousVersion(driver.getVersion()).setVersion("31.0.101.5333").setDriverDate(Instant.parse("2026-08-18T00:00:00Z"));
        event(device.getId(), ctx.ago(14 * 3_600_000L), "Information", "Microsoft-Windows-Kernel-PnP", 400,
                "Device " + driver.getInstanceId() + " was configured. Driver version 31.0.101.5333.");
        event(device.getId(), ctx.minutesAgo(50), "Warning", "Display", 4101, "Display driver igfxn stopped responding and has successfully recovered.");
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": display driver updated to known-bad 31.0.101.5333");
        var p = escalate(employee, "P3", "Medium", "High");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "driverId", driver.getId()),
                t("INC", "External monitors black on " + device.getHostname() + " after driver update",
                        employee.getDisplayName() + "'s two external monitors on their USB-C dock stopped working this morning; the laptop screen flickers every few minutes."
                                + " The laptop installed a graphics driver update overnight. Other docks on the floor work with other laptops.",
                        "Hardware", "Display", p, employee.getId(), device.getId(), source(ctx),
                        "Both my monitors are just black since this morning. I tried another cable and another dock. My laptop screen keeps flickering too.", null,
                        "driver_ok:" + driver.getId()));
    }

    private BuiltScenario webcamCode10(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.deviceType = 'WINDOWS_LAPTOP'");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        drivers.ensureDrivers(device.getId());
        DeviceDriver cam = driver(device.getId(), "Camera");
        if (cam == null) return null;
        cam.setProblemCode(10);
        event(device.getId(), ctx.minutesAgo(30), "Error", "Microsoft-Windows-Kernel-PnP", 411,
                "Device " + cam.getInstanceId() + " had a problem starting. Problem: 0xA (CM_PROB_FAILED_START). Problem Status: 0xC0000001.");
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": Integrated Webcam fails to start (Code 10)");
        var p = escalate(employee, "P4", "Low", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "driverId", cam.getId()),
                t("INC", "Camera not detected in Teams on " + device.getHostname(),
                        employee.getDisplayName() + " says Teams shows \"We can't find a camera\" on " + device.getHostname()
                                + ". The privacy shutter is open, and the Camera app says no camera is attached. It worked last week.",
                        "Hardware", "Webcam", p, employee.getId(), device.getId(), source(ctx),
                        "Teams can't find my camera and the Camera app says there isn't one. The shutter's open — I checked twice.", null, "driver_ok:" + cam.getId()));
    }

    private BuiltScenario usbStorageBlocked(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.deviceType = 'WINDOWS_LAPTOP' and not exists (select 1 from RegistryValue r where r.environmentId = d.environmentId"
                + " and r.deviceId = d.id and r.path = :usbPath and r.name = 'Start')", "usbPath", RegistryService.USBSTOR_PATH);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        db.persist(new RegistryValue(Db.env(), Ids.newId()).setDeviceId(device.getId()).setPath(RegistryService.USBSTOR_PATH).setName("Start").setType("REG_DWORD").setData("4"));
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": USBSTOR Start set to 4 by a hardening script");
        var p = escalate(employee, "P3", "Low", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("REQ",
                "Approved exception: enable USB storage on " + device.getHostname(),
                employee.getDisplayName() + " audits inventory-scanner memory cards using the laptop's built-in SD card reader. Since last month's hardening script ran, inserted cards"
                        + " don't appear in File Explorer. IT Security approved a USB-storage exception for " + device.getHostname()
                        + " (SEC-EXC-2291). Re-enable USB mass storage on this device only — don't change Group Policy.",
                "Windows", "Device Configuration", p, employee.getId(), device.getId(), "SELF_SERVICE_PORTAL",
                "The SD card reader doesn't do anything since that security update. Security signed off on my exception — ticket SEC-EXC-2291.", null,
                "usb_storage_enabled:" + device.getId()));
    }

    private BuiltScenario spoolerDisabled(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "exists (select 1 from DeviceService v where v.environmentId = d.environmentId and v.deviceId = d.id and v.serviceName = 'Spooler'"
                + " and v.status = 'Running' and v.startType <> 'Disabled')");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        s.service(device.getId(), "Spooler").setStatus("Stopped").setStartType("Disabled");
        event(device.getId(), ctx.ago(3 * 3_600_000L), "Information", "Service Control Manager", 7040,
                "The start type of the Print Spooler service was changed from auto start to disabled.");
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": Print Spooler disabled by mitigation script");
        var p = escalate(employee, "P3", "Medium", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC",
                "Can't print from " + device.getHostname() + " — no printers listed",
                employee.getDisplayName() + " can't print anything from " + device.getHostname() + "; every app's print dialog shows no printers. Colleagues print to the"
                        + " same printers fine. A security mitigation script ran on some machines overnight.",
                "Printing", "Print Spooler", p, employee.getId(), device.getId(), source(ctx), "All my printers vanished. Restarting didn't bring them back.", null,
                "service_running:" + device.getId() + ":Spooler&&service_not_disabled:" + device.getId() + ":Spooler"));
    }

    private static final List<String> FIRST = List.of("Priya", "Marcus", "Elena", "Tomasz", "Aisha", "Daniel", "Mei", "Oluwaseun", "Sofia", "Rafael", "Hannah", "Kenji");
    private static final List<String> LAST = List.of("Okafor", "Lindqvist", "Ramirez", "Nakamura", "Brennan", "Haddad", "Kowalski", "Mensah", "Duarte", "Fitzgerald", "Iyer",
            "Volkov");

    private BuiltScenario newHireOnboarding(ScenarioContext ctx) {
        List<Department> depts = db.list("from Department x where x.environmentId = :env order by x.name, x.id", Department.class).stream()
                .filter(d -> !ctx.busy().contains(d.getId())).toList();
        Set<String> groups = new HashSet<>(db.list("select g.name from SecurityGroup g where g.environmentId = :env", String.class));
        List<Department> eligible = depts.stream().filter(d -> groups.contains(OnboardingStatusService.departmentGroupName(d.getName()))).toList();
        long laptops = db.count("select count(a) from Asset a where a.environmentId = :env and a.category = 'LAPTOP' and a.status = 'IN_STORAGE'");
        License license = licenseBySku("Microsoft 365 E3");
        if (eligible.isEmpty() || laptops == 0 || license == null) return null;
        Department dept = ctx.rng().pick(eligible);
        Employee manager = s.pickEmployee(ctx, "e.departmentId = :dept and e.adEnabled = true", "dept", dept.getId());
        if (manager == null) return null;
        String firstName = "";
        String lastName = "";
        for (int i = 0; i < 20; i++) {
            firstName = ctx.rng().pick(FIRST);
            lastName = ctx.rng().pick(LAST);
            String username = (firstName.charAt(0) + lastName).toLowerCase(Locale.ROOT);
            if (db.count("select count(e) from Employee e where e.environmentId = :env and (e.username = :u or (e.firstName = :f and e.lastName = :l))", "u", username, "f",
                    firstName, "l", lastName) == 0) break;
            firstName = "";
        }
        if (firstName.isEmpty()) return null;
        String title = ctx.rng().pickOf("Analyst", "Coordinator", "Specialist", "Administrator");
        LocalDate startDay = ctx.now().plusMillis(3 * ScenarioSupport.DAY).atZone(LegacyFormat.zone()).toLocalDate();
        String start = startDay.format(DateTimeFormatter.ofPattern("EEEE, MMMM d", Locale.US));
        String group = OnboardingStatusService.departmentGroupName(dept.getName());
        return new BuiltScenario(data("employeeId", manager.getId(), "departmentId", dept.getId()), ScenarioTicket.of("REQ",
                "Onboarding: " + firstName + " " + lastName + ", " + dept.getName() + " " + title + ", starts " + start,
                "HR onboarding request. New hire: " + firstName + " " + lastName + ", job title \"" + dept.getName() + " " + title + "\", department " + dept.getName()
                        + ", reporting to " + manager.getDisplayName() + ". Start date " + start + ". Needs: AD account in OU=" + dept.getName() + " and the " + group
                        + " group, a " + license.getSkuName() + " license, and a laptop from storage checked out to them and enrolled in Intune (domain-joined) before day one.",
                "Onboarding and Offboarding", "New Hire", new ScenarioTicket.Level("P3", "Low", "Medium"), manager.getId(), null, null, "SELF_SERVICE_PORTAL",
                firstName + " starts " + start + ". Could everything be ready for their first morning — account, email and a laptop? Thanks!", null,
                "onboarded:" + firstName + ":" + lastName + ":" + dept.getId() + ":" + license.getId() + ":" + ctx.nowMs()));
    }

    private BuiltScenario compromisedAccount(ScenarioContext ctx) {
        Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and e.adLockedOut = false and e.entraEnabled = true and e.entraSignInBlocked = false"
                + " and e.adPasswordLastSet < :now", "now", ctx.now());
        if (employee == null) return null;
        long since = ctx.nowMs();
        int a = ctx.rng().intBetween(100, 250);
        int b = ctx.rng().intBetween(2, 250);
        String ip = "185.220." + a + "." + b;
        String location = ctx.rng().pickOf("Lagos, NG", "Bucharest, RO", "Hanoi, VN", "Minsk, BY");
        for (int i = 0; i < 4; i++) {
            signIn(employee.getId(), Instant.ofEpochMilli(since - (40 - i * 3) * 60_000L), "Microsoft 365", ip, location, "Failure",
                    "Invalid username or password (AADSTS50126)", false);
        }
        signIn(employee.getId(), Instant.ofEpochMilli(since - 25 * 60_000L), "Microsoft 365", ip, location, "Success", null, false);
        s.audit(ctx, "SIMULATED_FAULT", "Employee", employee.getId(), employee.getUsername() + ": suspicious successful sign-in from " + location + " (" + ip + ")");
        var p = escalate(employee, "P2", "High", "High");
        return new BuiltScenario(data("employeeId", employee.getId()), t("INC", "Suspicious sign-in for " + employee.getDisplayName() + " from " + location,
                "Identity Protection flagged a successful sign-in to Microsoft 365 for " + employee.getDisplayName() + " (" + employee.getUsername() + ") from " + location + " ("
                        + ip + "), following four failed attempts from the same address. " + employee.getDisplayName()
                        + " is in the office today and says they clicked a \"shared document\" link in an email yesterday. Contain the account.",
                "Security", "Compromised Account", p, employee.getId(), null, "MONITORING_ALERT",
                "I got an email saying someone signed in as me from " + location + "?! I did open a weird document link yesterday... what do I do?",
                "Risky sign-in: " + employee.getUsername() + " from " + ip + " (" + location + "), no MFA, after 4 failures.",
                "password_reset:" + employee.getId() + ":" + since + "&&sessions_revoked:" + employee.getId() + ":" + since));
    }

    private BuiltScenario entraDeviceDisabled(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.entraDeviceEnabled = true and d.complianceStatus = 'COMPLIANT' and d.intuneEnrolled = true and exists (select 1 from"
                + " GroupMembership m, SecurityGroup g where m.environmentId = e.environmentId and m.employeeId = e.id and g.environmentId = m.environmentId"
                + " and g.id = m.groupId and g.name in ('Dept-Operations', 'Dept-Transportation'))");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        device.setEntraDeviceEnabled(false);
        // The app's name in this environment (renamed in the rebrand; older environments keep the former name).
        String dispatch = ScenarioSupport.lobAppName(db, ScenarioSupport.DISPATCH_APP);
        signIn(employee.getId(), null, dispatch, device.getIpAddress() != null ? device.getIpAddress() : "10.20.0.10", s.org().o().shortName() + " HQ",
                "Failure", "Device " + device.getHostname() + " is disabled in Entra ID — Conditional Access requires a compliant device (AADSTS135011)", false);
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": Entra device object disabled");
        var p = escalate(employee, "P2", "Medium", "High");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC",
                dispatch + " says " + device.getHostname() + " isn't allowed",
                employee.getDisplayName() + " can no longer open " + dispatch + " on " + device.getHostname()
                        + ": \"Your device is disabled. Contact your administrator.\" Other apps still work and Intune reports the device compliant. Restore access.",
                "Entra ID", "Device Registration", p, employee.getId(), device.getId(), source(ctx),
                "Dispatch won't let me in from my " + kind(device) + " — it says my device is disabled. I need it for the morning schedule.", null,
                "entra_device_enabled:" + device.getId()));
    }

    private BuiltScenario passwordReset(ScenarioContext ctx) {
        Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and e.adLockedOut = false and e.adPasswordLastSet < :now", "now", ctx.now());
        if (employee == null) return null;
        long since = ctx.nowMs();
        employee.setAdBadPasswordCount(2);
        var p = escalate(employee, "P3", "Low", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId()), t("REQ", "Password reset for " + employee.getDisplayName(),
                employee.getDisplayName() + " (" + employee.getUsername() + ") forgot their domain password after returning from a long weekend. Identity verified by callback"
                        + " to extension " + employee.getPhoneExtension() + ". Reset the AD password (the employee will change it at next logon).",
                "Account Management", "Password Reset", p, employee.getId(), null, source(ctx),
                "I've completely blanked on my password. I haven't locked myself out yet — can you reset it for me?", null,
                "password_reset:" + employee.getId() + ":" + since));
    }

    private BuiltScenario accountDisabledReturn(ScenarioContext ctx) {
        Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and e.adLockedOut = false");
        if (employee == null) return null;
        employee.setAdEnabled(false).setEntraEnabled(false);
        s.audit(ctx, "SIMULATED_FAULT", "Employee", employee.getId(), employee.getUsername() + " AD account left disabled after leave");
        var p = escalate(employee, "P2", "Low", "High");
        return new BuiltScenario(data("employeeId", employee.getId()), t("INC", employee.getDisplayName() + " cannot sign in — account disabled",
                employee.getDisplayName() + " (" + employee.getUsername() + ") returned from extended leave and cannot sign in to any system. The AD account was disabled during"
                        + " the leave and was not re-enabled on return. HR confirms they are active again.",
                "Account Management", "Disabled Account", p, employee.getId(), null, source(ctx),
                "I just came back from leave and I can't log into my computer at all — it says my account is disabled.", null,
                "account_unlocked:" + employee.getId()));
    }

    private BuiltScenario entraSigninBlocked(ScenarioContext ctx) {
        Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and e.entraEnabled = true and e.entraSynced = true and e.entraSignInBlocked = false");
        if (employee == null) return null;
        employee.setEntraSignInBlocked(true);
        signIn(employee.getId(), null, "Office 365 Exchange Online", "203.0.113.77", "Lisbon, Portugal", "Failure", "Sign-in blocked by Conditional Access", true);
        s.audit(ctx, "SIMULATED_FAULT", "Employee", employee.getId(), employee.getUsername() + " sign-in blocked after risky sign-in alert");
        var p = escalate(employee, "P2", "Low", "High");
        return new BuiltScenario(data("employeeId", employee.getId()), t("INC", employee.getDisplayName() + " blocked from Microsoft 365 sign-in",
                employee.getDisplayName() + " (" + employee.getUsername() + ") is travelling for a conference and was blocked from signing in to Microsoft 365 after a risky"
                        + " sign-in alert from Lisbon, Portugal. IT Security reviewed the sign-in logs and confirmed it was the employee (MFA was completed). Remove the sign-in"
                        + " block in Entra ID.",
                "Identity", "Conditional Access", p, employee.getId(), null, "EMAIL",
                "I'm at the industry conference in Lisbon and Outlook says my sign-in was blocked. Security already called me to confirm it was me — can you turn it back on?",
                null, "entra_signin_allowed:" + employee.getId()));
    }

    private BuiltScenario printSpoolerStopped(ScenarioContext ctx) {
        for (int i = 0; i < 6; i++) {
            Target target = s.pickDevice(ctx);
            if (target == null) return null;
            Device device = target.device();
            Employee employee = target.employee();
            if (!s.stopService(device.getId(), "Spooler")) continue;
            s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": Print Spooler stopped");
            var p = escalate(employee, "P3", "Medium", "Medium");
            return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC", "Nothing will print from " + device.getHostname(),
                    employee.getDisplayName() + " reports nothing will print from " + device.getHostname() + ". Jobs never reach the printer; the Print Spooler service on the"
                            + " workstation appears to have stopped, possibly after a Windows Update.",
                    "Printers", "Spooler", p, employee.getId(), device.getId(), source(ctx),
                    "Nothing I send to the printer is coming out. Can someone take a look at my machine (" + device.getHostname() + ")?", null,
                    "service_running:" + device.getId() + ":Spooler"));
        }
        return null;
    }

    private BuiltScenario printerOffline(ScenarioContext ctx) {
        List<Printer> printers = db.list("from Printer p where p.environmentId = :env and p.status = 'Online' and p.spoolerRunning = true order by p.name, p.id", Printer.class)
                .stream().filter(p -> !ctx.busy().contains(p.getId())).toList();
        if (printers.isEmpty()) return null;
        Printer printer = ctx.rng().pick(printers);
        Employee requester = s.pickEmployee(ctx);
        if (requester == null) return null;
        printer.setStatus("Offline");
        s.audit(ctx, "SIMULATED_FAULT", "Printer", printer.getId(), printer.getName() + " went offline");
        return new BuiltScenario(data("employeeId", requester.getId(), "printerId", printer.getId()), t("INC", printer.getName() + " is offline",
                printer.getName() + " (" + printer.getModel() + ", " + printer.getIpAddress() + ") in " + printer.getLocation()
                        + " is showing Offline and cannot be reached from any workstation. Multiple employees nearby are affected.",
                "Printers", "Connectivity", new ScenarioTicket.Level("P3", "Medium", "Medium"), requester.getId(), null, source(ctx),
                "The printer in " + printer.getLocation() + " (" + printer.getName() + ") isn't working for anyone over here, it just shows offline.", null,
                "printer_online:" + printer.getId()));
    }

    private static boolean freeApp(SoftwareCatalogApp a) {
        return a.getRequiredLicenseSku() == null && a.getRequiredGroupName() == null;
    }

    private BuiltScenario softwareInstall(ScenarioContext ctx) {
        SoftwareTarget target = pickSoftwareTarget(ctx, CoreScenarios::freeApp);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        SoftwareCatalogApp app = target.app();
        var p = escalate(employee, "P4", "Low", "Low");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "appId", app.getId()), t("REQ",
                employee.getDisplayName() + " requests " + app.getName() + " on " + device.getHostname(),
                softwareDescription(employee, device, app, "None required (free catalog app)"), "Software", "Installation", p, employee.getId(), device.getId(),
                "SELF_SERVICE_PORTAL",
                "Could you install " + app.getName() + " on my " + kind(device) + " (" + device.getHostname() + ")? I need it for my work this week. Thanks!", null,
                "software_installed:" + device.getId() + ":" + app.getId()));
    }

    private BuiltScenario shareAccessRequest(ScenarioContext ctx, String level) {
        ShareRequest req = pickShareRequest(ctx, level);
        if (req == null) return null;
        Employee employee = req.employee();
        FileShare share = req.share();
        boolean read = level.equals("READ");
        var p = read ? escalate(employee, "P4", "Low", "Low") : escalate(employee, "P3", "Low", "Medium");
        String extra = read ? "Approved by the share owner. Grant the narrowest access that satisfies the request."
                : "Joining a cross-department project; approved by the share owner. Do not grant Full Control.";
        String voice = read
                ? "I need to open some files on the " + share.getName() + " drive (" + share.getUncPath() + ") — just to read them. I get \"Access is denied\" right now."
                : "I've been added to a project that keeps its working files on " + share.getUncPath() + ". I need to be able to edit and save files there.";
        return new BuiltScenario(data("employeeId", employee.getId(), "shareId", share.getId(), "level", level), t("REQ",
                employee.getDisplayName() + " needs " + (read ? "Read" : "Modify") + " access to " + share.getUncPath(),
                shareRequestDescription(employee, share, level, req.current(), extra), "File Services", "Permissions", p, employee.getId(), null, "SELF_SERVICE_PORTAL",
                voice, null, "share_access:" + employee.getId() + ":" + share.getId() + ":" + level));
    }

    private BuiltScenario deviceOffline(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        device.setEthernetEnabled(false).setWifiEnabled(false).setOnlineStatus("OFFLINE");
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": network adapters disabled");
        var p = escalate(employee, "P2", "Medium", "High");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC", device.getHostname() + " will not connect to the network",
                employee.getDisplayName() + "'s " + kind(device) + " (" + device.getHostname() + ") will not connect to the network. Ethernet reports \"Network cable"
                        + " unplugged\" and Wi-Fi is unavailable. Both adapters appear to be disabled.",
                "Networking", "Connectivity", p, employee.getId(), device.getId(), source(ctx),
                "My " + kind(device) + " (" + device.getHostname() + ") suddenly can't get online — no internet, no shared drives. I restarted it twice already.", null,
                "device_online:" + device.getId()));
    }

    private BuiltScenario dnsMisconfigured(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.dnsServers = :dns", "dns", ResolutionValidator.CORPORATE_DNS);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        device.setDnsServers(BAD_DNS);
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": DNS servers changed to " + BAD_DNS);
        var p = escalate(employee, "P3", "Medium", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC", device.getHostname() + " cannot reach internal resources",
                device.getHostname() + " can reach the internet but cannot resolve internal hostnames like " + s.org().srv("FS01")
                        + ". ipconfig /all shows public DNS servers instead of the corporate DNS servers.",
                "Networking", "DNS", p, employee.getId(), device.getId(), source(ctx),
                "I can browse the internet fine but I can't get to any internal sites or shared drives from " + device.getHostname() + ".", null,
                "dns_correct:" + device.getId()));
    }

    private BuiltScenario deviceNoncompliant(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.complianceStatus = 'COMPLIANT' and d.encryptionEnabled = true and d.intuneEnrolled = true");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        String fault = ctx.rng().pickOf("encryption", "defender", "firewall");
        if (fault.equals("encryption")) device.setEncryptionEnabled(false);
        else if (!s.stopService(device.getId(), fault.equals("defender") ? "WinDefend" : "MpsSvc")) return null;
        s.setCompliance(device.getId());
        String symptom = switch (fault) {
            case "encryption" -> "BitLocker drive encryption is reported disabled";
            case "defender" -> "Microsoft Defender Antivirus (WinDefend) is not running";
            default -> "Windows Defender Firewall (MpsSvc) is not running";
        };
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": " + symptom);
        var p = escalate(employee, "P2", "Medium", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "fault", fault), t("INC",
                device.getHostname() + " flagged noncompliant in Intune",
                device.getHostname() + " is Noncompliant in Intune after its last check-in: " + symptom + ", which fails its compliance policy. " + employee.getDisplayName()
                        + " may lose access to Conditional Access-protected resources until it is fixed and the device checks in again.",
                "Intune", "Compliance", p, employee.getId(), device.getId(), "MONITORING_ALERT",
                "IT messaged me that my " + kind(device) + " (" + device.getHostname() + ") is noncompliant and I might lose email access. I don't know what changed.",
                "Compliance drift detected on " + device.getHostname() + " during scheduled check-in: " + symptom + ".", "device_compliant:" + device.getId()));
    }

    private BuiltScenario hardwareReplacement(ScenarioContext ctx) {
        long spare = db.count("select count(a) from Asset a where a.environmentId = :env and a.status = 'IN_STORAGE' and a.category in ('LAPTOP', 'DESKTOP')");
        if (spare == 0) return null;
        List<Object[]> rows = db.list("select a, e from Asset a join Employee e on e.environmentId = a.environmentId and e.id = a.assignedEmployeeId"
                + " where a.environmentId = :env and a.status = 'IN_USE' and a.category in ('LAPTOP', 'DESKTOP') and e.employmentStatus = 'ACTIVE'"
                + " order by a.assetTag, a.id", Object[].class);
        List<Object[]> assets = rows.stream().filter(r -> {
            Asset a = (Asset) r[0];
            Employee e = (Employee) r[1];
            return !ctx.busy().contains(a.getId()) && !ctx.busy().contains(e.getId()) && !(a.getDeviceId() != null && ctx.busy().contains(a.getDeviceId()));
        }).toList();
        if (assets.isEmpty()) return null;
        Object[] picked = ctx.rng().pick(assets);
        Asset asset = (Asset) picked[0];
        Employee employee = (Employee) picked[1];
        String reason = ctx.rng().pickOf("will not power on — diagnostics indicate a motherboard failure", "has a cracked screen after being dropped",
                "suffered liquid damage and will not boot", "has a swollen battery and is unsafe to use");
        asset.setStatus("IN_REPAIR").setNotes("Reported by employee: device " + reason + ".");
        db.persist(new AssetMaintenanceEvent(Db.env(), Ids.newId()).setAssetId(asset.getId()).setEventType("Repair").setNotes("Pulled from service: " + reason + ".")
                .setPerformedBy(ctx.actor().displayName()));
        var p = escalate(employee, "P2", "Medium", "High");
        String label = "LAPTOP".equals(asset.getCategory()) ? "laptop" : "desktop";
        return new BuiltScenario(data("employeeId", employee.getId(), "assetId", asset.getId()), ScenarioTicket.of("REQ",
                employee.getDisplayName() + " needs a replacement " + label,
                employee.getDisplayName() + "'s " + label + " (" + asset.getAssetTag() + ", " + asset.getManufacturer() + " " + asset.getModel() + ") " + reason
                        + ". It has been pulled from service for repair; assign a working laptop or desktop from storage.",
                "Hardware", "Replacement", p, employee.getId(), null, asset.getId(), source(ctx),
                "My " + label + " " + reason + ". I don't have a working machine right now — can I get a loaner today?", null, "asset_assigned:" + employee.getId()));
    }

    private BuiltScenario softwareFailedDeployment(ScenarioContext ctx) {
        SoftwareTarget target = pickSoftwareTarget(ctx, CoreScenarios::freeApp);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        SoftwareCatalogApp app = target.app();
        String errorMessage = "0x87D300C9: content download timed out (the device went to sleep during the deployment window)";
        db.persist(new SoftwareInstallation(Db.env(), Ids.newId()).setDeviceId(device.getId()).setAppName(app.getName()).setVersion(app.getVersion()).setStatus("FAILED")
                .setInstalledAt(null).setErrorMessage(errorMessage));
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": " + app.getName() + " deployment failed (" + errorMessage + ")");
        var p = escalate(employee, "P3", "Low", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "appId", app.getId()), t("INC",
                app.getName() + " failed to install on " + device.getHostname(),
                String.join("\n", employee.getDisplayName() + " reports " + app.getName() + " never appeared on " + device.getHostname() + ". Intune shows the deployment as Failed:",
                        "  " + errorMessage, "", "• Application: " + app.getName() + " " + app.getVersion() + " — available in Intune, no license or approval required",
                        "• Target computer: " + device.getHostname(), "• Expected result: the deployment shows Succeeded and the app is in the device's installed apps."),
                "Software", "Deployment Failure", p, employee.getId(), device.getId(), source(ctx),
                app.getName() + " was supposed to be pushed to my computer yesterday but it isn't there.", null,
                "software_installed:" + device.getId() + ":" + app.getId()));
    }

    private BuiltScenario softwareLicenseRequired(ScenarioContext ctx) {
        List<SoftwareCatalogApp> licensed = db.list("from SoftwareCatalogApp a where a.environmentId = :env and a.availableInIntune = true and a.requiredLicenseSku is not null"
                + " order by a.id", SoftwareCatalogApp.class);
        Set<String> usable = new HashSet<>();
        for (SoftwareCatalogApp app : licensed) {
            License lic = licenseBySku(app.getRequiredLicenseSku());
            if (lic != null && licenseCount(lic).available() > 0) usable.add(app.getName());
        }
        if (usable.isEmpty()) return null;
        for (int i = 0; i < 8; i++) {
            SoftwareTarget target = pickSoftwareTarget(ctx, a -> usable.contains(a.getName()));
            if (target == null) return null;
            Device device = target.device();
            Employee employee = target.employee();
            SoftwareCatalogApp app = target.app();
            if (devices.unmetSoftwareRequirement(app, employee.getId()) == null) continue;
            LicenseCount lic = licenseCount(licenseBySku(app.getRequiredLicenseSku()));
            var p = escalate(employee, "P3", "Low", "Medium");
            return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "appId", app.getId(), "licenseId", lic.id()), t("REQ",
                    employee.getDisplayName() + " requests " + app.getName() + " on " + device.getHostname(),
                    softwareDescription(employee, device, app, app.getRequiredLicenseSku() + " license required — approved by the employee's manager; " + lic.available() + " of "
                            + lic.totalSeats() + " seats available. Assign the license first, then deploy."),
                    "Software", "Installation", p, employee.getId(), device.getId(), "SELF_SERVICE_PORTAL",
                    "My manager approved " + app.getName() + " for me — could you set it up on " + device.getHostname() + "?", null,
                    "software_installed:" + device.getId() + ":" + app.getId()));
        }
        return null;
    }

    private BuiltScenario softwareApprovalGroup(ScenarioContext ctx) {
        for (int i = 0; i < 8; i++) {
            SoftwareTarget target = pickSoftwareTarget(ctx, a -> a.getRequiredGroupName() != null && a.getRequiredLicenseSku() == null);
            if (target == null) return null;
            Device device = target.device();
            Employee employee = target.employee();
            SoftwareCatalogApp app = target.app();
            SecurityGroup group = db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n", SecurityGroup.class, "n", app.getRequiredGroupName())
                    .orElse(null);
            if (group == null || devices.unmetSoftwareRequirement(app, employee.getId()) == null) continue;
            Employee manager = employee.getManagerId() != null ? db.find(Employee.class, employee.getManagerId()) : null;
            String approver = manager != null ? manager.getDisplayName() : null;
            var p = escalate(employee, "P3", "Low", "Medium");
            return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "appId", app.getId(), "groupId", group.getId()), t("REQ",
                    employee.getDisplayName() + " requests " + app.getName() + " on " + device.getHostname(),
                    softwareDescription(employee, device, app, "Approval required via the " + group.getName() + " security group — approved by "
                            + (approver != null ? approver : "the department head") + ". Add the employee to " + group.getName() + ", then deploy."),
                    "Software", "Installation", p, employee.getId(), device.getId(), "SELF_SERVICE_PORTAL",
                    (approver != null ? approver : "My manager") + " signed off on " + app.getName() + " for me. Can you install it on " + device.getHostname() + "?", null,
                    "software_installed:" + device.getId() + ":" + app.getId()));
        }
        return null;
    }

    private BuiltScenario domainTrustFailure(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.domainJoined = true");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        device.setDomainJoined(false);
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": secure channel to the domain broken");
        var p = escalate(employee, "P2", "Medium", "High");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC", "Trust relationship failure on " + device.getHostname(),
                device.getHostname() + " shows \"The trust relationship between this workstation and the primary domain failed\" when " + employee.getDisplayName()
                        + " signs in with a domain account. The computer needs to be rejoined to " + s.org().o().adDomain() + ".",
                "Active Directory", "Domain Trust", p, employee.getId(), device.getId(), source(ctx),
                "My computer says something about a trust relationship failing and won't let me log in.", null, "domain_joined:" + device.getId()));
    }

    private BuiltScenario localAdminDisabled(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "exists (select 1 from LocalUser u where u.environmentId = d.environmentId and u.deviceId = d.id and u.username = 'localadmin'"
                + " and u.enabled = true)");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        db.first("from LocalUser u where u.environmentId = :env and u.deviceId = :d and u.username = 'localadmin'", LocalUser.class, "d", device.getId()).orElseThrow()
                .setEnabled(false);
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": localadmin disabled");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC", "Local admin account disabled on " + device.getHostname(),
                "Field Support can't perform offline maintenance on " + device.getHostname() + ": the break-glass \"localadmin\" local account was disabled during a routine"
                        + " cleanup pass and now rejects logins. Re-enable it (do not create a new account).",
                "Windows", "Local Accounts", new ScenarioTicket.Level("P3", "Medium", "Medium"), employee.getId(), device.getId(), "EMAIL",
                "Field crew says the local admin login on my machine (" + device.getHostname() + ") doesn't work anymore — they need it for maintenance.", null,
                "local_user_enabled:" + device.getId() + ":localadmin"));
    }

    private BuiltScenario bitlockerRecoveryRotation(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.encryptionEnabled = true and d.bitlockerRecoveryKey is not null");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        String key = device.getBitlockerRecoveryKey();
        String suffix = key.substring(Math.max(0, key.length() - 6));
        var p = escalate(employee, "P3", "Low", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId(), "keySuffix", suffix), t("INC",
                "BitLocker recovery on " + device.getHostname() + " — rotate disclosed key",
                device.getHostname() + " prompted for its 48-digit BitLocker recovery key after a firmware update. The service desk read the key (ending …" + suffix + ") to "
                        + employee.getDisplayName() + " over the phone and the device booted. Security policy: a disclosed recovery key must be rotated. Rotate the BitLocker"
                        + " recovery key in Intune.",
                "Security", "BitLocker", p, employee.getId(), device.getId(), "PHONE",
                "Thanks for the recovery key earlier, my laptop booted. The person on the phone said someone would need to finish something on your side.", null,
                "bitlocker_key_rotated:" + device.getId() + ":" + suffix));
    }

    private BuiltScenario lockoutAndPasswordReset(ScenarioContext ctx) {
        Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and e.adLockedOut = false and e.adPasswordLastSet < :now", "now", ctx.now());
        if (employee == null) return null;
        employee.setAdLockedOut(true).setAdBadPasswordCount(6);
        s.audit(ctx, "SIMULATED_FAULT", "Employee", employee.getId(), employee.getUsername() + " locked out after 6 bad password attempts");
        var p = escalate(employee, "P2", "Low", "High");
        return new BuiltScenario(data("employeeId", employee.getId()), t("INC", employee.getDisplayName() + " locked out and forgot password",
                employee.getDisplayName() + " (" + employee.getUsername() + ") forgot their password and locked their account trying to guess it (6 failed attempts). Identity"
                        + " verified via manager callback. Unlock the account and reset the password — unlocking alone won't help, they don't know the password.",
                "Account Management", "Lockout", p, employee.getId(), null, "PHONE",
                "I forgot my password and now it says my account is locked. I really can't remember what I changed it to.", null,
                "account_unlocked:" + employee.getId() + "&&password_reset:" + employee.getId() + ":" + ctx.nowMs()));
    }

    private BuiltScenario firewallBlockRule(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        FirewallRule rule = db.first("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.name = :n", FirewallRule.class, "d", device.getId(), "n",
                FIREWALL_BLOCK_RULE).orElse(null);
        if (rule != null) rule.setEnabled(true);
        else db.persist(new FirewallRule(Db.env(), Ids.newId()).setDeviceId(device.getId()).setName(FIREWALL_BLOCK_RULE).setDirection("Inbound").setAction("Block")
                .setProtocol("TCP").setLocalPort("8080").setEnabled(true));
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": firewall rule '" + FIREWALL_BLOCK_RULE + "' enabled");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC",
                "Billing client on " + device.getHostname() + " can't reach the validator",
                "The billing client on " + device.getHostname() + " times out connecting to the validator service on TCP 8080. A recent security sweep added broad"
                        + " firewall rules on several machines. Find the rule blocking this traffic and disable only that rule — the firewall itself must stay on.",
                "Network", "Firewall", new ScenarioTicket.Level("P2", "Medium", "High"), employee.getId(), device.getId(), "PHONE",
                "The billing system on " + device.getHostname() + " keeps timing out. It worked last week.", null,
                "firewall_rule_disabled:" + device.getId() + ":" + FIREWALL_BLOCK_RULE));
    }

    private BuiltScenario networkMultiFault(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.dnsServers = :dns", "dns", ResolutionValidator.CORPORATE_DNS);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        device.setEthernetEnabled(false).setWifiEnabled(false).setOnlineStatus("OFFLINE").setDnsServers(BAD_DNS);
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": adapters disabled and DNS set to " + BAD_DNS);
        var p = escalate(employee, "P2", "Medium", "High");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC",
                device.getHostname() + " offline after \"network tweaks\"",
                employee.getDisplayName() + " followed an online guide to \"speed up the internet\" on " + device.getHostname() + ". The device is now completely offline, and"
                        + " the employee mentions they also changed some DNS setting. Restore full connectivity to internal resources.",
                "Networking", "Connectivity", p, employee.getId(), device.getId(), "WALK_IN",
                "I changed a couple of network settings from a YouTube video and now nothing works at all. Sorry!", null,
                "device_online:" + device.getId() + "&&dns_correct:" + device.getId()));
    }

    private BuiltScenario windowsUpdateStalled(ScenarioContext ctx) {
        List<String> candidates = db.list("select d.id from Device d where d.environmentId = :env and d.retired = false and d.updatesPausedUntil is null"
                + " and d.deviceType in ('WINDOWS_LAPTOP', 'WINDOWS_DESKTOP') order by d.id", String.class);
        List<String> behind = new ArrayList<>();
        for (String id : candidates) if (!ops.missingRequiredUpdates(id).missing().isEmpty()) behind.add(id);
        if (behind.isEmpty()) return null;
        Target target = s.pickDevice(ctx, "d.id in :behind", "behind", behind);
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        if (!s.stopService(device.getId(), "wuauserv")) return null;
        Instant lastCheck = ctx.ago(41 * ScenarioSupport.DAY);
        device.setLastUpdateCheck(lastCheck);
        event(device.getId(), Instant.now(), "Error", "Microsoft-Windows-WindowsUpdateClient", 20,
                "Installation Failure: Windows failed to install updates with error 0x80070422 (the Windows Update service is not running).");
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": wuauserv stopped; no successful update scan in 41 days");
        var p = escalate(employee, "P3", "Medium", "Medium");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC",
                "Windows Update failing on " + device.getHostname() + " (0x80070422)",
                "Patch reporting shows " + device.getHostname() + " hasn't completed an update scan in over a month and is missing the current cumulative update. "
                        + employee.getDisplayName() + " reports Windows Update shows error 0x80070422 whenever they click \"Check for updates\". Get the device fully patched.",
                "Windows", "Windows Update", p, employee.getId(), device.getId(), "MONITORING_ALERT",
                "Windows Update on my " + kind(device) + " just says \"There were problems installing updates\" with some code 0x80070422. It's been like that for weeks.",
                "Patch compliance: " + device.getHostname() + " last scanned " + LegacyFormat.localeDate(lastCheck) + "; missing the current cumulative update.",
                "updates_installed:" + device.getId()));
    }

    private BuiltScenario complianceMultiFault(ScenarioContext ctx) {
        Target target = s.pickDevice(ctx, "d.complianceStatus = 'COMPLIANT' and d.encryptionEnabled = true and d.intuneEnrolled = true");
        if (target == null) return null;
        Device device = target.device();
        Employee employee = target.employee();
        if (!s.stopService(device.getId(), "WinDefend")) return null;
        device.setEncryptionEnabled(false);
        s.setCompliance(device.getId());
        s.audit(ctx, "SIMULATED_FAULT", "Device", device.getId(), device.getHostname() + ": BitLocker off and WinDefend stopped");
        var p = escalate(employee, "P2", "Medium", "High");
        return new BuiltScenario(data("employeeId", employee.getId(), "deviceId", device.getId()), t("INC",
                device.getHostname() + " noncompliant — multiple security controls failing",
                "Intune reports " + device.getHostname() + " Noncompliant after a technician troubleshooting session left it in a bad state. The compliance report lists more"
                        + " than one failing setting. Restore every required control and confirm compliance.",
                "Intune", "Compliance", p, employee.getId(), device.getId(), "MONITORING_ALERT",
                "I got another noncompliance email about " + device.getHostname() + ". Someone worked on it last week.",
                "Compliance drift on " + device.getHostname() + ": multiple security controls failing.",
                "service_running:" + device.getId() + ":WinDefend&&device_compliant:" + device.getId()));
    }

    private BuiltScenario shareAccessDenied(ScenarioContext ctx) {
        String denyGroup = s.denyGroupName();
        SecurityGroup deny = db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n", SecurityGroup.class, "n", denyGroup).orElse(null);
        if (deny == null) return null;
        List<FileShare> list = db.list("from FileShare f where f.environmentId = :env and exists (select 1 from NtfsPermission n where n.environmentId = f.environmentId"
                + " and n.shareId = f.id and n.groupId = :g and n.type = 'DENY') order by f.name, f.id", FileShare.class, "g", deny.getId());
        for (int i = 0; i < 20 && !list.isEmpty(); i++) {
            FileShare share = ctx.rng().pick(list);
            SecurityGroup modifyGroup = shares.approvedGroupFor(share.getId(), "MODIFY");
            NestedGroupMembership nested = modifyGroup == null ? null
                    : db.first("from NestedGroupMembership n where n.environmentId = :env and n.parentGroupId = :p order by n.id", NestedGroupMembership.class, "p",
                            modifyGroup.getId()).orElse(null);
            if (nested == null) continue;
            Employee employee = s.pickEmployee(ctx, "e.adEnabled = true and exists (select 1 from GroupMembership m where m.environmentId = e.environmentId"
                    + " and m.employeeId = e.id and m.groupId = :child) and not exists (select 1 from GroupMembership m2 where m2.environmentId = e.environmentId"
                    + " and m2.employeeId = e.id and m2.groupId = :deny)", "child", nested.getChildGroupId(), "deny", deny.getId());
            if (employee == null) continue;
            if (!"MODIFY".equals(shares.effectiveShareAccess(employee.getId(), share.getId()).level())) continue;
            db.persist(new GroupMembership(Db.env(), Ids.newId()).setEmployeeId(employee.getId()).setGroupId(deny.getId()));
            s.audit(ctx, "SIMULATED_FAULT", "SecurityGroup", deny.getId(), employee.getUsername() + " left in " + denyGroup);
            var p = escalate(employee, "P3", "Medium", "Medium");
            return new BuiltScenario(data("employeeId", employee.getId(), "shareId", share.getId(), "level", "MODIFY", "denyGroupId", deny.getId()), t("INC",
                    employee.getDisplayName() + " gets \"Access is denied\" on " + share.getUncPath(),
                    shareRequestDescription(employee, share, "MODIFY", "NONE", employee.getDisplayName() + " converted from a contractor to a full-time "
                            + employee.getJobTitle() + " last month and should have the same Modify access as the rest of the department, but every attempt to open "
                            + share.getUncPath() + " returns \"Access is denied\". Their department group membership looks correct."),
                    "File Services", "Permissions", p, employee.getId(), null, source(ctx),
                    "Everyone else on my team can open " + share.getUncPath() + " but I get \"Access is denied\". I'm in the same department now.", null,
                    "share_access:" + employee.getId() + ":" + share.getId() + ":MODIFY"));
        }
        return null;
    }
}
