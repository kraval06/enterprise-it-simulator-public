package io.mrta.simulator.automation;

import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceSettingsService;
import io.mrta.simulator.devices.DeviceToolsService;
import io.mrta.simulator.devices.DriverCatalog;
import io.mrta.simulator.devices.DriverService;
import io.mrta.simulator.devices.RegistryService;
import io.mrta.simulator.devices.WindowsUpdateService;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.DevicePrinter;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.identity.EmployeeService;
import io.mrta.simulator.identity.MailboxService;
import io.mrta.simulator.printers.PrinterService;
import io.mrta.simulator.shares.AccessRequestService;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.DriveMapService.DriveStatus;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.terminal.CommandService;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.timeline.TicketEventService;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.stream.Collectors;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of playbooks.ts: one playbook per resolution-check kind Automated Support may handle on its own. {@code inspect}
 * and {@code issue} only read state; {@code fix} changes it through the same services the consoles and PowerShell use.
 * Whether the problem is fixed is decided afterwards by the validator. All methods run inside the caller's transaction.
 *
 * Deliberately not automated (they stay with a technician): password resets, sign-in blocks, grants that need approval,
 * re-enabling accounts, USB and firewall policy, physical repairs, onboarding, infrastructure servers.
 */
@Component
public class Playbooks {

    /** What is being checked (employee-facing), an employee-safe diagnostic, the technician detail, the resource. */
    public record Inspection(String employee, String diagnostic, String internal, String resource) {
    }

    /** The usual fix doesn't apply: the cause is something else. */
    public static class NothingToChange extends RuntimeException {
        public NothingToChange(String message) {
            super(message);
        }
    }

    public abstract static class Playbook {
        String topic(List<String> a) {
            return "";
        }

        /** The computer this condition is on (for the remote connection), if any. */
        String device(List<String> a) {
            return null;
        }

        /** A reason automation must not act, or null. */
        String authorize(List<String> a) {
            return null;
        }

        abstract Inspection inspect(List<String> a);

        abstract String issue(List<String> a);

        abstract String fixing(List<String> a);

        abstract String fix(List<String> a, SimActor actor);

        abstract String verify();
    }

    private static final Map<String, String> SERVICE_TOPICS = Map.of("Spooler", "printing", "wuauserv", "Windows Update", "Dnscache", "network", "Dhcp", "network",
            "WlanSvc", "Wi-Fi", "LanmanWorkstation", "shared drive", "AudioSrv", "sound", "WinDefend", "security", "MpsSvc", "security", "bthserv", "Bluetooth");

    private final Db db;
    private final DeviceOps ops;
    private final io.mrta.simulator.devices.DeviceService devices;
    private final PrinterService printers;
    private final EmployeeService employees;
    private final MailboxService mailboxes;
    private final WindowsUpdateService updates;
    private final DriverService drivers;
    private final DeviceToolsService tools;
    private final DeviceSettingsService settings;
    private final RegistryService registry;
    private final ObjectProvider<CommandService> commands;
    private final ShareAccessService access;
    private final DriveMapService drives;
    private final ObjectProvider<AccessRequestService> requests;
    private final SimAuditService audit;
    private final ObjectMapper mapper;
    private final Map<String, Playbook> playbooks = new LinkedHashMap<>();

    Playbooks(Db db, DeviceOps ops, io.mrta.simulator.devices.DeviceService devices, PrinterService printers, EmployeeService employees, MailboxService mailboxes,
            WindowsUpdateService updates, DriverService drivers, DeviceToolsService tools, DeviceSettingsService settings, RegistryService registry,
            ObjectProvider<CommandService> commands, ShareAccessService access, DriveMapService drives, ObjectProvider<AccessRequestService> requests, SimAuditService audit,
            ObjectMapper mapper) {
        this.db = db;
        this.ops = ops;
        this.devices = devices;
        this.printers = printers;
        this.employees = employees;
        this.mailboxes = mailboxes;
        this.updates = updates;
        this.drivers = drivers;
        this.tools = tools;
        this.settings = settings;
        this.registry = registry;
        this.commands = commands;
        this.access = access;
        this.drives = drives;
        this.requests = requests;
        this.audit = audit;
        this.mapper = mapper;
        register();
    }

    public Playbook playbookFor(String kind) {
        return kind == null ? null : playbooks.get(kind);
    }

    public List<String> automatedCheckKinds() {
        return List.copyOf(playbooks.keySet());
    }

    /** Order of repair: a disabled service has to be re-enabled before it can be started. */
    public static int fixOrder(String kind) {
        return "service_not_disabled".equals(kind) ? 0 : 1;
    }

    public String topicOf(String kind, List<String> args) {
        Playbook p = playbooks.get(kind);
        return p == null ? kind : p.topic(args);
    }

    // ── helpers ──

    private static String arg(List<String> a, int i) {
        return i < a.size() ? a.get(i) : null;
    }

    private Device deviceRow(String id) {
        return db.require(Device.class, id, "Device");
    }

    private String host(String deviceId) {
        Device d = deviceId == null ? null : db.find(Device.class, deviceId);
        return d == null ? "the computer" : d.getHostname();
    }

    private String yourPc(String deviceId) {
        return "your computer (" + host(deviceId) + ")";
    }

    private io.mrta.simulator.domain.model.DeviceService service(String deviceId, String name) {
        return db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = :n", io.mrta.simulator.domain.model.DeviceService.class,
                "d", deviceId, "n", name).orElse(null);
    }

    private static String friendly(String name, String displayName) {
        return TicketEventService.friendlyService(name, displayName);
    }

    private FileShare share(String id) {
        return db.require(FileShare.class, id, "FileShare");
    }

    private Printer printer(String id) {
        return db.require(Printer.class, id, "Printer");
    }

    private static String lower(String s) {
        return s == null ? null : s.toLowerCase(Locale.ROOT);
    }

    private static String label(String level) {
        return ShareAccessService.ACCESS_LABEL.get(level);
    }

    private static String jsIso(Instant i) {
        return i == null ? null : JsonConfig.JS_ISO.format(i);
    }

    private static String undef(Object o) {
        return o == null ? "undefined" : String.valueOf(o);
    }

    private DriveStatus driveAt(String e, String deviceId, String letter) {
        return drives.drivesFor(e, deviceId, false).stream().filter(d -> letter.equals(d.letter())).findFirst().orElse(null);
    }

    private static String capitalize(String s) {
        return s.isEmpty() ? s : Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }

    private abstract class OnDevice extends Playbook {
        @Override
        String device(List<String> a) {
            return arg(a, 0);
        }
    }

    private void register() {
        // An approved shared drive request. Never acts before approval (authorize); the grant is the approved group only.
        playbooks.put("access_request_fulfilled", new Playbook() {
            String topic(List<String> a) {
                return "shared drive access";
            }

            String authorize(List<String> a) {
                AccessRequest r = db.find(AccessRequest.class, arg(a, 0));
                if (r == null) return "the access request no longer exists";
                String s = r.getStatus();
                if ("PENDING_APPROVAL".equals(s) || "PENDING_ADMIN_REVIEW".equals(s)) return "the request is still waiting for approval";
                if ("DENIED".equals(s) || "EXPIRED".equals(s) || "CANCELLED".equals(s)) return "the request was " + lower(s);
                return null;
            }

            Inspection inspect(List<String> a) {
                AccessRequest r = db.require(AccessRequest.class, arg(a, 0), "AccessRequest");
                FileShare s = share(r.getShareId());
                var cur = access.effectiveShareAccess(r.getEmployeeId(), r.getShareId());
                return new Inspection("Reviewing your current permissions on the " + s.getName() + " shared drive.",
                        "Current access: " + label(cur.level()) + "; requested: " + label(r.getLevel()) + "; approved by "
                                + (r.getDecidedByName() != null ? r.getDecidedByName() : "(not recorded)"),
                        "share=" + s.getUncPath() + " level=" + cur.level() + " want=" + r.getLevel() + " group=" + r.getGroupName(), s.getName());
            }

            String issue(List<String> a) {
                AccessRequest r = db.require(AccessRequest.class, arg(a, 0), "AccessRequest");
                return "Your " + label(r.getLevel()) + " access to " + share(r.getShareId()).getName() + " was approved but not yet applied.";
            }

            String fixing(List<String> a) {
                return "Updating your Active Directory group membership with the approved access.";
            }

            String fix(List<String> a, SimActor actor) {
                ObjectNode r = requests.getObject().fulfillAccessRequest(arg(a, 0), actor);
                JsonNode v = r.path("verification");
                if (!r.path("added").asBoolean() && !v.path("accessOk").asBoolean())
                    throw new NothingToChange("Already in the approved group, but access is still " + v.path("level").asString() + ": " + v.path("text").asString());
                return "Applied the approved access to your account. " + (v.path("ok").asBoolean() ? "Verified the shared drive opens." : "Verification is still pending.");
            }

            String verify() {
                return "Verifying shared drive access";
            }
        });

        // A drive letter that's missing, stale, disconnected or mapped with the wrong account. Fixes stay on the user's
        // own computer (remap, reconnect, gpupdate); a broken GPO, missing permission or server fault goes to a technician.
        playbooks.put("drive_mapped", new Playbook() {
            String topic(List<String> a) {
                return "mapped drive";
            }

            String device(List<String> a) {
                Device d = drives.primaryDeviceFor(arg(a, 0));
                return d == null ? null : d.getId();
            }

            Inspection inspect(List<String> a) {
                String e = arg(a, 0), l = arg(a, 1);
                Device device = drives.primaryDeviceFor(e);
                FileShare s = share(arg(a, 2));
                DriveStatus d = driveAt(e, device == null ? null : device.getId(), l + ":");
                return new Inspection("Checking your " + l + ": drive on " + (device != null ? "your computer (" + device.getHostname() + ")" : "your account") + ".",
                        d != null ? l + ": → " + d.uncPath() + " (" + ("GPO".equals(d.source()) ? "Group Policy" : "mapped by you") + "): "
                                + ("OK".equals(d.status()) ? "connected" : d.error() != null ? d.error() : d.status()) : l + ": isn't mapped",
                        d != null ? d.source() + " " + d.uncPath() + " status=" + d.status() + " cred=" + undef(d.credentialUser()) + " detail=" + undef(d.detail())
                                : "no " + l + ": drive; expected " + s.getUncPath(),
                        s.getName());
            }

            String issue(List<String> a) {
                String e = arg(a, 0), l = arg(a, 1);
                Device device = drives.primaryDeviceFor(e);
                DriveStatus d = driveAt(e, device == null ? null : device.getId(), l + ":");
                FileShare s = share(arg(a, 2));
                if (d == null) return "Your " + l + ": drive wasn't mapped.";
                if ("DISCONNECTED".equals(d.status())) return "Your " + l + ": drive was disconnected.";
                if (!s.getId().equals(d.shareId())) return "Your " + l + ": drive pointed at an old location (" + d.uncPath() + ").";
                return "Your " + l + ": drive couldn't open " + s.getName() + ".";
            }

            String fixing(List<String> a) {
                return "Repairing your " + arg(a, 1) + ": drive mapping.";
            }

            String authorize(List<String> a) {
                DrivePlan p = drivePlan(arg(a, 0), arg(a, 1), arg(a, 2));
                return "blocked".equals(p.kind()) ? p.reason() : null;
            }

            String fix(List<String> a, SimActor actor) {
                String e = arg(a, 0), l = arg(a, 1);
                Device device = drives.primaryDeviceFor(e);
                String deviceId = device == null ? null : device.getId();
                FileShare s = share(arg(a, 2));
                String letter = l + ":";
                DrivePlan plan = drivePlan(e, l, arg(a, 2));
                switch (plan.kind()) {
                    case "reconnect" -> {
                        var r = drives.reconnectDrive(e, deviceId, letter, actor);
                        if (r.reconnected()) return "Reconnected your " + letter + " drive.";
                        throw new NothingToChange(r.error() != null ? r.error() : letter + " didn't reconnect.");
                    }
                    case "gpupdate" -> {
                        var applied = drives.applyUserPolicy(e, Instant.now());
                        audit.log(actor, "GPUPDATE", "Device", deviceId != null ? deviceId : e, "gpupdate /force: " + applied.drives().size() + " drive map(s) applied", true, e);
                        return "Refreshed Group Policy on your computer; your " + letter + " drive is back.";
                    }
                    case "map" -> {
                        if (driveAt(e, deviceId, letter) != null) drives.unmapDrive(e, letter, actor, deviceId);
                        drives.mapDrive(e, deviceId, letter, s.getUncPath(), true, null, actor);
                        return "Mapped your " + letter + " drive to " + s.getUncPath() + " so it reconnects at every sign-in.";
                    }
                    default -> throw new NothingToChange(plan.reason());
                }
            }

            String verify() {
                return "Opening the drive to confirm it works";
            }
        });

        // Only the computer-side causes: its network adapters and DNS client settings.
        playbooks.put("share_reachable", new OnDevice() {
            String topic(List<String> a) {
                return "shared drive";
            }

            Inspection inspect(List<String> a) {
                String d = arg(a, 0);
                FileShare s = share(arg(a, 1));
                var p = drives.probePath(s.getUncPath(), null, d);
                return new Inspection("Testing the connection from " + yourPc(d) + " to " + s.getName() + ".", p.ok() ? s.getUncPath() + " opens" : s.getUncPath() + ": " + p.error(),
                        p.detail() != null ? p.detail() : "ok", s.getName());
            }

            String issue(List<String> a) {
                FileShare s = share(arg(a, 1));
                Device x = deviceRow(arg(a, 0));
                if (!"ONLINE".equals(x.getOnlineStatus())) return "Your computer wasn't connected to the network.";
                if (!x.getDnsServers().replaceAll("\\s", "").equals(ResolutionValidator.CORPORATE_DNS))
                    return "Your computer was using the wrong DNS servers, so it couldn't find the file server.";
                return "Your computer couldn't reach " + s.getName() + ".";
            }

            String fixing(List<String> a) {
                return "Repairing your computer's network settings.";
            }

            String fix(List<String> a, SimActor actor) {
                String d = arg(a, 0);
                Device x = deviceRow(d);
                List<String> done = new ArrayList<>();
                if (!x.isEthernetEnabled() || (!x.isWifiEnabled() && !"WINDOWS_DESKTOP".equals(x.getDeviceType()))) {
                    devices.setNetworkAdapter(d, true, true, actor);
                    done.add("re-enabled the network adapters");
                }
                if (!x.getDnsServers().replaceAll("\\s", "").equals(ResolutionValidator.CORPORATE_DNS)) {
                    devices.setDnsServers(d, ResolutionValidator.CORPORATE_DNS, actor);
                    done.add("set the company DNS servers");
                }
                if (done.isEmpty()) {
                    var p = drives.probePath(share(arg(a, 1)).getUncPath(), null, d);
                    throw new NothingToChange("The computer's own settings are fine; the problem is elsewhere: "
                            + (p.detail() != null ? p.detail() : p.error() != null ? p.error() : "unknown") + ".");
                }
                return "On your computer: " + String.join(" and ", done) + ".";
            }

            String verify() {
                return "Opening the shared drive to confirm it works";
            }
        });

        playbooks.put("service_not_disabled", new OnDevice() {
            String topic(List<String> a) {
                return SERVICE_TOPICS.getOrDefault(arg(a, 1), "Windows service");
            }

            Inspection inspect(List<String> a) {
                var s = service(arg(a, 0), arg(a, 1));
                return new Inspection("Checking the " + friendly(arg(a, 1), s == null ? null : s.getDisplayName()) + " on " + yourPc(arg(a, 0)) + ".",
                        s != null ? "Startup type: " + s.getStartType() + "; status: " + s.getStatus() : "Service not found",
                        arg(a, 1) + ": startType=" + undef(s == null ? null : s.getStartType()) + " status=" + undef(s == null ? null : s.getStatus()), arg(a, 1));
            }

            String issue(List<String> a) {
                var s = service(arg(a, 0), arg(a, 1));
                return "The " + friendly(arg(a, 1), s == null ? null : s.getDisplayName()) + " was set to Disabled, so it can't start.";
            }

            String fixing(List<String> a) {
                return "Setting the " + friendly(arg(a, 1), null) + " to start automatically.";
            }

            String fix(List<String> a, SimActor actor) {
                devices.setServiceStartType(arg(a, 0), arg(a, 1), "Automatic", actor);
                return "Set the " + friendly(arg(a, 1), null) + " to start automatically.";
            }

            String verify() {
                return "Confirming the service can start";
            }
        });

        playbooks.put("service_running", new OnDevice() {
            String topic(List<String> a) {
                return SERVICE_TOPICS.getOrDefault(arg(a, 1), "Windows service");
            }

            Inspection inspect(List<String> a) {
                var s = service(arg(a, 0), arg(a, 1));
                return new Inspection("Checking the " + friendly(arg(a, 1), s == null ? null : s.getDisplayName()) + " on " + yourPc(arg(a, 0)) + ".",
                        s != null ? "Status: " + s.getStatus() + "; startup type: " + s.getStartType() : "Service not found",
                        arg(a, 1) + ": status=" + undef(s == null ? null : s.getStatus()) + " startType=" + undef(s == null ? null : s.getStartType()), arg(a, 1));
            }

            String issue(List<String> a) {
                var s = service(arg(a, 0), arg(a, 1));
                return "The " + friendly(arg(a, 1), s == null ? null : s.getDisplayName()) + " on your computer was " + (s == null ? "not running" : lower(s.getStatus())) + ".";
            }

            String fixing(List<String> a) {
                return "Starting the " + friendly(arg(a, 1), null) + " on your computer.";
            }

            String fix(List<String> a, SimActor actor) {
                devices.setServiceStatus(arg(a, 0), arg(a, 1), "Running", actor);
                Device d = db.find(Device.class, arg(a, 0));
                if (d != null && d.isIntuneEnrolled()) devices.syncDevice(arg(a, 0), actor);
                return "Started the " + friendly(arg(a, 1), null) + " on your computer.";
            }

            String verify() {
                return "Confirming the service is running";
            }
        });

        playbooks.put("printer_online", new Playbook() {
            String topic(List<String> a) {
                return "printing";
            }

            Inspection inspect(List<String> a) {
                Printer p = printer(arg(a, 0));
                return new Inspection("Checking the printer " + p.getName() + ": its connection and print queue.",
                        "Printer status: " + p.getStatus() + "; print queue service: " + (p.isSpoolerRunning() ? "running" : "stopped") + "; " + p.getQueuedJobs() + " job(s) waiting",
                        "status=" + p.getStatus() + " spoolerRunning=" + p.isSpoolerRunning() + " queuedJobs=" + p.getQueuedJobs(), p.getName());
            }

            String issue(List<String> a) {
                Printer p = printer(arg(a, 0));
                return !p.isSpoolerRunning() ? "The print queue for " + p.getName() + " had stopped, so jobs weren't reaching the printer."
                        : "The printer " + p.getName() + " was showing as " + p.getStatus() + ".";
            }

            String fixing(List<String> a) {
                return "Restarting the print queue and bringing " + printer(arg(a, 0)).getName() + " back online.";
            }

            String fix(List<String> a, SimActor actor) {
                String id = arg(a, 0);
                Printer p = printer(id);
                String name = p.getName();
                List<String> done = new ArrayList<>();
                if (!p.isSpoolerRunning()) {
                    printers.restartPrintSpooler(id, actor);
                    done.add("restarted its print queue");
                }
                db.flush();
                if (!"Online".equals(printer(id).getStatus())) {
                    printers.setPrinterStatus(id, "Online", actor);
                    done.add("brought it back online");
                }
                if (done.isEmpty()) throw new NothingToChange("The printer is online and its queue is running; the cause is elsewhere.");
                return "For " + name + ": " + String.join(" and ", done) + ".";
            }

            String verify() {
                return "Testing that the printer accepts jobs";
            }
        });

        playbooks.put("print_queue_clear", new Playbook() {
            String topic(List<String> a) {
                return "printing";
            }

            Inspection inspect(List<String> a) {
                Printer p = printer(arg(a, 0));
                return new Inspection("Reviewing the print queue for " + p.getName() + ".", p.getQueuedJobs() + " job(s) waiting in the queue", "queuedJobs=" + p.getQueuedJobs(),
                        p.getName());
            }

            String issue(List<String> a) {
                return "Print jobs were stuck in the queue for " + printer(arg(a, 0)).getName() + ".";
            }

            String fixing(List<String> a) {
                return "Clearing the stuck print jobs.";
            }

            String fix(List<String> a, SimActor actor) {
                printers.clearPrintQueue(arg(a, 0), actor);
                return "Cleared the stuck print jobs.";
            }

            String verify() {
                return "Checking the print queue is empty";
            }
        });

        playbooks.put("default_printer", new OnDevice() {
            String topic(List<String> a) {
                return "printing";
            }

            Inspection inspect(List<String> a) {
                String d = arg(a, 0);
                String def = db.list("from DevicePrinter m where m.environmentId = :env and m.deviceId = :d", DevicePrinter.class, "d", d).stream().filter(DevicePrinter::isIsDefault)
                        .findFirst().map(m -> printer(m.getPrinterId()).getName()).orElse("none");
                return new Inspection("Checking which printer is the default on " + yourPc(d) + ".", "Default printer: " + def, "default=" + def + "; expected=" + arg(a, 1), host(d));
            }

            String issue(List<String> a) {
                return "Your computer's default printer was set to the wrong printer.";
            }

            String fixing(List<String> a) {
                return "Setting " + printer(arg(a, 1)).getName() + " as your default printer.";
            }

            String fix(List<String> a, SimActor actor) {
                settings.applyDeviceSetting(arg(a, 0), Map.of("action", "printer-default", "printerId", arg(a, 1)), actor);
                return "Set " + printer(arg(a, 1)).getName() + " as your default printer.";
            }

            String verify() {
                return "Confirming the default printer";
            }
        });

        playbooks.put("printer_connected", new OnDevice() {
            String topic(List<String> a) {
                return "printing";
            }

            Inspection inspect(List<String> a) {
                String d = arg(a, 0);
                long n = db.count("select count(m) from DevicePrinter m where m.environmentId = :env and m.deviceId = :d", "d", d);
                return new Inspection("Checking which printers are installed on " + yourPc(d) + ".", n + " printer(s) installed", "devicePrinters=" + n, host(d));
            }

            String issue(List<String> a) {
                return "The printer " + printer(arg(a, 1)).getName() + " wasn't installed on your computer.";
            }

            String fixing(List<String> a) {
                return "Adding the printer " + printer(arg(a, 1)).getName() + " to your computer.";
            }

            String fix(List<String> a, SimActor actor) {
                settings.applyDeviceSetting(arg(a, 0), Map.of("action", "printer-add", "printerId", arg(a, 1)), actor);
                return "Added the printer " + printer(arg(a, 1)).getName() + " to your computer.";
            }

            String verify() {
                return "Confirming the printer is installed";
            }
        });

        playbooks.put("device_online", new OnDevice() {
            String topic(List<String> a) {
                return "network";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                return new Inspection("Checking the network adapters on " + yourPc(arg(a, 0)) + ".",
                        "Ethernet adapter: " + (x.isEthernetEnabled() ? "enabled" : "disabled") + "; Wi-Fi adapter: " + (x.isWifiEnabled() ? "enabled" : "disabled")
                                + "; network cable: " + (x.isEthernetCableConnected() ? "connected" : "not connected") + "; status: " + lower(x.getOnlineStatus()),
                        "ethernetEnabled=" + x.isEthernetEnabled() + " wifiEnabled=" + x.isWifiEnabled() + " cable=" + x.isEthernetCableConnected() + " onlineStatus="
                                + x.getOnlineStatus() + " ip=" + x.getIpAddress(),
                        x.getHostname());
            }

            String issue(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                List<String> off = new ArrayList<>();
                if (!x.isEthernetEnabled()) off.add("Ethernet");
                if (!x.isWifiEnabled()) off.add("Wi-Fi");
                return !off.isEmpty()
                        ? "Your computer's " + String.join(" and ", off) + " adapter" + (off.size() > 1 ? "s were" : " was") + " disabled, so it had no network connection."
                        : "Your computer had no network connection although its adapters are enabled.";
            }

            String fixing(List<String> a) {
                return "Re-enabling your computer's network adapter.";
            }

            String fix(List<String> a, SimActor actor) {
                Device x = deviceRow(arg(a, 0));
                boolean eth = x.isEthernetEnabled(), wifi = x.isWifiEnabled();
                if (eth && wifi) throw new NothingToChange("Both adapters are already enabled; the cause is elsewhere (cable, driver or hardware).");
                devices.setNetworkAdapter(arg(a, 0), eth ? null : true, wifi ? null : true, actor);
                List<String> names = new ArrayList<>();
                if (!eth) names.add("Ethernet");
                if (!wifi) names.add("Wi-Fi");
                return "Re-enabled the " + String.join(" and ", names) + " adapter on your computer.";
            }

            String verify() {
                return "Testing network connectivity";
            }
        });

        playbooks.put("dns_correct", new OnDevice() {
            String topic(List<String> a) {
                return "network";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                return new Inspection("Reviewing the IP and DNS configuration on " + yourPc(arg(a, 0)) + ".",
                        "DNS servers: " + x.getDnsServers() + " (" + ops.org().o().shortName() + " uses " + ResolutionValidator.CORPORATE_DNS + ")",
                        "dnsServers=" + x.getDnsServers() + " ip=" + x.getIpAddress() + " static=" + x.isStaticIp(), x.getHostname());
            }

            String issue(List<String> a) {
                return "Your computer was using the wrong DNS servers, so it couldn't find company websites and services.";
            }

            String fixing(List<String> a) {
                return "Updating your computer's DNS settings to the company servers.";
            }

            String fix(List<String> a, SimActor actor) {
                devices.setDnsServers(arg(a, 0), ResolutionValidator.CORPORATE_DNS, actor);
                return "Updated your computer's DNS settings to the company DNS servers.";
            }

            String verify() {
                return "Testing name resolution and connectivity";
            }
        });

        playbooks.put("ip_dhcp", new OnDevice() {
            String topic(List<String> a) {
                return "network";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                return new Inspection("Reviewing the IP configuration on " + yourPc(arg(a, 0)) + ".",
                        "IP address: " + (x.getIpAddress() != null ? x.getIpAddress() : "none") + " (" + (x.isStaticIp() ? "set manually" : "automatic (DHCP)") + ")",
                        "ip=" + x.getIpAddress() + " static=" + x.isStaticIp(), x.getHostname());
            }

            String issue(List<String> a) {
                return "Your computer had a manually set IP address that doesn't work on the company network.";
            }

            String fixing(List<String> a) {
                return "Switching your computer back to automatic IP addressing (DHCP).";
            }

            String fix(List<String> a, SimActor actor) {
                devices.setIpConfiguration(arg(a, 0), "dhcp", null, actor);
                return "Switched your computer back to automatic IP addressing (DHCP).";
            }

            String verify() {
                return "Testing network connectivity";
            }
        });

        playbooks.put("proxy_disabled", new OnDevice() {
            String topic(List<String> a) {
                return "network";
            }

            Inspection inspect(List<String> a) {
                return new Inspection("Checking the internet proxy settings on " + yourPc(arg(a, 0)) + ".", null, "HKLM " + proxyPath() + " ProxyEnable", host(arg(a, 0)));
            }

            String issue(List<String> a) {
                return "Your computer was sending web traffic through a proxy server that isn't in use.";
            }

            String fixing(List<String> a) {
                return "Turning off the incorrect proxy setting.";
            }

            String fix(List<String> a, SimActor actor) {
                registry.setRegistryValue(arg(a, 0), proxyPath(), "ProxyEnable", "REG_DWORD", "0", actor);
                return "Turned off the incorrect proxy setting on your computer.";
            }

            String verify() {
                return "Testing web access";
            }
        });

        playbooks.put("account_unlocked", new Playbook() {
            String topic(List<String> a) {
                return "account";
            }

            String authorize(List<String> a) {
                Employee e = db.find(Employee.class, arg(a, 0));
                if (e == null || e.getDeletedAt() != null) return "the account no longer exists";
                if (!"ACTIVE".equals(e.getEmploymentStatus())) return "the employee is " + lower(e.getEmploymentStatus()).replaceFirst("_", " ");
                if (!e.isAdEnabled()) return "the account is disabled — re-enabling an account needs a technician's review";
                return null;
            }

            Inspection inspect(List<String> a) {
                Employee e = db.require(Employee.class, arg(a, 0), "Employee");
                Instant since = Instant.now().minusSeconds(24 * 3600);
                long failures = db.count("select count(l) from SignInLog l where l.environmentId = :env and l.employeeId = :e and l.result <> 'Success' and l.timestamp >= :s", "e",
                        e.getId(), "s", since);
                return new Inspection("Checking the status of your account.",
                        "Account " + (e.isAdLockedOut() ? "locked" : "not locked") + "; " + e.getAdBadPasswordCount() + " recent incorrect password attempt(s); " + failures
                                + " failed sign-in(s) in the last 24 hours",
                        "adEnabled=" + e.isAdEnabled() + " adLockedOut=" + e.isAdLockedOut() + " badPwd=" + e.getAdBadPasswordCount() + " failedSignIns24h=" + failures,
                        "your account");
            }

            String issue(List<String> a) {
                return "Your account was locked after too many incorrect password attempts.";
            }

            String fixing(List<String> a) {
                return "Unlocking your account.";
            }

            String fix(List<String> a, SimActor actor) {
                Employee e = db.require(Employee.class, arg(a, 0), "Employee");
                if (!e.isAdLockedOut()) throw new NothingToChange("The account isn't locked; the cause is elsewhere.");
                employees.unlock(arg(a, 0), actor);
                return "Unlocked your account. Your password was not changed.";
            }

            String verify() {
                return "Confirming you can sign in";
            }
        });

        playbooks.put("entra_synced", new Playbook() {
            String topic(List<String> a) {
                return "account";
            }

            Inspection inspect(List<String> a) {
                return new Inspection("Checking that your account is in sync with Microsoft 365.", null, "Entra sync state", "your account");
            }

            String issue(List<String> a) {
                return "Your account's latest changes hadn't reached Microsoft 365 yet.";
            }

            String fixing(List<String> a) {
                return "Syncing your account to Microsoft Entra ID.";
            }

            String fix(List<String> a, SimActor actor) {
                employees.manualEntraSync(arg(a, 0), actor);
                return "Synced your account to Microsoft Entra ID.";
            }

            String verify() {
                return "Confirming the sync completed";
            }
        });

        playbooks.put("device_compliant", new OnDevice() {
            String topic(List<String> a) {
                return "device management";
            }

            Inspection inspect(List<String> a) {
                String d = arg(a, 0);
                Device x = deviceRow(d);
                var svcs = db.list("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName in ('WinDefend', 'MpsSvc') order by s.id",
                        io.mrta.simulator.domain.model.DeviceService.class, "d", d);
                return new Inspection("Checking " + yourPc(d) + "'s security and compliance status in Intune.",
                        "Compliance: " + lower(x.getComplianceStatus()).replaceFirst("_", " ") + "; drive encryption: " + (x.isEncryptionEnabled() ? "on" : "off") + "; "
                                + svcs.stream().map(s -> friendly(s.getServiceName(), s.getDisplayName()) + ": " + lower(s.getStatus())).collect(Collectors.joining("; ")),
                        "compliance=" + x.getComplianceStatus() + " encryption=" + x.isEncryptionEnabled() + " "
                                + svcs.stream().map(s -> s.getServiceName() + "=" + s.getStatus()).collect(Collectors.joining(" ")),
                        x.getHostname());
            }

            String issue(List<String> a) {
                return "Your computer didn't meet the company's security requirements, so it was marked non-compliant.";
            }

            String fixing(List<String> a) {
                return "Turning the required security protections back on.";
            }

            String fix(List<String> a, SimActor actor) {
                String d = arg(a, 0);
                Device x = deviceRow(d);
                List<String> done = new ArrayList<>();
                if (!x.isEncryptionEnabled()) {
                    devices.enableBitlocker(d, actor);
                    done.add("turned on drive encryption");
                }
                for (String name : List.of("WinDefend", "MpsSvc")) {
                    var s = service(d, name);
                    if (s != null && !"Running".equals(s.getStatus()) && !"Disabled".equals(s.getStartType())) {
                        String display = s.getDisplayName();
                        devices.setServiceStatus(d, name, "Running", actor);
                        done.add("started the " + friendly(name, display));
                    }
                }
                devices.syncDevice(d, actor);
                done.add("re-checked compliance with Intune");
                return capitalize(String.join(", ", done)) + ".";
            }

            String verify() {
                return "Confirming the computer is compliant";
            }
        });

        playbooks.put("checked_in_since", new OnDevice() {
            String topic(List<String> a) {
                return "device management";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                String last = jsIso(x.getLastCheckIn());
                return new Inspection("Checking when " + yourPc(arg(a, 0)) + " last checked in with Intune.",
                        "Last check-in: " + (last == null ? "never" : last.replace("T", " ").substring(0, 16)) + " UTC", "lastCheckIn=" + undef(last), x.getHostname());
            }

            String issue(List<String> a) {
                return "Your computer hadn't checked in with device management recently.";
            }

            String fixing(List<String> a) {
                return "Syncing your computer with Intune.";
            }

            String fix(List<String> a, SimActor actor) {
                devices.syncDevice(arg(a, 0), actor);
                return "Synced your computer with Intune.";
            }

            String verify() {
                return "Confirming the check-in";
            }
        });

        playbooks.put("updates_not_paused", new OnDevice() {
            String topic(List<String> a) {
                return "Windows Update";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                String until = jsIso(x.getUpdatesPausedUntil());
                return new Inspection("Checking Windows Update settings on " + yourPc(arg(a, 0)) + ".", until != null ? "Updates paused until " + until.substring(0, 10) : "Updates not paused",
                        "updatesPausedUntil=" + undef(until), x.getHostname());
            }

            String issue(List<String> a) {
                return "Windows Update was paused on your computer.";
            }

            String fixing(List<String> a) {
                return "Resuming Windows Update.";
            }

            String fix(List<String> a, SimActor actor) {
                updates.setUpdatesPaused(arg(a, 0), null, actor);
                return "Resumed Windows Update on your computer.";
            }

            String verify() {
                return "Confirming updates are no longer paused";
            }
        });

        playbooks.put("updates_installed", new OnDevice() {
            String topic(List<String> a) {
                return "Windows Update";
            }

            Inspection inspect(List<String> a) {
                String d = arg(a, 0);
                long pending = db.count("select count(u) from DeviceUpdate u where u.environmentId = :env and u.deviceId = :d and u.status <> 'Installed'", "d", d);
                var wu = service(d, "wuauserv");
                return new Inspection("Checking Windows Update on " + yourPc(d) + ".",
                        "Windows Update service: " + (wu == null ? "unknown" : lower(wu.getStatus())) + "; " + pending + " update(s) not installed",
                        "wuauserv=" + undef(wu == null ? null : wu.getStatus()) + "/" + undef(wu == null ? null : wu.getStartType()) + " pending=" + pending, host(d));
            }

            String issue(List<String> a) {
                return "Your computer was missing required Windows updates.";
            }

            String fixing(List<String> a) {
                return "Installing the missing Windows updates (your computer will restart).";
            }

            String fix(List<String> a, SimActor actor) {
                String d = arg(a, 0);
                var wu = service(d, "wuauserv");
                if (wu != null && !"Running".equals(wu.getStatus())) devices.setServiceStatus(d, "wuauserv", "Running", actor);
                updates.checkForUpdates(d, actor);
                updates.installUpdates(d, null, actor);
                devices.restartDevice(d, actor);
                return "Installed the missing Windows updates and restarted your computer to finish.";
            }

            String verify() {
                return "Confirming the updates are installed";
            }
        });

        playbooks.put("driver_ok", new Playbook() {
            String topic(List<String> a) {
                return "device driver";
            }

            String device(List<String> a) {
                DeviceDriver x = db.find(DeviceDriver.class, arg(a, 0));
                return x == null ? null : x.getDeviceId();
            }

            Inspection inspect(List<String> a) {
                DeviceDriver x = db.require(DeviceDriver.class, arg(a, 0), "DeviceDriver");
                return new Inspection("Checking the " + x.getFriendlyName() + " in Device Manager on your computer (" + deviceRow(x.getDeviceId()).getHostname() + ").",
                        "Driver " + (x.isEnabled() ? "enabled" : "disabled") + "; version " + x.getVersion()
                                + (x.getProblemCode() != 0 ? "; problem code " + x.getProblemCode() : ""),
                        "enabled=" + x.isEnabled() + " version=" + x.getVersion() + " previous=" + x.getPreviousVersion() + " problemCode=" + x.getProblemCode() + " hardwareFailed="
                                + x.isHardwareFailed(),
                        x.getFriendlyName());
            }

            String authorize(List<String> a) {
                DeviceDriver x = db.find(DeviceDriver.class, arg(a, 0));
                return x != null && x.isHardwareFailed() ? "the hardware itself has failed — it needs a repair, not a driver change" : null;
            }

            String issue(List<String> a) {
                return "The " + db.require(DeviceDriver.class, arg(a, 0), "DeviceDriver").getFriendlyName() + " wasn't working because of a driver problem.";
            }

            String fixing(List<String> a) {
                return "Repairing the driver for the " + db.require(DeviceDriver.class, arg(a, 0), "DeviceDriver").getFriendlyName() + ".";
            }

            String fix(List<String> a, SimActor actor) {
                DeviceDriver x = db.require(DeviceDriver.class, arg(a, 0), "DeviceDriver");
                String dev = x.getDeviceId(), id = x.getId(), name = x.getFriendlyName();
                if (!x.isEnabled()) {
                    drivers.setDriverEnabled(dev, id, true, actor);
                    return "Re-enabled the " + name + ".";
                }
                if ("Not installed".equals(x.getVersion())) {
                    var pkg = drivers.listDriverPackages(dev, id).stream().filter(p -> p.compatible() && (p.known() == null || p.known().isEmpty())).findFirst().orElse(null);
                    if (pkg == null) throw new NothingToChange("No compatible driver package is available.");
                    drivers.installDriverPackage(dev, id, pkg.id(), actor);
                    return "Installed the driver for the " + name + ".";
                }
                if (x.getPreviousVersion() != null && !x.getPreviousVersion().isEmpty()) {
                    drivers.rollBackDriver(dev, id, actor);
                    return "Rolled back the " + name + " driver to the previous version.";
                }
                JsonNode v = DriverCatalog.version(ops.cat(), x.getInstanceId(), x.getVersion());
                if (v != null && v.path("problemCode").asInt(0) != 0) {
                    drivers.updateDriver(dev, id, actor);
                    devices.restartDevice(dev, actor);
                    return "Updated the " + name + " driver and restarted your computer.";
                }
                drivers.uninstallDevice(dev, id, false, actor);
                drivers.scanForHardwareChanges(dev, actor);
                return "Reinstalled the " + name + ".";
            }

            String verify() {
                return "Confirming the device works in Device Manager";
            }
        });

        playbooks.put("issue_cleared", new OnDevice() {
            String topic(List<String> a) {
                return "application";
            }

            Inspection inspect(List<String> a) {
                JsonNode k = issueKind(arg(a, 1));
                return new Inspection("Reviewing the application error logs on " + yourPc(arg(a, 0)) + ".", k != null ? "Found: " + k.path("symptom").asString() : null,
                        k != null ? k.path("source").asString() + " " + k.path("eventId").asInt() + ": " + k.path("event").asString() : arg(a, 1),
                        k != null ? k.path("source").asString() : null);
            }

            String issue(List<String> a) {
                JsonNode k = issueKind(arg(a, 1));
                return (k != null ? k.path("symptom").asString() : "An application problem") + " on your computer.";
            }

            String fixing(List<String> a) {
                JsonNode k = issueKind(arg(a, 1));
                String op = opLabel(k != null ? k.path("op").asString() : "");
                return "Running the repair: " + (op != null ? op : "application repair") + ".";
            }

            String fix(List<String> a, SimActor actor) {
                JsonNode k = issueKind(arg(a, 1));
                String op = k == null ? null : k.path("op").asString(null);
                if (op == null || op.isEmpty()) throw new NothingToChange("Unknown issue kind " + arg(a, 1));
                tools.runMaintenance(arg(a, 0), op, actor);
                String label = opLabel(op);
                return "Ran the repair: " + (label != null ? label : op) + ".";
            }

            String verify() {
                return "Checking the application works again";
            }
        });

        playbooks.put("mailbox_has_space", new Playbook() {
            String topic(List<String> a) {
                return "Outlook";
            }

            Inspection inspect(List<String> a) {
                return new Inspection("Checking your mailbox storage.", null, "mailbox quota", "your mailbox");
            }

            String issue(List<String> a) {
                return "Your mailbox was full, so new email couldn't arrive.";
            }

            String fixing(List<String> a) {
                return "Turning on the online archive for your mailbox.";
            }

            String fix(List<String> a, SimActor actor) {
                mailboxes.enableArchive(arg(a, 0), actor);
                return "Turned on the online archive so older mail moves out of your inbox.";
            }

            String verify() {
                return "Confirming the mailbox has space";
            }
        });

        playbooks.put("display_resolution", new OnDevice() {
            String topic(List<String> a) {
                return "display";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                return new Inspection("Checking the display settings on " + yourPc(arg(a, 0)) + ".", "Resolution: " + x.getDisplayResolution(),
                        "displayResolution=" + x.getDisplayResolution(), x.getHostname());
            }

            String issue(List<String> a) {
                return "Your screen resolution wasn't the recommended setting for your display.";
            }

            String fixing(List<String> a) {
                return "Setting the screen resolution to " + arg(a, 1).replace("_", " ") + ".";
            }

            String fix(List<String> a, SimActor actor) {
                String r = arg(a, 1).replace("_", " ");
                settings.applyDeviceSetting(arg(a, 0), Map.of("action", "display", "resolution", r), actor);
                return "Set the screen resolution to " + r + ".";
            }

            String verify() {
                return "Confirming the display setting";
            }
        });

        playbooks.put("night_light_off", new OnDevice() {
            String topic(List<String> a) {
                return "display";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                return new Inspection("Checking the display colour settings on " + yourPc(arg(a, 0)) + ".", "Night light: " + (x.isNightLightEnabled() ? "on" : "off"),
                        "nightLight=" + x.isNightLightEnabled(), x.getHostname());
            }

            String issue(List<String> a) {
                return "Night light was turned on, which makes the screen look yellow.";
            }

            String fixing(List<String> a) {
                return "Turning off night light.";
            }

            String fix(List<String> a, SimActor actor) {
                settings.applyDeviceSetting(arg(a, 0), Map.of("action", "display", "nightLight", false), actor);
                return "Turned off night light.";
            }

            String verify() {
                return "Confirming the display setting";
            }
        });

        playbooks.put("bluetooth_on", new OnDevice() {
            String topic(List<String> a) {
                return "Bluetooth";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                return new Inspection("Checking Bluetooth on " + yourPc(arg(a, 0)) + ".", "Bluetooth: " + (x.isBluetoothEnabled() ? "on" : "off"), "bluetooth=" + x.isBluetoothEnabled(),
                        x.getHostname());
            }

            String issue(List<String> a) {
                return "Bluetooth was turned off, so your wireless devices couldn't connect.";
            }

            String fixing(List<String> a) {
                return "Turning Bluetooth back on.";
            }

            String fix(List<String> a, SimActor actor) {
                settings.applyDeviceSetting(arg(a, 0), Map.of("action", "bluetooth", "enabled", true), actor);
                return "Turned Bluetooth back on.";
            }

            String verify() {
                return "Confirming Bluetooth is on";
            }
        });

        playbooks.put("system_files_healthy", new OnDevice() {
            String topic(List<String> a) {
                return "Windows";
            }

            Inspection inspect(List<String> a) {
                Device x = deviceRow(arg(a, 0));
                return new Inspection("Checking Windows system files on " + yourPc(arg(a, 0)) + ".", null,
                        "systemFilesCorrupt=" + x.isSystemFilesCorrupt() + " componentStoreCorrupt=" + x.isComponentStoreCorrupt(), x.getHostname());
            }

            String issue(List<String> a) {
                return "Some Windows system files on your computer were damaged.";
            }

            String fixing(List<String> a) {
                return "Repairing Windows system files (DISM, then System File Checker).";
            }

            String fix(List<String> a, SimActor actor) {
                String h = host(arg(a, 0));
                commands.getObject().run("DISM /Online /Cleanup-Image /RestoreHealth", actor, h);
                commands.getObject().run("sfc /scannow", actor, h);
                return "Repaired the Windows system files.";
            }

            String verify() {
                return "Confirming system files are healthy";
            }
        });
    }

    private String proxyPath() {
        return ops.cat().path("deviceIssues").path("registryProxyPath").asString();
    }

    private JsonNode issueKind(String kind) {
        JsonNode k = kind == null ? null : ops.cat().path("deviceIssues").path("kinds").get(kind);
        return k == null || k.isNull() || k.isMissingNode() ? null : k;
    }

    private String opLabel(String opId) {
        for (JsonNode o : ops.cat().path("deviceIssues").path("maintenanceOps")) if (o.path("id").asString().equals(opId)) return o.path("label").asString();
        return null;
    }

    record DrivePlan(String kind, String reason) {
    }

    /**
     * How a drive letter would be repaired, decided read-only. A letter Group Policy is meant to provide is fixed by
     * refreshing policy, never by a hand mapping that would hide a broken policy; if policy itself is wrong, or the share
     * doesn't open for this user at all, it is a technician's job.
     */
    DrivePlan drivePlan(String e, String l, String shareId) {
        Device device = drives.primaryDeviceFor(e);
        String deviceId = device == null ? null : device.getId();
        FileShare s = share(shareId);
        String letter = l + ":";
        var reach = drives.probePath(s.getUncPath(), e, deviceId);
        if (!reach.ok()) return new DrivePlan("blocked", s.getUncPath() + " itself doesn't open for this user (" + reach.error() + "); remapping the drive won't help");
        DriveStatus drive = driveAt(e, deviceId, letter);
        if (drive != null && "DISCONNECTED".equals(drive.status()) && s.getId().equals(drive.shareId()) && (drive.credentialUser() == null || drive.credentialUser().isEmpty()))
            return new DrivePlan("reconnect", null);
        java.util.function.Predicate<String> samePath = p -> p != null && p.toLowerCase(Locale.ROOT).equals(s.getUncPath().toLowerCase(Locale.ROOT));
        var policy = drives.policyDriveMapsFor(e);
        List<String[]> items = new ArrayList<>();
        for (GroupPolicyObject g : db.list("from GroupPolicyObject g where g.environmentId = :env", GroupPolicyObject.class)) {
            try {
                String raw = g.getSettingsJson();
                JsonNode n = mapper.readTree(raw == null || raw.isEmpty() ? "{}" : raw);
                for (JsonNode d : n.path("drives")) items.add(new String[] {d.path("letter").asString(""), d.path("path").asString(null)});
            } catch (RuntimeException ex) {
                // unreadable settings: no drive items (legacy catch → [])
            }
        }
        boolean policyJob = (drive != null && "GPO".equals(drive.source()))
                || items.stream().anyMatch(i -> samePath.test(i[1]) && i[0].replaceAll(":?$", ":").toUpperCase(Locale.ROOT).equals(letter))
                || policy.stream().anyMatch(p -> letter.equals(p.letter()) || (drive == null && samePath.test(p.path())));
        if (!policyJob) return new DrivePlan("map", null);
        var fromPolicy = policy.stream().filter(p -> letter.equals(p.letter())).findFirst().orElse(null);
        if (fromPolicy != null && samePath.test(fromPolicy.path()) && !(drive != null && "USER".equals(drive.source()))) return new DrivePlan("gpupdate", null);
        return new DrivePlan("blocked", "Group Policy is meant to provide " + letter + " for " + s.getUncPath() + " but doesn't give this user a working one"
                + (fromPolicy != null ? " (it maps " + fromPolicy.path() + ")" : "") + "; the policy needs a technician");
    }

    static boolean equalsAny(String v, String... options) {
        for (String o : options) if (Objects.equals(v, o)) return true;
        return false;
    }
}
