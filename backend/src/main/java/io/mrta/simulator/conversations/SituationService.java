package io.mrta.simulator.conversations;

import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.MajorIncident;
import io.mrta.simulator.domain.model.MajorIncidentUpdate;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.SoftwareCatalogApp;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.identity.AccountPolicyService;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.scenarios.ScenarioSupport;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.tickets.ResolutionValidator;
import java.time.Instant;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Port of employeeChat/situation.ts: what the requester can observe right now, built from the ticket's scenario data and
 * the live database, never from the root cause. Every reply is phrased from this.
 */
@Service
public class SituationService {

    /** One condition as the employee experiences it. */
    public record Observation(String kind, boolean fixed, boolean observable, String error, String now, String fixedLine, String retryAction, String app) {
    }

    public record Line(String author, String body, Instant at) {
    }

    public record Dev(String id, String hostname, String kind, String model, boolean online, String ipAddress, String dnsServers, boolean ethernet, boolean wifi) {
    }

    public record Who(String id, String firstName, String displayName, String jobTitle, String officeLocation, String phoneExtension, String manager) {
    }

    public record Incident(String number, String status, String announced) {
    }

    public record Situation(String ticketId, String ticketNumber, String scenarioId, String type, String status, Who employee, Persona persona, Dev device,
            List<String> otherDeviceHostnames, String printerName, String printerLocation, String shareName, String shareUnc, String app, List<Observation> observations,
            boolean fixed, boolean observable, Instant startedAt, String startedPhrase, boolean affectsOthers, String originalReport, String signInError,
            String cloudSignInError, int reopenCount, Incident incident, List<Line> conversation) {
    }

    static final Map<String, String> KIND = Map.of("WINDOWS_LAPTOP", "laptop", "WINDOWS_DESKTOP", "desktop", "WINDOWS_SERVER", "server", "TABLET", "tablet", "MOBILE", "phone");
    private static final DateTimeFormatter SHORT_TIME = DateTimeFormatter.ofPattern("h:mm a", Locale.US);

    private final Db db;
    private final Catalogs catalogs;
    private final ScenarioSupport support;
    private final ResolutionValidator validator;
    private final AccountPolicyService accounts;
    private final InfrastructureService infra;
    private final ShareAccessService access;
    private final DriveMapService drives;
    private final ObjectMapper mapper;

    public SituationService(Db db, Catalogs catalogs, ScenarioSupport support, ResolutionValidator validator, AccountPolicyService accounts, InfrastructureService infra,
            ShareAccessService access, DriveMapService drives, ObjectMapper mapper) {
        this.db = db;
        this.catalogs = catalogs;
        this.support = support;
        this.validator = validator;
        this.accounts = accounts;
        this.infra = infra;
        this.access = access;
        this.drives = drives;
        this.mapper = mapper;
    }

    public io.mrta.simulator.common.org.Org org() {
        return support.org();
    }

    public String signInErrorFor(Employee e) {
        if (infra.outageState().authDown()) return "There are currently no logon servers available to service the logon request.";
        if (!e.isAdEnabled()) return "Your account has been disabled. Please see your system administrator.";
        if (e.isAdLockedOut()) return "The referenced account is currently locked out and may not be logged on to.";
        var ad = accounts.accountStatus(e);
        if (ad.accountExpired()) return "Your account has expired. Please contact your system administrator.";
        if (ad.passwordExpired()) return "Your password has expired and must be changed.";
        return null;
    }

    static String cloudSignInErrorFor(Employee e) {
        if (!e.isEntraEnabled()) return "Your account has been locked. Contact your support person to unlock it, then try again.";
        if (e.isEntraSignInBlocked()) return "Your sign-in was blocked. You cannot access this right now.";
        return null;
    }

    static String startedPhrase(Instant started, Instant created, String report) {
        String r = report == null ? "" : report.toLowerCase(Locale.ROOT);
        if (r.matches("(?s).*(for weeks|been like that for weeks).*")) return "a few weeks ago — I kept meaning to report it";
        if (r.contains("last week")) return "sometime last week";
        if (r.contains("yesterday")) return "yesterday";
        if (r.contains("since this morning")) return "this morning, first thing";
        if (r.contains("came back from leave")) return "this morning — it was my first day back";
        ZonedDateTime s = started.atZone(LegacyFormat.zone());
        ZonedDateTime c = created.atZone(LegacyFormat.zone());
        String time = SHORT_TIME.format(s);
        if (!s.toLocalDate().equals(c.toLocalDate())) return "yesterday, late in the day";
        return (s.getHour() < 12 ? "this morning" : "this afternoon") + ", around " + time;
    }

    private static String arg(List<String> args, int i) {
        return args.size() > i ? args.get(i) : null;
    }

    private <T> T find(Class<T> type, String id) {
        return id == null ? null : db.find(type, id);
    }

    private static Observation obs(String kind, boolean fixed, String error, String now, String fixedLine, String retry, String app) {
        return new Observation(kind, fixed, true, error, now, fixedLine, retry, app);
    }

    /** One observation per check condition, from live state. */
    Observation observe(String kind, List<String> args, boolean ok, Map<String, String> data, String scenarioId, Dev dev) {
        String devWord = dev != null ? "my " + dev.kind() : "my computer";
        String a0 = arg(args, 0);
        switch (kind) {
            case "account_unlocked", "account_not_expired" -> {
                String err = signInErrorFor(db.find(Employee.class, a0));
                String blocking = err != null && !err.contains("password has expired") ? err : null;
                return obs(kind, ok && blocking == null, blocking, blocking != null ? "when I sign in it says \"" + blocking + "\"" : "I get past the sign-in screen now",
                        "I was able to sign in to my computer.", "tried signing in again", null);
            }
            case "password_reset" -> {
                Employee emp = db.find(Employee.class, a0);
                boolean compromised = "compromised_account".equals(scenarioId);
                String lock = signInErrorFor(emp);
                String err = compromised ? null : lock != null && (lock.contains("locked out") || lock.contains("disabled")) ? lock : "The user name or password is incorrect.";
                return obs(kind, ok, ok ? null : err,
                        ok ? "the new password works"
                                : compromised ? "nothing has changed on my end — I'm still using my old password, and I'm worried someone else has it"
                                        : "I still can't remember it, and every time I try it says \"" + err + "\"",
                        compromised ? "I signed in with the new password." : "I used the temporary password, it made me pick a new one, and I'm signed in.", "tried signing in",
                        null);
            }
            case "sessions_revoked" -> {
                return obs(kind, ok, null, ok ? "my phone and laptop both asked me to sign in again"
                        : "nothing has asked me to sign in again — Outlook on my phone is still signed in as normal", "Everything made me sign in again, including Outlook on my phone.",
                        "checked Outlook on my phone", "Outlook");
            }
            case "entra_signin_allowed" -> {
                String err = cloudSignInErrorFor(db.find(Employee.class, a0));
                return obs(kind, ok && err == null, err, err != null ? "Outlook asks me to sign in and then says \"" + err + "\"" : "Outlook signs in",
                        "Outlook connected and my email is loading again.", "opened Outlook again", "Outlook");
            }
            case "device_online", "dns_correct" -> {
                Device d = db.find(Device.class, a0);
                boolean adapters = d.isEthernetEnabled() || d.isWifiEnabled();
                boolean badDns = !"10.10.1.10,10.10.1.11".equals(d.getDnsServers());
                String error = !adapters ? "No internet" : badDns ? "Hmm, we can't reach this page." : null;
                return obs(kind, ok && error == null, error, !adapters ? "the network icon on " + devWord + " has a little globe with a \"no\" symbol and says \"No internet\", so nothing loads"
                        : badDns ? "the Wi-Fi says connected, but the intranet and the shared drives won't open — Edge says \"Hmm, we can't reach this page.\""
                                : "the internet, the intranet and the shared drives all load",
                        "I'm back online — the intranet and the shared drives open again.", "tried opening the intranet again", "Edge");
            }
            case "service_running", "service_not_disabled" -> {
                String service = arg(args, 1);
                var svc = db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = :n", io.mrta.simulator.domain.model.DeviceService.class,
                        "d", a0, "n", service).orElse(null);
                boolean working = svc != null && "Running".equals(svc.getStatus()) && !"Disabled".equals(svc.getStartType());
                if ("Spooler".equals(service)) {
                    boolean vanished = "spooler_disabled".equals(scenarioId);
                    String error = vanished ? null : "Printer not available";
                    return obs(kind, ok && working, working ? null : error, working ? "my printers are back and things print"
                            : vanished ? "my printers have all disappeared from the list when I go to print, so I can't pick one"
                                    : "nothing comes out — Word says \"Printer not available\" and the jobs just disappear",
                            vanished ? "My printers are back in the list and my document printed." : "It printed! The page came out right away.", "tried printing again", "Word");
                }
                if ("WinDefend".equals(service)) {
                    return obs(kind, ok && working, working ? null : "Virus & threat protection is off. Your device may be vulnerable.",
                            working ? "Windows Security looks normal — all green ticks" : "Windows Security has a red X that says \"Virus & threat protection is off\"",
                            "Windows Security shows all green ticks now.", "opened Windows Security again", null);
                }
                if ("wuauserv".equals(service)) {
                    return obs(kind, ok && working, working ? null : "There were problems installing updates. (0x80070422)",
                            working ? "Windows Update can check for updates now" : "Windows Update says \"There were problems installing updates\" with 0x80070422",
                            "Windows Update can check for updates again.", "clicked Check for updates again", null);
                }
                return new Observation(kind, ok, false, null, "I'm not sure — nothing looks obviously different to me", "Things seem normal.", "had another look", null);
            }
            case "printer_online" -> {
                Printer p = find(Printer.class, a0);
                boolean online = p != null && "Online".equals(p.getStatus()) && p.isSpoolerRunning();
                return obs(kind, ok && online, online ? null : "Offline", online ? p.getName() + " shows Ready and prints"
                        : (p != null ? p.getName() : "the printer") + " still shows \"Offline\" and nothing prints — same for the people around me",
                        (p != null ? p.getName() : "The printer") + " is printing again — my pages just came out.", "sent a test page again", null);
            }
            case "software_installed" -> {
                SoftwareCatalogApp app = find(SoftwareCatalogApp.class, arg(args, 1));
                String name = app != null ? app.getName() : "the app";
                SoftwareInstallation install = app == null ? null
                        : db.first("from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.appName = :n order by i.id", SoftwareInstallation.class, "d",
                                a0, "n", app.getName()).orElse(null);
                String status = install != null ? install.getStatus() : null;
                return obs(kind, ok, "FAILED".equals(status) ? "Install failed" : null, ok ? name + " is in my Start menu and it opens"
                        : "FAILED".equals(status) ? "Company Portal lists " + name + " as \"Install failed\""
                                : "SUCCEEDED".equals(status) ? name + " shows up, but when I open it it says I'm not licensed to use it"
                                        : "PENDING".equals(status) || "IN_PROGRESS".equals(status) ? "Company Portal says " + name + " is installing, but it isn't there yet"
                                                : "I don't see " + name + " anywhere on " + devWord + " yet",
                        name + " is installed — I found it in the Start menu and it opens fine.", "checked the Start menu for " + name, name);
            }
            case "share_access" -> {
                String level = arg(args, 2);
                FileShare share = find(FileShare.class, arg(args, 1));
                var eff = access.effectiveShareAccess(a0, arg(args, 1));
                String path = share != null ? share.getUncPath() : "the shared drive";
                boolean canRead = !"NONE".equals(eff.level());
                boolean canWrite = "MODIFY".equals(eff.level()) || "FULL_CONTROL".equals(eff.level());
                boolean enough = "READ".equals(level) ? canRead : canWrite;
                boolean more = "READ".equals(level) && canWrite;
                String moreLine = "I can open " + path + " — I can even edit and delete files in there, which is more than I asked for";
                return obs(kind, enough,
                        !canRead ? path + " is not accessible. You might not have permission to use this network resource. Access is denied."
                                : !enough ? "You need permission to perform this action" : null,
                        !canRead ? "when I open " + path + " it says \"Access is denied\""
                                : !enough ? "I can open " + path + " and read the files, but when I save it says \"You need permission to perform this action\""
                                        : more ? moreLine : "READ".equals(level) ? "I can open " + path + " and read the files" : "I can open " + path + " and save my changes",
                        more ? moreLine + "." : "READ".equals(level) ? "I can open " + path + " and read everything I needed." : "I can open " + path + " and save files there now.",
                        "tried opening " + path + " again", null);
            }
            case "device_compliant" -> {
                boolean compliant = "COMPLIANT".equals(db.find(Device.class, a0).getComplianceStatus());
                return obs(kind, ok && compliant, compliant ? null : "Your device doesn't meet your organization's requirements.",
                        compliant ? "I haven't had any more warnings and Outlook works"
                                : "Outlook keeps showing a banner that says my device doesn't meet the organization's requirements, and I got another email about it",
                        "No more warnings — Outlook is fine and the banner is gone.", "opened Outlook again", "Outlook");
            }
            case "asset_assigned" -> {
                return obs(kind, ok, null, ok ? "I've got a working computer again" : devWord + " still won't work and I'm stuck using my phone",
                        "I've got the replacement and it works — thank you!", "checked whether the replacement is ready", null);
            }
            case "domain_joined" -> {
                return obs(kind, ok, ok ? null : "The trust relationship between this workstation and the primary domain failed.", ok ? "it lets me sign in again"
                        : "when I sign in it says \"The trust relationship between this workstation and the primary domain failed.\"", "It let me sign in normally this time.",
                        "tried signing in again", null);
            }
            case "local_user_enabled" -> {
                return obs(kind, ok, ok ? null : "Your account has been disabled. Please see your system administrator.",
                        ok ? "the crew says the local admin login works again"
                                : "the crew says the local admin login gives \"Your account has been disabled. Please see your system administrator.\"",
                        "The field crew says the local login works again.", "asked the crew to try the local login again", null);
            }
            case "firewall_rule_disabled" -> {
                return obs(kind, ok, ok ? null : "Unable to reach the billing server. The connection timed out.", ok ? "the billing system loads right away"
                        : "the billing system spins and then says \"Unable to reach the billing server. The connection timed out.\"", "The billing system loads straight away now.",
                        "opened the billing system again", "the billing system");
            }
            case "bitlocker_key_rotated" -> {
                return new Observation(kind, ok, false, null, "the laptop starts up normally — I don't see anything different on my end",
                        "Nothing looks different on my end — it starts up normally.", "restarted it to check", null);
            }
            case "updates_installed" -> {
                return obs(kind, ok, ok ? null : "There were problems installing updates.", ok ? "Windows Update says I'm up to date"
                        : "Windows Update still says \"There were problems installing updates\"", "Windows Update says I'm up to date now.", "checked Windows Update again", null);
            }
            case "entra_device_enabled" -> {
                return obs(kind, ok, ok ? null : "Your device has been disabled. Contact your administrator.", ok ? "Dispatch lets me in"
                        : "Dispatch says \"Your device has been disabled. Contact your administrator.\"", "Dispatch let me in — I can get to the morning schedule.",
                        "tried Dispatch again", "Dispatch");
            }
            case "onboarded" -> {
                return obs(kind, ok, null, ok ? "I can see " + a0 + " in the address book, so it looks like they're set up"
                        : "I haven't seen anything for " + a0 + " yet — they're not in the address book", a0 + " shows up in the address book now. Thank you!",
                        "looked " + a0 + " up in the address book", null);
            }
            case "system_files_healthy" -> {
                return obs(kind, ok, null, ok ? "the Start menu opens and Settings stays open"
                        : "the Start menu still blinks and disappears, and Settings closes as soon as I open it", "The Start menu opens and Settings stays open now.",
                        "clicked Start again", null);
            }
            case "driver_ok" -> {
                DeviceDriver drv = find(DeviceDriver.class, a0);
                boolean camera = drv != null && "Camera".equals(drv.getDeviceClass());
                return obs(kind, ok, ok ? null : camera ? "We couldn't find a camera" : null,
                        ok ? (camera ? "Teams shows my video now" : "both monitors on the dock come on and the flickering has stopped")
                                : camera ? "Teams says \"We couldn't find a camera\" and the Camera app says the same"
                                        : "my two monitors on the dock stay black, and the laptop screen keeps flickering",
                        camera ? "My camera works in Teams again." : "Both monitors came on and the screen isn't flickering anymore.",
                        camera ? "opened the Camera app again" : "unplugged the dock and plugged it back in", camera ? "Teams" : null);
            }
            case "usb_storage_enabled" -> {
                return obs(kind, ok, null, ok ? "the SD card shows up as a drive in File Explorer" : "when I put the SD card in, nothing shows up in File Explorer at all",
                        "The SD card shows up as a drive now.", "put the SD card in again", null);
            }
            case "drive_mapped" -> {
                String l = arg(args, 1);
                FileShare share = find(FileShare.class, arg(args, 2));
                Device pc = drives.primaryDeviceFor(a0);
                var drive = drives.drivesFor(a0, pc != null ? pc.getId() : null, false).stream().filter(d -> d.letter().equals(l + ":")).findFirst().orElse(null);
                String name = share != null ? share.getName() : "shared";
                return obs(kind, ok, ok ? null : drive != null ? drive.error() : null, ok ? "the " + l + ": drive is there and opens"
                        : drive == null ? "there's still no " + l + ": drive in This PC"
                                : "the " + l + ": drive is there but when I open it it says \"" + (drive.error() != null ? drive.error() : "it can't be reached") + "\"",
                        "My " + l + ": drive is back and opens the " + name + " files.", "looked in This PC", "File Explorer");
            }
            case "share_reachable", "share_writable", "folder_access", "dns_record_correct", "network_resource_online", "infra_service_running" -> {
                String shareId = kind.equals("share_reachable") ? arg(args, 1) : kind.equals("share_writable") ? a0 : data.get("shareId");
                FileShare share = find(FileShare.class, shareId);
                String where = share != null ? "the " + share.getName() + " drive" : "the shared drive";
                String err = switch (kind) {
                    case "share_writable" -> "There is not enough space on the disk.";
                    case "folder_access" -> "Access is denied.";
                    case "dns_record_correct" -> "The network name cannot be found.";
                    default -> "The network path was not found.";
                };
                boolean writable = kind.equals("share_writable");
                return obs(kind, ok, ok ? null : err, ok ? where + " is working for me now"
                        : writable ? where + " still won't let me save — \"" + err + "\"" : where + " still says \"" + err + "\"",
                        writable ? "Saving works again." : Character.toUpperCase(where.charAt(0)) + where.substring(1) + " opens again.",
                        writable ? "tried saving the file again" : "tried opening the drive", "File Explorer");
            }
            case "access_request_fulfilled" -> {
                AccessRequest r = find(AccessRequest.class, a0);
                FileShare share = r == null ? null : db.find(FileShare.class, r.getShareId());
                boolean waiting = r != null && ("PENDING_APPROVAL".equals(r.getStatus()) || "PENDING_ADMIN_REVIEW".equals(r.getStatus()));
                return obs(kind, ok, ok ? null : (share != null ? share.getUncPath() : "The share") + " is not accessible. Access is denied.",
                        ok ? "I can open " + (share != null ? share.getName() : "the share") + " now"
                                : waiting ? "I'm still waiting to hear whether it's approved" : "it still says access is denied",
                        "I can get into " + (share != null ? share.getName() : "the share") + " now, thanks.", "tried opening the share", "File Explorer");
            }
            default -> {
                return new Observation(kind, ok, false, null, "I'm not sure anything has changed", "It seems fine now.", "had another look", null);
            }
        }
    }

    private Dev dev(Device d) {
        if (d == null) return null;
        Asset asset = db.first("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", d.getId()).orElse(null);
        return new Dev(d.getId(), d.getHostname(), KIND.getOrDefault(d.getDeviceType(), "laptop"), asset != null ? asset.getManufacturer() + " " + asset.getModel() : null,
                "ONLINE".equals(d.getOnlineStatus()), d.getIpAddress(), d.getDnsServers(), d.isEthernetEnabled(), d.isWifiEnabled());
    }

    private JsonNode scenarioMeta(String id) {
        if (id == null) return null;
        for (JsonNode s : catalogs.current().path("scenarios")) if (s.path("id").asString().equals(id)) return s;
        return null;
    }

    private JsonNode spec(String id) {
        if (id == null) return null;
        for (JsonNode s : catalogs.current().path("scenarioSpecs")) if (s.path("id").asString().equals(id)) return s;
        return null;
    }

    /** The scenario's own employee view (factory specs; admin-mistake follow-ups store theirs as viewJson). */
    private Observation ownedView(String scenarioId, Map<String, String> data, boolean ok) {
        JsonNode v;
        if ("secondary_admin_error".equals(scenarioId)) {
            if (!data.containsKey("viewJson")) return null;
            v = mapper.readTree(data.get("viewJson"));
        } else {
            JsonNode spec = spec(scenarioId);
            if (spec == null) return null; // TODO(incidents): incident scenarios bring their own view with the incidents module.
            JsonNode raw = spec.path("view");
            var o = mapper.createObjectNode();
            o.put("now", support.fill(raw.path("now").asString(), data));
            o.put("fixedLine", support.fill(raw.path("fixedLine").asString(), data));
            o.put("retryAction", support.fill(raw.path("retryAction").asString(), data));
            if (raw.hasNonNull("error") && !raw.path("error").asString().isEmpty()) o.put("error", support.fill(raw.path("error").asString(), data));
            else o.putNull("error");
            if (raw.hasNonNull("app")) o.put("app", raw.path("app").asString());
            else o.putNull("app");
            v = o;
        }
        String error = v.hasNonNull("error") ? v.path("error").asString() : null;
        String app = v.hasNonNull("app") ? v.path("app").asString() : null;
        return new Observation(scenarioId, ok, true, ok ? null : error, v.path("now").asString(), v.path("fixedLine").asString(), v.path("retryAction").asString(), app);
    }

    /** Call inside a transaction. */
    public Situation buildSituation(String ticketId) {
        Ticket t = db.find(Ticket.class, ticketId);
        Employee e = db.find(Employee.class, t.getRequestingEmployeeId());
        Map<String, String> data = new LinkedHashMap<>();
        if (t.getScenarioDataJson() != null && !t.getScenarioDataJson().isEmpty()) {
            mapper.readTree(t.getScenarioDataJson()).properties().forEach(x -> data.put(x.getKey(), x.getValue().isString() ? x.getValue().asString()
                    : x.getValue().isNumber() ? LegacyFormat.jsNumber(x.getValue().asDouble()) : x.getValue().toString()));
        }
        List<Device> own = db.list("from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false order by d.hostname, d.id", Device.class, "e",
                e.getId());
        Device dataDevice = find(Device.class, data.get("deviceId"));
        Device d = t.getAffectedDeviceId() != null ? db.find(Device.class, t.getAffectedDeviceId()) : null;
        if (d == null) d = dataDevice;
        if (d == null && !own.isEmpty()) d = own.get(0);
        Dev device = dev(d);

        List<Observation> observations = new ArrayList<>();
        String check = t.getResolutionCheck();
        boolean hasCheck = check != null && !check.isEmpty();
        Observation owned = hasCheck && scenarioMeta(t.getScenarioId()) != null ? ownedView(t.getScenarioId(), data, validator.validateResolution(check).ok()) : null;
        if (owned != null) {
            observations.add(owned);
        } else if (hasCheck) {
            for (var part : ResolutionValidator.splitCheck(check)) {
                String one = part.kind() + ":" + String.join(":", part.args());
                boolean ok = validator.validateResolution(one).ok();
                observations.add(observe(part.kind(), part.args(), ok, data, t.getScenarioId(), device));
            }
        }

        Printer printer = find(Printer.class, data.get("printerId"));
        FileShare share = find(FileShare.class, data.get("shareId"));
        String app;
        if (data.get("appId") != null) {
            SoftwareCatalogApp a = find(SoftwareCatalogApp.class, data.get("appId"));
            app = a != null ? a.getName() : null;
        } else {
            app = observations.stream().map(Observation::app).filter(x -> x != null && !x.isEmpty()).findFirst().orElse(null);
        }
        List<TicketComment> comments = db.list("from TicketComment c where c.environmentId = :env and c.ticketId = :t order by c.createdAt, c.id", TicketComment.class, "t",
                ticketId);
        String firstEmployeeComment = comments.stream().filter(c -> "EMPLOYEE".equals(c.getAuthorType())).map(TicketComment::getBody).findFirst().orElse(null);
        long offsetMin = 20 + Persona.hash(t.getId()) % 160;
        Instant startedAt = t.getCreatedAt().minusSeconds(offsetMin * 60);
        boolean anyVisible = observations.stream().anyMatch(Observation::observable);

        Employee manager = find(Employee.class, e.getManagerId());
        Department dept = find(Department.class, e.getDepartmentId());
        Incident incident = null;
        MajorIncident mi = find(MajorIncident.class, t.getMajorIncidentId());
        if (mi != null) {
            String announced = db.top(1, "from MajorIncidentUpdate u where u.environmentId = :env and u.incidentId = :i and u.kind = 'COMMUNICATION' order by u.createdAt desc, u.id desc",
                    MajorIncidentUpdate.class, "i", mi.getId()).stream().map(MajorIncidentUpdate::getBody).findFirst().orElse(null);
            incident = new Incident(mi.getNumber(), mi.getStatus(), announced);
        }
        String hostname = device != null ? device.hostname() : null;
        return new Situation(t.getId(), t.getNumber(), t.getScenarioId(), t.getType(), t.getStatus(),
                new Who(e.getId(), e.getFirstName(), e.getDisplayName(), e.getJobTitle(), e.getOfficeLocation(), e.getPhoneExtension(), manager != null ? manager.getDisplayName() : null),
                Persona.of(e.getId(), e.getFirstName(), e.getJobTitle(), dept != null ? dept.getName() : null), device,
                own.stream().map(Device::getHostname).filter(h -> !h.equals(hostname)).toList(), printer != null ? printer.getName() : null,
                printer != null ? printer.getLocation() : null, share != null ? share.getName() : null, share != null ? share.getUncPath() : null, app, observations,
                !observations.isEmpty() && observations.stream().allMatch(Observation::fixed), anyVisible, startedAt,
                startedPhrase(startedAt, t.getCreatedAt(), firstEmployeeComment), "printer_offline".equals(t.getScenarioId()) || t.getMajorIncidentId() != null,
                firstEmployeeComment, signInErrorFor(e), cloudSignInErrorFor(e), t.getReopenCount(), incident,
                comments.stream().filter(c -> "CUSTOMER".equals(c.getVisibility())).map(c -> new Line(c.getAuthorType(), c.getBody(), c.getCreatedAt())).toList());
    }
}
