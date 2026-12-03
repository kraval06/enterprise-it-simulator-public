package io.mrta.simulator.tickets;

import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.JsText;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.devices.DriverService;
import io.mrta.simulator.devices.RegistryService;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceComponent;
import io.mrta.simulator.domain.model.DeviceIssue;
import io.mrta.simulator.domain.model.DevicePrinter;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EmployeeMailbox;
import io.mrta.simulator.domain.model.EnterpriseApp;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.FirewallRule;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.InfraCertificate;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.LocalUser;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.RepairWorkOrder;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.ShareItem;
import io.mrta.simulator.domain.model.SoftwareCatalogApp;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.identity.AccountPolicyService;
import io.mrta.simulator.identity.EntraAccessService;
import io.mrta.simulator.onboarding.OnboardingStatusService;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.FileServerService;
import io.mrta.simulator.shares.ShareAccessService;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;

/**
 * Port of resolutionValidator.ts. A ticket's {@code resolutionCheck} encodes, in a small DSL, what simulated state
 * must be true for the issue to count as fixed. The validator always inspects live state, never a stored "fixed"
 * flag, and is the single source of truth for manual Resolve, the lifecycle sweep, scenario generation's "the fault
 * really exists" guard and the hints panel. Conditions joined with {@code &&} must all pass.
 *
 * <p>Read-only by contract, so it participates in the caller's transaction and never rolls it back.
 */
@Service
@Transactional(readOnly = true, noRollbackFor = RuntimeException.class)
public class ResolutionValidator {

    public static final String CORPORATE_DNS = "10.10.1.10,10.10.1.11";
    public static final String CHECK_SEPARATOR = "&&";
    public static final List<String> SUPPORTED_CHECK_KINDS = List.of("share_reachable", "share_writable", "folder_access", "drive_mapped", "dns_record_correct",
            "access_request_fulfilled", "account_unlocked", "password_reset", "entra_signin_allowed", "device_online", "service_running", "device_compliant",
            "dns_correct", "asset_assigned", "printer_online", "domain_joined", "local_user_enabled", "firewall_rule_disabled", "software_installed", "share_access",
            "bitlocker_key_rotated", "updates_installed", "account_not_expired", "sessions_revoked", "entra_device_enabled", "onboarded", "system_files_healthy",
            "driver_ok", "usb_storage_enabled", "service_not_disabled", "password_not_expired", "employee_in_ou", "group_member", "not_group_member",
            "mfa_registered", "entra_synced", "license_assigned", "app_access", "entra_role", "password_policy_enforced", "mailbox_has_space",
            "mailbox_no_forwarding", "mailbox_delegate", "issue_cleared", "display_resolution", "night_light_off", "bluetooth_on", "updates_not_paused",
            "intune_enrolled", "checked_in_since", "encryption_enabled", "primary_user", "ip_dhcp", "cable_connected", "proxy_disabled", "gpo_linked",
            "gpo_not_linked", "print_queue_clear", "printer_consumables_ok", "default_printer", "printer_connected", "remote_desktop_enabled", "local_admin",
            "not_local_admin", "component_ok", "repair_verified", "infra_service_running", "infra_cert_valid", "network_resource_online", "software_removed",
            "asset_holder", "ticket_not_escalated");

    /** Node's {@code toLocaleDateString()} with en-US in the server's zone (UTC). */
    private static final DateTimeFormatter LOCALE_DATE = DateTimeFormatter.ofPattern("M/d/yyyy", Locale.US).withZone(ZoneOffset.UTC);

    public record ConditionResult(boolean ok, String reason) {
    }

    public record ValidationResult(boolean ok, boolean automated, String reason, List<ConditionResult> conditions) {
    }

    public record Part(String kind, List<String> args) {
    }

    private final Db db;
    private final DeviceOps ops;
    private final DeviceService devices;
    private final DriverService drivers;
    private final RegistryService registry;
    private final AccountPolicyService accounts;
    private final EntraAccessService entra;
    private final ShareAccessService shareAccess;
    private final DriveMapService drives;
    private final FileServerService files;
    private final OnboardingStatusService onboarding;

    public ResolutionValidator(Db db, DeviceOps ops, DeviceService devices, DriverService drivers, RegistryService registry, AccountPolicyService accounts,
            EntraAccessService entra, ShareAccessService shareAccess, DriveMapService drives, FileServerService files, OnboardingStatusService onboarding) {
        this.db = db;
        this.ops = ops;
        this.devices = devices;
        this.drivers = drivers;
        this.registry = registry;
        this.accounts = accounts;
        this.entra = entra;
        this.shareAccess = shareAccess;
        this.drives = drives;
        this.files = files;
        this.onboarding = onboarding;
    }

    public static List<Part> splitCheck(String check) {
        List<Part> out = new ArrayList<>();
        for (String part : check.split(CHECK_SEPARATOR, -1)) {
            List<String> bits = Arrays.asList(part.split(":", -1));
            out.add(new Part(bits.get(0), List.copyOf(bits.subList(1, bits.size()))));
        }
        return out;
    }

    public static boolean isSupportedCheck(String check) {
        if (check == null || check.isEmpty()) return false;
        return splitCheck(check).stream().allMatch(c -> SUPPORTED_CHECK_KINDS.contains(c.kind()) && !c.args().isEmpty());
    }

    public ValidationResult validateResolution(String check) {
        if (check == null || check.isEmpty()) {
            return new ValidationResult(true, false, "Manually created ticket — it has no automated check, so resolve it once you've fulfilled it.", List.of());
        }
        List<ConditionResult> conditions = new ArrayList<>();
        for (Part p : splitCheck(check)) conditions.add(validateCondition(p.kind(), p.args()));
        List<ConditionResult> failing = conditions.stream().filter(c -> !c.ok()).toList();
        return new ValidationResult(failing.isEmpty(), true, (failing.isEmpty() ? conditions : failing).stream().map(ConditionResult::reason).collect(Collectors.joining(" ")),
                conditions);
    }

    // ── JS semantics helpers ──────────────────────────────────────────────────────

    private static String arg(List<String> a, int i) {
        return i < a.size() ? a.get(i) : null;
    }

    /** {@code Number(s)}: NaN for anything non-numeric, 0 for blank. */
    private static double num(String s) {
        if (s == null) return Double.NaN;
        String t = s.strip();
        if (t.isEmpty()) return 0;
        try {
            return Double.parseDouble(t);
        } catch (NumberFormatException e) {
            return Double.NaN;
        }
    }

    private static String date(Instant t) {
        return LOCALE_DATE.format(t);
    }

    private static String label(String level) {
        String l = level == null ? null : ShareAccessService.ACCESS_LABEL.get(level);
        return l == null ? "undefined" : l;
    }

    /** {@code rank[a] > rank[b]} where a missing rank is undefined (every comparison false). */
    private static boolean rankAbove(String a, String b) {
        Integer x = a == null ? null : ShareAccessService.ACCESS_RANK.get(a);
        Integer y = b == null ? null : ShareAccessService.ACCESS_RANK.get(b);
        return x != null && y != null && x > y;
    }

    private static ConditionResult ok(String reason) {
        return new ConditionResult(true, reason);
    }

    private static ConditionResult fail(String reason) {
        return new ConditionResult(false, reason);
    }

    private static ConditionResult pass(boolean ok, String good, String bad) {
        return new ConditionResult(ok, ok ? good : bad);
    }

    private static ConditionResult gone(String what) {
        return fail("Referenced " + what + " no longer exists.");
    }

    private <T> T byId(Class<T> type, String id) {
        return id == null ? null : db.find(type, id);
    }

    private io.mrta.simulator.domain.model.DeviceService deviceService(String deviceId, String name) {
        return db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = :n", io.mrta.simulator.domain.model.DeviceService.class,
                "d", deviceId, "n", name).orElse(null);
    }

    private LocalUser localUser(String deviceId, String username) {
        return db.first("from LocalUser u where u.environmentId = :env and u.deviceId = :d and u.username = :n", LocalUser.class, "d", deviceId, "n", username).orElse(null);
    }

    private EmployeeMailbox mailbox(String employeeId) {
        return db.first("from EmployeeMailbox m where m.environmentId = :env and m.employeeId = :e", EmployeeMailbox.class, "e", employeeId).orElse(null);
    }

    // ── conditions ────────────────────────────────────────────────────────────────

    ConditionResult validateCondition(String kind, List<String> rest) {
        switch (kind) {
            case "account_unlocked": {
                Employee e = byId(Employee.class, arg(rest, 0));
                if (e == null) return fail("Referenced employee no longer exists.");
                if (e.isAdLockedOut()) return fail(e.getDisplayName() + "'s AD account is still locked out.");
                if (!e.isAdEnabled()) return fail(e.getDisplayName() + "'s AD account is still disabled.");
                return ok(e.getDisplayName() + "'s AD account is unlocked and enabled.");
            }
            case "password_reset": {
                Employee e = byId(Employee.class, arg(rest, 0));
                if (e == null) return fail("Referenced employee no longer exists.");
                if (e.getAdPasswordLastSet().toEpochMilli() <= num(arg(rest, 1))) {
                    return fail(e.getDisplayName() + "'s AD password has not been reset since the ticket was opened.");
                }
                return ok(e.getDisplayName() + "'s AD password was reset.");
            }
            case "entra_signin_allowed": {
                Employee e = byId(Employee.class, arg(rest, 0));
                if (e == null) return fail("Referenced employee no longer exists.");
                if (e.isEntraSignInBlocked()) return fail("Entra sign-in is still blocked for " + e.getDisplayName() + ".");
                if (!e.isEntraEnabled()) return fail(e.getDisplayName() + "'s Entra account is disabled.");
                return ok(e.getDisplayName() + " can sign in to Entra ID.");
            }
            case "device_online": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                if (!d.isEthernetEnabled() && !d.isWifiEnabled()) return fail(d.getHostname() + " has no enabled network adapter.");
                if (!"ONLINE".equals(d.getOnlineStatus())) return fail(d.getHostname() + " is reporting status " + d.getOnlineStatus() + ".");
                return ok(d.getHostname() + " is online and reachable.");
            }
            case "service_running": {
                String name = arg(rest, 1);
                var svc = deviceService(arg(rest, 0), name);
                if (svc == null) return fail("Service " + name + " not found on device.");
                String host = db.find(Device.class, svc.getDeviceId()).getHostname();
                if (!"Running".equals(svc.getStatus())) return fail(svc.getDisplayName() + " on " + host + " is still " + svc.getStatus() + ".");
                return ok(svc.getDisplayName() + " is running on " + host + ".");
            }
            case "device_compliant": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                if (!"COMPLIANT".equals(d.getComplianceStatus())) return fail(d.getHostname() + " compliance status is " + d.getComplianceStatus() + ".");
                return ok(d.getHostname() + " is compliant in Intune.");
            }
            case "dns_correct": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                if (!CORPORATE_DNS.equals(d.getDnsServers())) return fail(d.getHostname() + " DNS servers are \"" + d.getDnsServers() + "\", not the corporate DNS servers.");
                return ok(d.getHostname() + " DNS matches the corporate standard.");
            }
            case "asset_assigned": {
                long n = db.count("select count(a) from Asset a where a.environmentId = :env and a.assignedEmployeeId = :e and a.status = 'IN_USE' and a.category in ('LAPTOP', 'DESKTOP')",
                        "e", arg(rest, 0));
                if (n == 0) return fail("Employee has no laptop/desktop currently assigned.");
                return ok("Replacement hardware is assigned and in use.");
            }
            case "domain_joined": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                if (!d.isDomainJoined()) return fail(d.getHostname() + " is not currently joined to the domain.");
                return ok(d.getHostname() + " is joined to the domain.");
            }
            case "local_user_enabled": {
                String username = arg(rest, 1);
                LocalUser u = localUser(arg(rest, 0), username);
                if (u == null) return fail("Local user '" + username + "' no longer exists on this device.");
                if (!u.isEnabled()) return fail("Local account '" + username + "' is still disabled.");
                return ok("Local account '" + username + "' is enabled.");
            }
            case "firewall_rule_disabled": {
                String ruleName = String.join(":", rest.subList(Math.min(1, rest.size()), rest.size()));
                FirewallRule r = db.first("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.name = :n", FirewallRule.class, "d", arg(rest, 0),
                        "n", ruleName).orElse(null);
                if (r == null) return fail("Firewall rule '" + ruleName + "' no longer exists on this device.");
                if (r.isEnabled()) return fail("Firewall rule '" + ruleName + "' is still enabled.");
                return ok("Firewall rule '" + ruleName + "' is disabled.");
            }
            case "printer_online": {
                Printer p = byId(Printer.class, arg(rest, 0));
                if (p == null) return fail("Referenced printer no longer exists.");
                if (!"Online".equals(p.getStatus()) || !p.isSpoolerRunning()) {
                    return fail(p.getName() + " status is " + p.getStatus() + "; spooler running: " + p.isSpoolerRunning() + ".");
                }
                return ok(p.getName() + " is online and its spooler is running.");
            }
            case "software_installed": {
                Device d = byId(Device.class, arg(rest, 0));
                SoftwareCatalogApp app = byId(SoftwareCatalogApp.class, arg(rest, 1));
                if (d == null || app == null) return fail("Referenced device or catalog application no longer exists.");
                SoftwareInstallation i = db.first("from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.appName = :n order by i.id",
                        SoftwareInstallation.class, "d", d.getId(), "n", app.getName()).orElse(null);
                if (i == null) return fail(app.getName() + " has not been deployed to " + d.getHostname() + ".");
                if (!"SUCCEEDED".equals(i.getStatus())) {
                    return fail(app.getName() + " on " + d.getHostname() + " is " + i.getStatus() + (i.getErrorMessage() != null && !i.getErrorMessage().isEmpty()
                            ? " — " + i.getErrorMessage() : "") + ".");
                }
                String unmet = devices.unmetSoftwareRequirement(app, d.getAssignedEmployeeId());
                if (unmet != null) return fail(unmet);
                return ok(app.getName() + " " + i.getVersion() + " is installed on " + d.getHostname() + ".");
            }
            case "share_access": {
                String want = arg(rest, 2);
                Employee e = byId(Employee.class, arg(rest, 0));
                FileShare s = byId(FileShare.class, arg(rest, 1));
                if (e == null || s == null) return fail("Referenced employee or file share no longer exists.");
                var acc = shareAccess.effectiveShareAccess(e.getId(), s.getId());
                if (acc.level().equals(want)) {
                    return ok(e.getDisplayName() + " has " + label(want) + " access to " + s.getUncPath() + " (via " + String.join(", ", acc.grantedVia()) + ").");
                }
                String denied = acc.deniedBy().isEmpty() ? "" : " A deny entry applies via " + acc.deniedBy().stream().map(ShareAccessService.Denied::group)
                        .collect(Collectors.joining(", ")) + ".";
                if (rankAbove(acc.level(), want)) {
                    return fail(e.getDisplayName() + " has " + label(acc.level()) + " on " + s.getUncPath() + " — more than the requested " + label(want) + " (excessive access).");
                }
                return fail(e.getDisplayName() + "'s effective access to " + s.getUncPath() + " is " + label(acc.level()) + "; " + label(want) + " is required." + denied);
            }
            case "bitlocker_key_rotated": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                String key = d.getBitlockerRecoveryKey();
                String suffix = arg(rest, 1);
                if (key == null || key.isEmpty() || key.endsWith(suffix == null ? "undefined" : suffix)) {
                    return fail(d.getHostname() + "'s disclosed BitLocker recovery key has not been rotated yet.");
                }
                return ok(d.getHostname() + "'s BitLocker recovery key was rotated.");
            }
            case "account_not_expired": {
                Employee e = byId(Employee.class, arg(rest, 0));
                if (e == null) return fail("Referenced employee no longer exists.");
                Instant exp = e.getAdAccountExpires();
                if (exp != null && !exp.isAfter(Instant.now())) return fail(e.getDisplayName() + "'s AD account expired on " + date(exp) + ".");
                if (!e.isAdEnabled()) return fail(e.getDisplayName() + "'s AD account is disabled.");
                return ok(e.getDisplayName() + "'s AD account is active and " + (exp != null ? "valid until " + date(exp) : "never expires") + ".");
            }
            case "sessions_revoked": {
                Employee e = byId(Employee.class, arg(rest, 0));
                if (e == null) return fail("Referenced employee no longer exists.");
                Instant at = e.getEntraSessionsRevokedAt();
                if (at == null || at.toEpochMilli() <= num(arg(rest, 1))) {
                    return fail(e.getDisplayName() + "'s existing sign-in sessions haven't been revoked since the ticket was opened.");
                }
                return ok(e.getDisplayName() + "'s sessions were revoked.");
            }
            case "entra_device_enabled": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                if (!d.isEntraDeviceEnabled()) return fail(d.getHostname() + "'s device object is still disabled in Entra ID.");
                return ok(d.getHostname() + "'s Entra device object is enabled.");
            }
            case "system_files_healthy": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                if (d.isComponentStoreCorrupt()) return fail(d.getHostname() + "'s component store is still corrupt (DISM /ScanHealth reports it repairable).");
                if (d.isSystemFilesCorrupt()) return fail(d.getHostname() + " still has corrupt protected system files (sfc /verifyonly finds integrity violations).");
                return ok(d.getHostname() + "'s system files and component store are healthy.");
            }
            case "driver_ok": {
                var h = drivers.driverHealthy(arg(rest, 0));
                return new ConditionResult(h.ok(), h.reason());
            }
            case "usb_storage_enabled": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                if (registry.usbStorageBlocked(d.getId())) return fail("USB storage is still disabled on " + d.getHostname() + " (USBSTOR Start isn't 3).");
                return ok("USB storage is enabled on " + d.getHostname() + ".");
            }
            case "service_not_disabled": {
                var svc = deviceService(arg(rest, 0), arg(rest, 1));
                if (svc == null) return fail("Referenced service no longer exists.");
                String host = db.find(Device.class, svc.getDeviceId()).getHostname();
                if ("Disabled".equals(svc.getStartType())) return fail(svc.getDisplayName() + " on " + host + " is still set to Disabled.");
                return ok(svc.getDisplayName() + " on " + host + " starts " + ("Automatic".equals(svc.getStartType()) ? "automatically" : "on demand") + ".");
            }
            case "onboarded": {
                String first = arg(rest, 0);
                String last = arg(rest, 1);
                Employee hire = onboarding.findNewHire(first, last, Instant.ofEpochMilli((long) num(arg(rest, 4))));
                if (hire == null) return fail("No AD account exists yet for new hire " + first + " " + last + ".");
                var missing = onboarding.onboardingStatus(hire.getId(), arg(rest, 2), arg(rest, 3)).stream().filter(s -> !s.ok()).toList();
                if (!missing.isEmpty()) {
                    return fail(hire.getDisplayName() + "'s onboarding is incomplete: " + missing.stream().map(OnboardingStatusService.Step::detail)
                            .collect(Collectors.joining("; ")) + ".");
                }
                return ok(hire.getDisplayName() + " is fully onboarded (account, group, license, laptop, Intune).");
            }
            case "updates_installed": {
                Device d = byId(Device.class, arg(rest, 0));
                if (d == null) return fail("Referenced device no longer exists.");
                var m = ops.missingRequiredUpdates(d.getId());
                if (!m.missing().isEmpty()) return fail(d.getHostname() + " is still missing " + kbs(m.missing()) + ".");
                if (!m.pendingRestart().isEmpty()) return fail(d.getHostname() + " needs a restart to finish installing " + kbs(m.pendingRestart()) + ".");
                return ok(d.getHostname() + " has every required Windows update installed.");
            }
            default: {
                ConditionResult extended = validateExtendedCondition(kind, rest);
                return extended != null ? extended : fail("Unknown resolution check \"" + kind + "\".");
            }
        }
    }

    private static String kbs(List<JsonNode> updates) {
        return updates.stream().map(u -> u.path("kb").asString()).collect(Collectors.joining(", "));
    }

    /** Condition kinds added with major incidents, hardware repairs and the wider scenario library. */
    private ConditionResult validateExtendedCondition(String kind, List<String> a) {
        switch (kind) {
            case "password_not_expired": {
                Employee e = byId(Employee.class, arg(a, 0));
                if (e == null) return gone("employee");
                return pass(!accounts.accountStatus(e).passwordExpired(), e.getDisplayName() + "'s password is current.", e.getDisplayName() + "'s AD password has expired.");
            }
            case "employee_in_ou": {
                Employee e = byId(Employee.class, arg(a, 0));
                OrganizationalUnit ou = byId(OrganizationalUnit.class, arg(a, 1));
                if (e == null || ou == null) return gone("employee or OU");
                OrganizationalUnit current = byId(OrganizationalUnit.class, e.getOrganizationalUnitId());
                return pass(ou.getId().equals(e.getOrganizationalUnitId()), e.getDisplayName() + " is in " + ou.getPath() + ".",
                        e.getDisplayName() + " is in " + (current != null ? current.getPath() : "no OU") + ", not " + ou.getPath() + ".");
            }
            case "group_member":
            case "not_group_member": {
                Employee e = byId(Employee.class, arg(a, 0));
                SecurityGroup g = byId(SecurityGroup.class, arg(a, 1));
                if (e == null || g == null) return gone("employee or group");
                boolean member = db.count("select count(m) from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", "e", e.getId(),
                        "g", g.getId()) > 0;
                return kind.equals("group_member") ? pass(member, e.getDisplayName() + " is a member of " + g.getName() + ".", e.getDisplayName() + " isn't a member of " + g.getName() + ".")
                        : pass(!member, e.getDisplayName() + " is no longer in " + g.getName() + ".", e.getDisplayName() + " still has unneeded membership of " + g.getName() + ".");
            }
            case "mfa_registered": {
                Employee e = byId(Employee.class, arg(a, 0));
                if (e == null) return gone("employee");
                return pass(e.isEntraMfaRegistered(), e.getDisplayName() + " has MFA registered.", e.getDisplayName() + " has no MFA method registered.");
            }
            case "entra_synced": {
                Employee e = byId(Employee.class, arg(a, 0));
                if (e == null) return gone("employee");
                return pass(e.isEntraSynced() && e.isEntraEnabled() == e.isAdEnabled(), e.getDisplayName() + " is in sync with Entra ID.",
                        e.getDisplayName() + "'s account isn't in sync with Entra ID.");
            }
            case "license_assigned": {
                License l = byId(License.class, arg(a, 1));
                if (l == null) return gone("license");
                boolean has = db.count("select count(x) from LicenseAssignment x where x.environmentId = :env and x.employeeId = :e and x.licenseId = :l", "e", arg(a, 0),
                        "l", l.getId()) > 0;
                return pass(has, l.getSkuName() + " is assigned.", "No " + l.getSkuName() + " license is assigned.");
            }
            case "app_access": {
                EnterpriseApp app = byId(EnterpriseApp.class, arg(a, 1));
                if (app == null) return gone("application");
                return pass(entra.appAccess(app.getId(), arg(a, 0)).allowed(), "Access to " + app.getName() + " is assigned.", "The user isn't assigned to " + app.getName() + ".");
            }
            case "entra_role": {
                boolean has = db.count("select count(r) from EntraRoleAssignment r where r.environmentId = :env and r.employeeId = :e and r.roleName = :n", "e", arg(a, 0),
                        "n", arg(a, 1)) > 0;
                return pass(has, arg(a, 1) + " is assigned.", arg(a, 1) + " isn't assigned yet.");
            }
            case "password_policy_enforced": {
                Employee e = byId(Employee.class, arg(a, 0));
                if (e == null) return gone("employee");
                return pass(!e.isAdPasswordNeverExpires(), e.getDisplayName() + "'s password follows the expiry policy.", e.getDisplayName() + "'s password is still set never to expire.");
            }
            case "mailbox_has_space": {
                EmployeeMailbox m = mailbox(arg(a, 0));
                if (m == null) return gone("mailbox");
                String used = JsText.number(m.getUsedGB());
                String quota = JsText.number(m.getQuotaGB());
                return pass(m.getUsedGB() < m.getQuotaGB() * 0.9, "The mailbox has room (" + used + " of " + quota + " GB).", "The mailbox is full (" + used + " of " + quota + " GB).");
            }
            case "mailbox_no_forwarding": {
                EmployeeMailbox m = mailbox(arg(a, 0));
                if (m == null) return gone("mailbox");
                String fwd = m.getForwardingAddress();
                return pass(fwd == null || fwd.isEmpty(), "No mail forwarding on this mailbox.", "Mail is still forwarding to " + fwd + ".");
            }
            case "mailbox_delegate": {
                EmployeeMailbox m = mailbox(arg(a, 0));
                if (m == null) return gone("mailbox");
                String who = arg(a, 1);
                boolean has = Arrays.asList((m.getDelegates() == null ? "" : m.getDelegates()).split(",", -1)).contains(who);
                return pass(has, who + " has Full Access.", who + " doesn't have Full Access yet.");
            }
            case "issue_cleared": {
                String k = arg(a, 1);
                JsonNode def = ops.cat().path("deviceIssues").path("kinds").get(k == null ? "" : k);
                String symptom = def != null && def.hasNonNull("symptom") ? def.path("symptom").asString() : String.valueOf(k);
                DeviceIssue active = db.first("from DeviceIssue i where i.environmentId = :env and i.deviceId = :d and i.kind = :k and i.clearedAt is null order by i.id",
                        DeviceIssue.class, "d", arg(a, 0), "k", k).orElse(null);
                if (active != null) return fail(db.find(Device.class, active.getDeviceId()).getHostname() + " still shows: " + symptom + ".");
                return ok(symptom + ": no longer present.");
            }
            case "cable_connected", "display_resolution", "night_light_off", "bluetooth_on", "updates_not_paused", "intune_enrolled", "encryption_enabled", "primary_user",
                    "ip_dhcp", "checked_in_since", "remote_desktop_enabled": {
                Device d = byId(Device.class, arg(a, 0));
                if (d == null) return gone("device");
                String h = d.getHostname();
                return switch (kind) {
                    case "cable_connected" -> pass(d.isEthernetCableConnected(), h + "'s network cable is connected.", h + " reports its network cable unplugged.");
                    case "display_resolution" -> pass(d.getDisplayResolution().equals(String.valueOf(arg(a, 1)).replace("_", " ")), h + " is at the correct resolution.",
                            h + " is set to " + d.getDisplayResolution() + ".");
                    case "night_light_off" -> pass(!d.isNightLightEnabled(), "Night light is off on " + h + ".", "Night light is on on " + h + ".");
                    case "bluetooth_on" -> pass(d.isBluetoothEnabled(), "Bluetooth is on on " + h + ".", "Bluetooth is off on " + h + ".");
                    case "updates_not_paused" -> pass(d.getUpdatesPausedUntil() == null || !d.getUpdatesPausedUntil().isAfter(Instant.now()), "Updates are running on " + h + ".",
                            "Updates are paused on " + h + ".");
                    case "intune_enrolled" -> pass(d.isIntuneEnrolled(), h + " is enrolled in Intune.", h + " isn't enrolled in Intune.");
                    case "encryption_enabled" -> pass(d.isEncryptionEnabled(), "BitLocker is on for " + h + ".", "BitLocker is off on " + h + ".");
                    case "primary_user" -> pass(d.getAssignedEmployeeId() != null && d.getAssignedEmployeeId().equals(arg(a, 1)), h + "'s primary user is correct.",
                            h + "'s primary user is wrong.");
                    case "ip_dhcp" -> pass(!d.isStaticIp(), h + " gets its address from DHCP.", h + " has a static address (" + d.getIpAddress() + ") on the wrong subnet.");
                    case "checked_in_since" -> pass(d.getLastCheckIn() != null && d.getLastCheckIn().toEpochMilli() >= num(arg(a, 1)), h + " has checked in with Intune.",
                            h + " hasn't checked in with Intune recently.");
                    default -> pass(d.isRemoteDesktopEnabled(), "Remote Desktop is on for " + h + ".", "Remote Desktop is off on " + h + ".");
                };
            }
            case "proxy_disabled": {
                String path = ops.cat().path("deviceIssues").path("registryProxyPath").asString();
                String value = registry.getRegistryValue(arg(a, 0), path, "ProxyEnable");
                return pass(value == null || value.isEmpty() || value.equals("0"), "No proxy is forced on this computer.",
                        "A manual proxy is still forced by the registry (ProxyEnable=1).");
            }
            case "gpo_linked", "gpo_not_linked": {
                GroupPolicyObject g = byId(GroupPolicyObject.class, arg(a, 0));
                OrganizationalUnit ou = byId(OrganizationalUnit.class, arg(a, 1));
                if (g == null || ou == null) return gone("GPO or OU");
                boolean linked = db.count("select count(l) from GPOLink l where l.environmentId = :env and l.gpoId = :g and l.ouId = :o", "g", g.getId(), "o", ou.getId()) > 0;
                return kind.equals("gpo_linked") ? pass(linked, "\"" + g.getName() + "\" is linked to " + ou.getPath() + ".", "\"" + g.getName() + "\" isn't linked to " + ou.getPath() + ".")
                        : pass(!linked, "\"" + g.getName() + "\" no longer applies to " + ou.getPath() + ".", "\"" + g.getName() + "\" is still linked to " + ou.getPath() + ".");
            }
            case "print_queue_clear", "printer_consumables_ok": {
                Printer p = byId(Printer.class, arg(a, 0));
                if (p == null) return gone("printer");
                return kind.equals("print_queue_clear") ? pass(p.getQueuedJobs() == 0, p.getName() + "'s queue is clear.", p.getName() + " has " + p.getQueuedJobs() + " stuck job(s).")
                        : pass("OK".equals(p.getConsumablesStatus()), p.getName() + "'s consumables are OK.", p.getName() + " reports: " + p.getConsumablesStatus() + ".");
            }
            case "default_printer", "printer_connected": {
                DevicePrinter c = db.first("from DevicePrinter c where c.environmentId = :env and c.deviceId = :d and c.printerId = :p", DevicePrinter.class, "d", arg(a, 0),
                        "p", arg(a, 1)).orElse(null);
                Printer p = c == null ? null : db.find(Printer.class, c.getPrinterId());
                if (kind.equals("printer_connected")) return pass(c != null, (p != null ? p.getName() : "The printer") + " is installed.", "That printer isn't installed on this computer.");
                return pass(c != null && c.isIsDefault(), (p != null ? p.getName() : "undefined") + " is the default printer.", "The right printer isn't the default on this computer.");
            }
            case "local_admin", "not_local_admin": {
                LocalUser u = localUser(arg(a, 0), arg(a, 1));
                if (kind.equals("local_admin")) return pass(u != null && u.isIsLocalAdmin(), arg(a, 1) + " is a local administrator.", arg(a, 1) + " isn't a local administrator.");
                return pass(u == null || !u.isIsLocalAdmin() || !u.isEnabled(), arg(a, 1) + " no longer has administrator rights.", arg(a, 1) + " still has local administrator rights.");
            }
            case "component_ok": {
                DeviceComponent c = db.first("from DeviceComponent c where c.environmentId = :env and c.deviceId = :d and c.kind = :k", DeviceComponent.class, "d", arg(a, 0),
                        "k", arg(a, 1)).orElse(null);
                if (c == null) return gone("component");
                JsonNode l = ops.cat().path("hardware").path("componentLabel").get(arg(a, 1));
                String lbl = (l == null ? arg(a, 1) : l.asString()).toLowerCase(Locale.ROOT);
                String host = db.find(Device.class, c.getDeviceId()).getHostname();
                String note = c.getFaultNote() != null && !c.getFaultNote().isEmpty() ? ": " + c.getFaultNote() : "";
                return pass("OK".equals(c.getStatus()), host + "'s " + lbl + " is healthy.", host + "'s " + lbl + " is " + c.getStatus().toLowerCase(Locale.ROOT) + note + ".");
            }
            case "repair_verified": {
                RepairWorkOrder wo = db.first("from RepairWorkOrder w where w.environmentId = :env and w.deviceId = :d and w.componentKind = :k and w.status = 'COMPLETED'"
                        + " and w.verificationPassed = true and w.completedAt >= :t order by w.id", RepairWorkOrder.class, "d", arg(a, 0), "k", arg(a, 1),
                        "t", Instant.ofEpochMilli((long) num(arg(a, 2)))).orElse(null);
                return pass(wo != null, (wo != null ? wo.getNumber() : "undefined") + " passed post-repair diagnostics.",
                        "No completed work order has passed post-repair diagnostics for this repair yet.");
            }
            case "infra_service_running": {
                NetworkResource r = byId(NetworkResource.class, arg(a, 0));
                InfraService svc = r == null ? null : db.first("from InfraService s where s.environmentId = :env and s.resourceId = :r and s.name = :n order by s.id",
                        InfraService.class, "r", r.getId(), "n", arg(a, 1)).orElse(null);
                if (r == null || svc == null) return gone("server or service");
                if (!"Running".equals(svc.getStatus())) return fail(svc.getDisplayName() + " on " + r.getName() + " is stopped.");
                if (svc.getBlocker() != null && !svc.getBlocker().isEmpty()) {
                    return fail(svc.getDisplayName() + " on " + r.getName() + " is up but won't stay up: " + svc.getBlocker());
                }
                return ok(svc.getDisplayName() + " on " + r.getName() + " is running.");
            }
            case "infra_cert_valid": {
                InfraCertificate c = db.first("from InfraCertificate c where c.environmentId = :env and c.resourceId = :r and c.name = :n", InfraCertificate.class,
                        "r", arg(a, 0), "n", arg(a, 1)).orElse(null);
                if (c == null) return gone("certificate");
                String res = db.find(NetworkResource.class, c.getResourceId()).getName();
                return pass(c.getExpiresAt().isAfter(Instant.now()), c.getSubject() + " on " + res + " is valid.", c.getSubject() + " on " + res + " expired on " + date(c.getExpiresAt()) + ".");
            }
            case "share_reachable": {
                Device d = byId(Device.class, arg(a, 0));
                FileShare s = byId(FileShare.class, arg(a, 1));
                if (d == null || s == null) return gone("computer or share");
                var p = drives.probePath(s.getUncPath(), null, d.getId());
                return pass(p.ok(), s.getUncPath() + " opens from " + d.getHostname() + ".", s.getUncPath() + " doesn't open from " + d.getHostname() + ": " + p.error()
                        + (p.detail() != null && !p.detail().isEmpty() ? " (" + p.detail() + ")" : ""));
            }
            case "share_writable": {
                FileShare s = byId(FileShare.class, arg(a, 0));
                if (s == null) return gone("share");
                var r = files.shareHasSpace(s.getId(), 1024 * 1024);
                return pass(r.ok(), s.getUncPath() + " has room for new files.", "Writes to " + s.getUncPath() + " fail: " + r.reason());
            }
            case "folder_access": {
                String want = arg(a, 2);
                Employee e = byId(Employee.class, arg(a, 0));
                ShareItem item = byId(ShareItem.class, arg(a, 1));
                if (e == null || item == null) return gone("employee or folder");
                List<String> chain = new ArrayList<>();
                for (ShareItem cur = item; cur != null; cur = cur.getParentId() == null ? null : db.find(ShareItem.class, cur.getParentId())) chain.add(0, cur.getId());
                var acc = shareAccess.effectiveAccessAt(e.getId(), item.getShareId(), chain, null);
                String where = db.find(FileShare.class, item.getShareId()).getUncPath() + "\\" + item.getName();
                if (acc.level().equals(want)) return ok(e.getDisplayName() + " has " + label(want) + " on " + where + ".");
                if (rankAbove(acc.level(), want)) {
                    return fail(e.getDisplayName() + " has " + label(acc.level()) + " on " + where + " — more than the " + label(want) + " needed (excessive access).");
                }
                return fail(e.getDisplayName() + "'s effective access to " + where + " is " + label(acc.level()) + "; " + label(want) + " is needed.");
            }
            case "drive_mapped": {
                String letter = String.valueOf(arg(a, 1)).replaceAll(":$", "") + ":";
                Employee e = byId(Employee.class, arg(a, 0));
                FileShare s = byId(FileShare.class, arg(a, 2));
                if (e == null || s == null) return gone("employee or share");
                Device device = drives.primaryDeviceFor(e.getId());
                var drive = drives.drivesFor(e.getId(), device == null ? null : device.getId(), false).stream().filter(x -> x.letter().equals(letter)).findFirst().orElse(null);
                String who = e.getDisplayName();
                if (drive == null) return fail(who + " has no " + letter + " drive applied" + (device != null ? " on " + device.getHostname() : "") + ".");
                if (!s.getId().equals(drive.shareId())) {
                    return fail(who + "'s " + letter + " drive points at " + drive.uncPath() + ", which " + (drive.shareId() != null ? "is a different share"
                            : "doesn't open (" + drive.error() + ")") + "; it should open " + s.getUncPath() + ".");
                }
                if (!"OK".equals(drive.status())) {
                    return fail(who + "'s " + letter + " drive (" + drive.uncPath() + ") is " + drive.status().toLowerCase(Locale.ROOT) + ": "
                            + (drive.detail() != null ? drive.detail() : drive.error()));
                }
                if ("PERSISTENT".equals(arg(a, 3)) && !drive.persistent()) {
                    return fail(who + "'s " + letter + " drive works now, but it isn't persistent: it will be gone again after the next sign-in.");
                }
                return ok(who + "'s " + letter + " drive opens " + s.getUncPath() + ".");
            }
            case "dns_record_correct": {
                NetworkResource r = byId(NetworkResource.class, arg(a, 0));
                if (r == null) return gone("server");
                String rec = r.getDnsRecordIp();
                return pass(rec == null || rec.isEmpty() || rec.equals(r.getIpAddress()), "The DNS A record for " + r.getName() + " points at " + r.getIpAddress() + ".",
                        "The DNS A record for " + r.getName() + " points at " + rec + ", but the server is at " + r.getIpAddress() + ".");
            }
            case "access_request_fulfilled": {
                AccessRequest req = byId(AccessRequest.class, arg(a, 0));
                if (req == null) return gone("access request");
                if (!List.of("APPROVED", "FULFILLED").contains(req.getStatus())) {
                    return fail("The access request is " + req.getStatus().replace("_", " ").toLowerCase(Locale.ROOT) + "; access can only be granted after approval.");
                }
                Employee e = db.find(Employee.class, req.getEmployeeId());
                FileShare s = db.find(FileShare.class, req.getShareId());
                var acc = shareAccess.effectiveShareAccess(req.getEmployeeId(), req.getShareId());
                String want = req.getLevel();
                if (acc.level().equals(want)) {
                    // Verified the way the requester will use it: the share opens from their computer.
                    Device device = drives.primaryDeviceFor(req.getEmployeeId());
                    var reach = drives.probePath(s.getUncPath(), req.getEmployeeId(), device == null ? null : device.getId());
                    String host = device != null ? device.getHostname() : "their computer";
                    if (!reach.ok()) return fail(e.getDisplayName() + " has " + label(want) + " on " + s.getUncPath() + ", but it doesn't open from " + host + ": " + reach.error());
                    return ok(e.getDisplayName() + " has the approved " + label(want) + " access to " + s.getUncPath() + ", and it opens from " + host + ".");
                }
                if (rankAbove(acc.level(), want)) return fail(e.getDisplayName() + " has " + label(acc.level()) + " on " + s.getUncPath() + " — more than the approved " + label(want) + ".");
                return fail("Approved, but " + e.getDisplayName() + "'s effective access to " + s.getUncPath() + " is still " + label(acc.level()) + ".");
            }
            case "network_resource_online": {
                NetworkResource r = byId(NetworkResource.class, arg(a, 0));
                if (r == null) return gone("network resource");
                return pass("Online".equals(r.getStatus()), r.getName() + " is online.", r.getName() + " is " + r.getStatus() + ".");
            }
            case "software_removed": {
                boolean present = db.count("select count(i) from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.appName = :n and i.status = 'SUCCEEDED'",
                        "d", arg(a, 0), "n", arg(a, 1)) > 0;
                return pass(!present, arg(a, 1) + " is no longer on this computer.", arg(a, 1) + " is still installed.");
            }
            case "asset_holder": {
                Asset asset = byId(Asset.class, arg(a, 0));
                if (asset == null) return gone("asset");
                return pass(asset.getAssignedEmployeeId() != null && asset.getAssignedEmployeeId().equals(arg(a, 1)), asset.getAssetTag() + " is assigned to the right person.",
                        asset.getAssetTag() + " is assigned to the wrong person.");
            }
            case "ticket_not_escalated": {
                Ticket t = byId(Ticket.class, arg(a, 0));
                if (t == null) return gone("ticket");
                return pass(!"PENDING_VENDOR".equals(t.getStatus()), t.getNumber() + " isn't waiting on a vendor.", t.getNumber() + " is parked with a vendor it doesn't need.");
            }
            default:
                return null;
        }
    }
}
