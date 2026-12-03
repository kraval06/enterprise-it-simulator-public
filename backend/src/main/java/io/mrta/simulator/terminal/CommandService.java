package io.mrta.simulator.terminal;

import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.devices.DeviceToolsService;
import io.mrta.simulator.devices.DriverService;
import io.mrta.simulator.devices.RegistryService;
import io.mrta.simulator.devices.WindowsUpdateService;
import io.mrta.simulator.devices.WorkstationService;
import io.mrta.simulator.directory.GroupService;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.domain.model.FirewallRule;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.InfraCertificate;
import io.mrta.simulator.domain.model.InfraEvent;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.LocalUser;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.identity.AccountPolicyService;
import io.mrta.simulator.identity.EmployeeService;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.organization.OrganizationService.OrgIdentity;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import io.mrta.simulator.common.tenancy.ServiceCall;
import tools.jackson.databind.JsonNode;

/**
 * Port of commandService.ts (runCommand): the terminal's PowerShell/CMD parser. Not transactional itself: each read and
 * each service call runs in its own transaction, so a failure the legacy code catches and prints never rolls back an
 * earlier step, and one it doesn't catch becomes the route's 400 { error }.
 */
@Service
public class CommandService {

    /** { output } or { output, currentHostname } when Connect-/Disconnect-Computer changes the target. */
    public record Outcome(String output, boolean targetChanged, String currentHostname) {
        static Outcome of(String output) {
            return new Outcome(output, false, null);
        }

        public Map<String, Object> body() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("output", output);
            if (targetChanged) m.put("currentHostname", currentHostname);
            return m;
        }
    }

    private static final List<String> CORPORATE_DNS = List.of("10.10.1.10", "10.10.1.11");
    private static final Pattern SWITCH = Pattern.compile("^/[A-Za-z][A-Za-z-]*$");
    private static final Pattern IPV4 = Pattern.compile("^\\d+\\.\\d+\\.\\d+\\.\\d+$");
    private static final Pattern DIGITS = Pattern.compile("^\\d+$");

    private final Db db;
    private final ServiceCall tx;
    private final DeviceOps ops;
    private final DeviceService devices;
    private final DeviceToolsService tools;
    private final DriverService drivers;
    private final RegistryService registry;
    private final WorkstationService workstation;
    private final WindowsUpdateService updates;
    private final InfrastructureService infra;
    private final AccountPolicyService accountPolicy;
    private final EmployeeService employees;
    private final GroupService groups;
    private final ShareCommands shares;

    CommandService(Db db, PlatformTransactionManager txm, DeviceOps ops, DeviceService devices, DeviceToolsService tools, DriverService drivers, RegistryService registry,
            WorkstationService workstation, WindowsUpdateService updates, InfrastructureService infra, AccountPolicyService accountPolicy, EmployeeService employees,
            GroupService groups, ShareCommands shares) {
        this.db = db;
        this.tx = new ServiceCall(txm);
        this.ops = ops;
        this.devices = devices;
        this.tools = tools;
        this.drivers = drivers;
        this.registry = registry;
        this.workstation = workstation;
        this.updates = updates;
        this.infra = infra;
        this.accountPolicy = accountPolicy;
        this.employees = employees;
        this.groups = groups;
        this.shares = shares;
    }

    private <T> T inTx(Supplier<T> work) {
        return tx.call(work);
    }

    private void inTx(Runnable work) {
        tx.run(work);
    }

    private Org org() {
        return inTx(ops::org);
    }

    private String cmdHostname() {
        return org().srv(io.mrta.simulator.common.org.Org.ADMIN_WORKSTATION_ROLE);
    }

    private boolean isOrgDomainName(String target) {
        var o = org().o();
        List<String> domains = new ArrayList<>(List.of(o.adDomain(), o.emailDomain()));
        for (OrgIdentity f : o.former()) {
            domains.add(f.adDomain());
            domains.add(f.emailDomain());
        }
        String t = Js.lower(target);
        return domains.stream().map(Js::lower).anyMatch(d -> t.equals(d) || t.endsWith("." + d));
    }

    /** PowerShell-style `-FlagName value` pairs and bare `/switches`. */
    static Map<String, String> parseFlags(List<String> tokens) {
        Map<String, String> flags = new LinkedHashMap<>();
        for (int i = 0; i < tokens.size(); i++) {
            String t = tokens.get(i);
            if (t.startsWith("-") || SWITCH.matcher(t).matches()) {
                String name = Js.lower(t.substring(1));
                String next = i + 1 < tokens.size() ? tokens.get(i + 1) : null;
                if (next != null && !next.isEmpty() && !next.startsWith("-") && !SWITCH.matcher(next).matches()) {
                    flags.put(name, next);
                    i++;
                } else {
                    flags.put(name, "true");
                }
            }
        }
        return flags;
    }

    private static String nz(String a, String b) {
        return a != null ? a : b;
    }

    private static boolean truthy(String s) {
        return s != null && !s.isEmpty();
    }

    private static String msg(RuntimeException e) {
        return e.getMessage();
    }

    private Employee resolveEmployee(String identity) {
        if (!truthy(identity)) return null;
        String u = identity.replaceFirst("^.*\\\\", "");
        return inTx(() -> db.first("from Employee e where e.environmentId = :env and e.username = :u order by e.id", Employee.class, "u", u).orElse(null));
    }

    private Device deviceByHostname(String hostname) {
        if (!truthy(hostname)) return null;
        return inTx(() -> db.first("from Device d where d.environmentId = :env and d.hostname = :h", Device.class, "h", hostname).orElse(null));
    }

    /** prisma findFirst({ where: { name } }): an undefined name doesn't filter, so the first group comes back. */
    private SecurityGroup groupNamed(String name) {
        return inTx(() -> name == null
                ? db.first("from SecurityGroup g where g.environmentId = :env order by g.id", SecurityGroup.class).orElse(null)
                : db.first("from SecurityGroup g where g.environmentId = :env and g.name = :n order by g.id", SecurityGroup.class, "n", name).orElse(null));
    }

    private String maintenanceForCommand(String line) {
        String trimmed = line.strip();
        return inTx(() -> {
            for (JsonNode o : ops.cat().path("deviceIssues").path("maintenanceOps")) {
                JsonNode c = o.path("command");
                if (!c.has("$regex")) continue;
                int flags = c.path("flags").asString("").contains("i") ? Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE : 0;
                if (Pattern.compile(c.path("$regex").asString(), flags).matcher(trimmed).find()) return o.path("id").asString();
            }
            return null;
        });
    }

    private record Target(Device device, String error) {
    }

    public Outcome run(String input, SimActor actor, String currentHostname) {
        String trimmed = input.strip();
        if (trimmed.isEmpty()) return Outcome.of("");
        List<String> tokens = Js.tokenize(trimmed);
        String first = tokens.get(0);
        String firstLower = Js.lower(first);
        String tok1 = tokens.size() > 1 ? tokens.get(1) : null;

        if (firstLower.equals("connect-computer")) {
            if (!truthy(tok1)) return Outcome.of("Usage: Connect-Computer <hostname>");
            Device d = deviceByHostname(tok1);
            if (d == null) return Outcome.of("Connect-Computer : Cannot find a managed computer named '" + tok1 + "'.");
            return new Outcome("Connected to " + d.getHostname() + ".", true, d.getHostname());
        }
        if (firstLower.equals("disconnect-computer")) {
            return new Outcome("Disconnected. Session is now local to " + cmdHostname() + ".", true, null);
        }

        String maintenance = maintenanceForCommand(trimmed);
        if (maintenance != null) {
            if (!truthy(currentHostname)) return Outcome.of(first + " : Connect to a computer first: Connect-Computer <hostname>");
            Device target = deviceByHostname(currentHostname);
            if (target == null) return Outcome.of(first + " : Cannot find " + currentHostname + ".");
            try {
                return Outcome.of(inTx(() -> tools.runMaintenance(target.getId(), maintenance, actor)).message());
            } catch (RuntimeException e) {
                return Outcome.of(msg(e));
            }
        }
        if (firstLower.equals("get-infraservice") || firstLower.equals("get-infraevent") || firstLower.equals("get-infracertificate")) {
            if (!truthy(tok1)) return Outcome.of("Usage: " + first + " <server>");
            return Outcome.of(inTx(() -> infraReport(first, firstLower, tok1)));
        }
        if (firstLower.equals("devmgmt.msc")) {
            return Outcome.of("Device Manager is a graphical tool. In a Remote Desktop session it's on the Start menu, or use Get-PnpDevice here.");
        }

        Map<String, String> flags = parseFlags(tokens.subList(1, tokens.size()));
        String computerName = flags.containsKey("computername") ? flags.get("computername") : currentHostname;

        {
            Device target = truthy(computerName) ? deviceByHostname(computerName) : null;
            String deviceError = truthy(computerName) && target == null ? "Cannot find a managed computer named '" + computerName + "'." : null;
            String shared = shares.run(firstLower, tokens, flags, new ShareCommands.Context(actor, target, deviceError));
            if (shared != null) return Outcome.of(shared);
        }

        return Outcome.of(dispatch(first, firstLower, tokens, flags, computerName, actor));
    }

    private Target requireDevice(String computerName) {
        if (!truthy(computerName)) {
            return new Target(null, "This command requires a target computer. Use: Connect-Computer <hostname>  (or pass -ComputerName <hostname>)");
        }
        Device d = deviceByHostname(computerName);
        if (d == null) return new Target(null, "Cannot find a managed computer named '" + computerName + "'.");
        return new Target(d, null);
    }

    private String infraReport(String first, String firstLower, String name) {
        NetworkResource r = db.first("from NetworkResource r where r.environmentId = :env and r.name = :n", NetworkResource.class, "n", name).orElse(null);
        if (r == null) return first + " : Cannot find a server named '" + name + "'.";
        if (firstLower.equals("get-infraservice")) {
            List<InfraService> services = db.list("from InfraService s where s.environmentId = :env and s.resourceId = :r order by s.name, s.id", InfraService.class, "r", r.getId());
            String body = services.stream().map(s -> Js.padEnd(s.getStatus(), 9) + Js.padEnd(s.getName(), 22) + s.getDisplayName()).collect(Collectors.joining("\n"));
            return r.getName() + " (" + r.getStatus() + ")\n" + (body.isEmpty() ? "No monitored services." : body);
        }
        if (firstLower.equals("get-infracertificate")) {
            Instant now = Instant.now();
            List<InfraCertificate> certs = db.list("from InfraCertificate c where c.environmentId = :env and c.resourceId = :r order by c.name, c.id", InfraCertificate.class,
                    "r", r.getId());
            String body = certs.stream().map(c -> c.getSubject() + "  NotAfter: " + JsonConfig.JS_ISO.format(c.getExpiresAt()) + (c.getExpiresAt().isBefore(now) ? "  (EXPIRED)" : ""))
                    .collect(Collectors.joining("\n"));
            return r.getName() + "\n" + (body.isEmpty() ? "No certificates tracked." : body);
        }
        List<InfraEvent> events = db.top(15, "from InfraEvent e where e.environmentId = :env and e.resourceId = :r order by e.timestamp desc, e.id", InfraEvent.class, "r", r.getId());
        String body = events.stream().map(e -> JsonConfig.JS_ISO.format(e.getTimestamp()) + "  " + Js.padEnd(e.getLevel(), 12) + e.getSource() + "  " + e.getEventId() + "  "
                + e.getMessage()).collect(Collectors.joining("\n"));
        return r.getName() + " event log\n" + (body.isEmpty() ? "No events." : body);
    }

    private static String yes(boolean b) {
        return b ? "Yes" : "No";
    }

    @SuppressWarnings("checkstyle:MethodLength")
    private String dispatch(String first, String fl, List<String> tokens, Map<String, String> flags, String computerName, SimActor actor) {
        String tok1 = tokens.size() > 1 ? tokens.get(1) : null;
        String tok2 = tokens.size() > 2 ? tokens.get(2) : null;
        switch (fl) {
            case "whoami":
                return "corp\\" + actor.username();
            case "hostname":
                return computerName != null ? computerName : cmdHostname();
            case "net":
                return net(tokens, computerName, actor);
            case "ipconfig": {
                String flag = Js.lower(tok1 != null ? tok1 : "/all");
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                if (flag.equals("/flushdns")) return "Successfully flushed the DNS Resolver Cache.";
                if (flag.equals("/release")) return "Ethernet adapter: IPv4 address released. " + d.getHostname() + " no longer has an IP configuration.";
                String ip = d.getIpAddress() != null ? d.getIpAddress() : "10.20.1.50";
                if (flag.equals("/renew")) {
                    inTx(() -> {
                        db.find(Device.class, d.getId()).setIpAddress(ip).setUpdatedAt(Instant.now());
                        db.flush();
                    });
                    return "Ethernet adapter: IPv4 address renewed — " + ip;
                }
                return String.join("\n", "Windows IP Configuration", "", "Ethernet adapter Ethernet:",
                        "   Connection-specific DNS Suffix  . : " + org().o().adDomain(),
                        "   DHCP Enabled. . . . . . . . . . . : " + (d.isStaticIp() ? "No" : "Yes"),
                        "   IPv4 Address. . . . . . . . . . . : " + nz(d.getIpAddress(), "(none)"),
                        "   Subnet Mask . . . . . . . . . . . : 255.255.255.0",
                        "   Default Gateway . . . . . . . . . : 10.10.0.1",
                        "   DNS Servers . . . . . . . . . . . : " + d.getDnsServers().replace(",", ", "),
                        "   Physical Address. . . . . . . . . : " + nz(d.getMacAddress(), "(unknown)"),
                        "   Media State . . . . . . . . . . . : " + (d.isEthernetEnabled() || d.isWifiEnabled() ? "Connected" : "Media disconnected"));
            }
            case "ping", "tracert", "test-netconnection", "test-connection":
                return reachability(first, fl, tok1, flags);
            case "nslookup":
                return nslookup(tok1, computerName);
            case "systeminfo", "get-computerinfo": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                return String.join("\n", "Host Name:                 " + d.getHostname(), "OS Name:                   " + d.getOperatingSystem(),
                        "OS Version:                " + d.getOsVersion(), "System Manufacturer:       (see Asset record)", "Processor(s):              " + d.getCpu(),
                        "Total Physical Memory:     " + d.getRamGB() + " GB", "Domain:                    " + (d.isDomainJoined() ? org().o().adDomain() : "WORKGROUP"));
            }
            case "netstat":
                return netstat(computerName);
            case "tasklist", "get-process":
                return processes(fl, tok1, flags, computerName);
            case "stop-process", "taskkill":
                return endProcess(fl, tok1, flags, computerName, actor);
            case "sfc": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                if (flags.containsKey("scannow")) return inTx(() -> tools.runSfc(t.device().getId(), "scannow", actor));
                if (flags.containsKey("verifyonly")) return inTx(() -> tools.runSfc(t.device().getId(), "verifyonly", actor));
                return "Usage: sfc /scannow   (scan and repair)   or   sfc /verifyonly   (scan only)";
            }
            case "dism": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String op = List.of("restorehealth", "scanhealth", "checkhealth").stream().filter(flags::containsKey).findFirst().orElse(null);
                if (!flags.containsKey("online") || !flags.containsKey("cleanup-image") || op == null) {
                    return "Usage: DISM /Online /Cleanup-Image /CheckHealth | /ScanHealth | /RestoreHealth";
                }
                return inTx(() -> tools.runDism(t.device().getId(), op, actor));
            }
            case "set-service": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String name = nz(flags.get("name"), tok1);
                String raw = Js.lower(nz(flags.get("startuptype"), ""));
                String startType = switch (raw) {
                    case "automatic" -> "Automatic";
                    case "manual" -> "Manual";
                    case "disabled" -> "Disabled";
                    default -> null;
                };
                if (!truthy(name) || startType == null) return "Usage: Set-Service -Name <serviceName> -StartupType Automatic|Manual|Disabled";
                try {
                    JsonNode svc = inTx(() -> devices.setServiceStartType(t.device().getId(), name, startType, actor));
                    return svc.path("displayName").asString() + " startup type set to " + svc.path("startType").asString() + ".";
                } catch (RuntimeException e) {
                    return "Set-Service : Service '" + name + "' was not found on computer '" + t.device().getHostname() + "'.";
                }
            }
            case "get-pnpdevice":
                return getPnpDevice(flags, computerName);
            case "enable-pnpdevice", "disable-pnpdevice": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String instanceId = flags.get("instanceid");
                if (!truthy(instanceId)) return "Usage: " + first + " -InstanceId \"<instance id from Get-PnpDevice>\" -Confirm:$false";
                try {
                    return inTx(() -> drivers.setDriverEnabled(t.device().getId(), instanceId, fl.equals("enable-pnpdevice"), actor));
                } catch (RuntimeException e) {
                    return first + " : " + msg(e);
                }
            }
            case "pnputil":
                return pnputil(flags, computerName, actor);
            case "reg":
                return reg(tokens, flags, computerName, actor);
            case "get-itemproperty", "set-itemproperty", "new-itemproperty", "remove-itemproperty":
                return itemProperty(first, fl, tok1, flags, computerName, actor);
            case "get-service", "start-service", "stop-service", "restart-service":
                return services(first, fl, tok1, flags, computerName, actor);
            case "get-netadapter": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                return String.join("\n", "Name                      Status       MacAddress", "----                      ------       ----------",
                        "Ethernet                  " + (d.isEthernetEnabled() ? "Up" : "Disabled") + "     " + nz(d.getMacAddress(), "—"),
                        "Wi-Fi                     " + (d.isWifiEnabled() ? "Up" : "Disabled") + "     —");
            }
            case "enable-netadapter", "disable-netadapter": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String name = Js.lower(nz(nz(flags.get("name"), tok1), ""));
                boolean enabled = fl.equals("enable-netadapter");
                if (name.contains("wi")) {
                    inTx(() -> devices.setNetworkAdapter(t.device().getId(), null, enabled, actor));
                    return "Wi-Fi adapter " + (enabled ? "enabled" : "disabled") + ".";
                }
                inTx(() -> devices.setNetworkAdapter(t.device().getId(), enabled, null, actor));
                return "Ethernet adapter " + (enabled ? "enabled" : "disabled") + ".";
            }
            case "get-netipconfiguration": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                return String.join("\n", "InterfaceAlias           : Ethernet", "IPv4Address              : " + nz(d.getIpAddress(), "(none)"),
                        "IPv4DefaultGateway       : 10.10.0.1", "DNSServer                : " + d.getDnsServers());
            }
            case "get-eventlog", "get-winevent": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                List<EventLogEntry> logs = inTx(() -> db.top(20, "from EventLogEntry l where l.environmentId = :env and l.deviceId = :d order by l.timestamp desc, l.id",
                        EventLogEntry.class, "d", t.device().getId()));
                if (logs.isEmpty()) return "No matching events found.";
                List<String> lines = new ArrayList<>(List.of("   Level   Date/Time              Source                  EventID  Message"));
                for (EventLogEntry l : logs) {
                    lines.add("   " + Js.padEnd(l.getLevel(), 8) + Js.padEnd(LegacyFormat.localeString(l.getTimestamp()), 23) + Js.padEnd(l.getSource(), 24)
                            + Js.padEnd(String.valueOf(l.getEventId()), 9) + l.getMessage());
                }
                return String.join("\n", lines);
            }
            case "get-aduser":
                return getAdUser(tok1, flags);
            case "set-aduser": {
                String identity = nz(flags.get("identity"), tok1);
                Employee e = resolveEmployee(identity);
                if (e == null) return "Set-ADUser : Cannot find an object with identity: '" + Js.str(identity) + "'.";
                if (flags.containsKey("enabled")) {
                    String v = flags.get("enabled");
                    boolean enable = !Js.lower(v).equals("$false") && !v.equals("false");
                    inTx(() -> employees.setAdEnabled(e.getId(), enable, actor));
                    return e.getUsername() + " account " + (enable ? "enabled" : "disabled") + ".";
                }
                if (flags.containsKey("reset")) {
                    inTx(() -> employees.resetPassword(e.getId(), actor, null));
                    return e.getUsername() + " password reset.";
                }
                return "Set-ADUser : No recognized parameter supplied (supported: -Enabled $true/$false, -Reset).";
            }
            case "set-adaccountexpiration", "clear-adaccountexpiration": {
                String identity = nz(flags.get("identity"), tok1);
                Employee e = resolveEmployee(identity);
                if (e == null) return first + " : Cannot find an object with identity: '" + Js.str(identity) + "'.";
                if (fl.equals("clear-adaccountexpiration")) {
                    inTx(() -> accountPolicy.setAccountExpiration(e.getId(), null, actor));
                    return e.getUsername() + ": account set to never expire.";
                }
                String raw = nz(flags.get("datetime"), flags.get("date"));
                Instant when = truthy(raw) ? Js.parseDate(raw.replaceAll("^[\"']|[\"']$", "")) : null;
                if (when == null) {
                    return "Set-ADAccountExpiration : supply -DateTime <date>, e.g. -DateTime 2027-06-30 (or use Clear-ADAccountExpiration).";
                }
                inTx(() -> accountPolicy.setAccountExpiration(e.getId(), when, actor));
                return e.getUsername() + ": account expires " + LegacyFormat.localeString(when) + ".";
            }
            case "unlock-adaccount": {
                String identity = nz(flags.get("identity"), tok1);
                Employee e = resolveEmployee(identity);
                if (e == null) return "Unlock-ADAccount : Cannot find an object with identity: '" + Js.str(identity) + "'.";
                inTx(() -> employees.unlock(e.getId(), actor));
                return e.getUsername() + " account unlocked.";
            }
            case "disable-adaccount", "enable-adaccount": {
                String identity = nz(flags.get("identity"), tok1);
                Employee e = resolveEmployee(identity);
                if (e == null) return first + " : Cannot find an object with identity: '" + Js.str(identity) + "'.";
                boolean enable = fl.equals("enable-adaccount");
                inTx(() -> employees.setAdEnabled(e.getId(), enable, actor));
                return e.getUsername() + " account " + (enable ? "enabled" : "disabled") + ".";
            }
            case "get-adgroup": {
                String identity = nz(flags.get("identity"), tok1);
                SecurityGroup g = groupNamed(identity);
                if (g == null) return "Get-ADGroup : Cannot find an object with identity: '" + Js.str(identity) + "'.";
                long count = inTx(() -> db.count("select count(m) from GroupMembership m where m.environmentId = :env and m.groupId = :g", "g", g.getId()));
                return "Name          : " + g.getName() + "\nGroupCategory : " + g.getType() + "\nMembers       : " + count;
            }
            case "get-adgroupmember": {
                String identity = nz(flags.get("identity"), tok1);
                SecurityGroup g = groupNamed(identity);
                if (g == null) return "Get-ADGroupMember : Cannot find an object with identity: '" + Js.str(identity) + "'.";
                List<String> rows = inTx(() -> db.list("from GroupMembership m where m.environmentId = :env and m.groupId = :g order by m.id", GroupMembership.class, "g", g.getId())
                        .stream().map(m -> {
                            Employee e = db.find(Employee.class, m.getEmployeeId());
                            return Js.padEnd(e.getUsername(), 16) + " " + e.getDisplayName();
                        }).toList());
                return rows.isEmpty() ? "(no members)" : String.join("\n", rows);
            }
            case "add-adgroupmember", "remove-adgroupmember":
                return groupMember(first, fl, tok1, flags, actor);
            case "get-mguser": {
                String identity = nz(flags.get("userid"), tok1);
                Employee e = resolveEmployee(identity);
                if (e == null) return "Get-MgUser : Cannot find a user with identity '" + Js.str(identity) + "'.";
                return "DisplayName       : " + e.getDisplayName() + "\nUserPrincipalName : " + e.getEmail() + "\nAccountEnabled    : " + e.isEntraEnabled()
                        + "\nId                : " + nz(e.getEntraObjectId(), "(not synced)");
            }
            case "get-mgdevice": {
                Device d = deviceByHostname(nz(tok1, computerName));
                if (d == null) return "Get-MgDevice : Cannot find a device with identity '" + Js.str(tok1) + "'.";
                return "DisplayName     : " + d.getHostname() + "\nOperatingSystem : " + d.getOperatingSystem() + "\nIsCompliant     : " + "COMPLIANT".equals(d.getComplianceStatus());
            }
            case "get-localuser": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String name = nz(flags.get("name"), tok1);
                if (truthy(name)) {
                    LocalUser u = inTx(() -> db.first("from LocalUser u where u.environmentId = :env and u.deviceId = :d and u.username = :n", LocalUser.class, "d",
                            t.device().getId(), "n", name).orElse(null));
                    if (u == null) return "Get-LocalUser : Cannot find a local user account with name '" + name + "'.";
                    return "Name    : " + u.getUsername() + "\nEnabled : " + u.isEnabled() + "\nFullName: " + u.getFullName();
                }
                List<LocalUser> users = localUsers(t.device().getId());
                List<String> lines = new ArrayList<>(List.of("Name                 Enabled", "----                 -------"));
                for (LocalUser u : users) lines.add(Js.padEnd(u.getUsername(), 21) + u.isEnabled());
                return String.join("\n", lines);
            }
            case "enable-localuser", "disable-localuser": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String name = nz(flags.get("name"), tok1);
                if (!truthy(name)) return first + " : Usage: " + first + " -Name <username>";
                boolean enable = fl.equals("enable-localuser");
                try {
                    inTx(() -> tools.setLocalUserEnabled(t.device().getId(), name, enable, actor));
                    return name + " " + (enable ? "enabled" : "disabled") + ".";
                } catch (RuntimeException e) {
                    return msg(e);
                }
            }
            case "get-netfirewallrule":
                return getFirewallRule(tok1, flags, computerName);
            case "enable-netfirewallrule", "disable-netfirewallrule": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String name = nz(flags.get("displayname"), tok1);
                if (!truthy(name)) return first + " : Usage: " + first + " -DisplayName <name>";
                boolean enable = fl.equals("enable-netfirewallrule");
                try {
                    inTx(() -> tools.setFirewallRuleEnabled(t.device().getId(), name, enable, actor));
                    return name + " " + (enable ? "enabled" : "disabled") + ".";
                } catch (RuntimeException e) {
                    return msg(e);
                }
            }
            case "new-netfirewallrule": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                String name = flags.get("displayname");
                String direction = flags.get("direction");
                String action = flags.get("action");
                String protocol = nz(flags.get("protocol"), "Any");
                String localPort = flags.get("localport");
                if (!truthy(name) || !truthy(direction) || !truthy(action)) {
                    return "New-NetFirewallRule : Usage: New-NetFirewallRule -DisplayName <name> -Direction <Inbound|Outbound> -Action <Allow|Block> [-Protocol <TCP|UDP|Any>] [-LocalPort <port>]";
                }
                if (!direction.equals("Inbound") && !direction.equals("Outbound")) return "New-NetFirewallRule : -Direction must be Inbound or Outbound.";
                if (!action.equals("Allow") && !action.equals("Block")) return "New-NetFirewallRule : -Action must be Allow or Block.";
                if (!protocol.equals("TCP") && !protocol.equals("UDP") && !protocol.equals("Any")) return "New-NetFirewallRule : -Protocol must be TCP, UDP, or Any.";
                try {
                    inTx(() -> tools.createFirewallRule(t.device().getId(), name, direction, action, protocol, localPort, actor));
                    return name + " created.";
                } catch (RuntimeException e) {
                    return msg(e);
                }
            }
            case "get-printer": {
                List<Printer> printers = inTx(() -> db.list("from Printer p where p.environmentId = :env order by p.id", Printer.class));
                List<String> lines = new ArrayList<>(List.of("Name                        PrinterStatus", "----                        -------------"));
                for (Printer p : printers) lines.add(Js.padEnd(p.getName(), 28) + p.getStatus());
                return String.join("\n", lines);
            }
            case "get-printjob": {
                String name = nz(tok1, flags.get("printername"));
                Printer p = inTx(() -> name == null
                        ? db.first("from Printer p where p.environmentId = :env order by p.id", Printer.class).orElse(null)
                        : db.first("from Printer p where p.environmentId = :env and p.name = :n order by p.id", Printer.class, "n", name).orElse(null));
                if (p == null) return "Get-PrintJob : -PrinterName not found. Usage: Get-PrintJob -PrinterName <name>";
                return p.getQueuedJobs() > 0 ? p.getQueuedJobs() + " job(s) queued on " + p.getName() + " (spooler running: " + p.isSpoolerRunning() + ")."
                        : "No jobs queued on " + p.getName() + ".";
            }
            case "get-bitlockervolume", "enable-bitlocker": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                if (fl.equals("get-bitlockervolume")) {
                    return "MountPoint ProtectionStatus EncryptionPercentage\n---------- ---------------- --------------------\nC:         "
                            + (d.isEncryptionEnabled() ? "On " : "Off") + "              " + (d.isEncryptionEnabled() ? 100 : 0);
                }
                try {
                    inTx(() -> devices.enableBitlocker(d.getId(), actor));
                    return "BitLocker enabled on C: (" + d.getHostname() + "). Recovery password escrowed to Intune. Run an Intune Sync to re-evaluate compliance.";
                } catch (RuntimeException e) {
                    return msg(e);
                }
            }
            case "get-windowsupdate": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                try {
                    JsonNode state = inTx(() -> updates.checkForUpdates(d.getId(), actor));
                    if (state.path("available").isEmpty()) return d.getHostname() + ": no updates available. You're up to date.";
                    List<String> lines = new ArrayList<>(List.of("ComputerName  Status          KB                 Size     Title",
                            "------------  --------------  -----------------  -------  -----"));
                    for (JsonNode u : state.path("available")) {
                        lines.add(Js.padEnd(d.getHostname(), 12) + "  " + Js.padEnd(u.path("status").asString(), 14) + "  " + Js.padEnd(u.path("kb").asString(), 17) + "  "
                                + Js.padEnd(LegacyFormat.jsNumber(u.path("sizeMB").asDouble()) + "MB", 7) + "  " + u.path("title").asString()
                                + (u.path("optional").asBoolean(false) ? " (optional)" : ""));
                    }
                    return String.join("\n", lines);
                } catch (RuntimeException e) {
                    return "Get-WindowsUpdate : " + msg(e);
                }
            }
            case "install-windowsupdate": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                String kb = flags.get("kbarticleid");
                if (!truthy(kb) && tokens.stream().noneMatch(x -> Js.lower(x).equals("-acceptall"))) {
                    return "Install-WindowsUpdate : specify -AcceptAll to install every available update, or -KBArticleID <KB>.";
                }
                try {
                    List<String> kbs = truthy(kb) ? List.of(kb.toUpperCase(Locale.ROOT).startsWith("KB") || kb.startsWith("DRV-") ? kb : "KB" + kb) : null;
                    JsonNode state = inTx(() -> updates.installUpdates(d.getId(), kbs, actor));
                    return state.path("restartRequired").asBoolean(false) ? "Installed. " + d.getHostname() + " must restart to finish installing updates (Restart-Computer)."
                            : "Installed. " + d.getHostname() + " is up to date.";
                } catch (RuntimeException e) {
                    return "Install-WindowsUpdate : " + msg(e);
                }
            }
            case "get-hotfix": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                Device d = t.device();
                JsonNode state = inTx(() -> updates.getUpdateState(d.getId()));
                List<String> lines = new ArrayList<>(List.of("Source        HotFixID           InstalledOn", "------        --------           -----------"));
                for (JsonNode u : state.path("history")) {
                    String at = u.path("installedAt").asString(null);
                    lines.add(Js.padEnd(d.getHostname(), 12) + "  " + Js.padEnd(u.path("kb").asString(), 17) + "  " + (truthy(at) ? LegacyFormat.localeDate(Instant.parse(at)) : ""));
                }
                return String.join("\n", lines);
            }
            case "restart-computer": {
                Target t = requireDevice(computerName);
                if (t.error() != null) return t.error();
                inTx(() -> devices.restartDevice(t.device().getId(), actor));
                return "Restarting " + t.device().getHostname() + "...";
            }
            default:
                return "'" + first + "' is not recognized as a supported command in this simulator. See the Knowledge Base for the supported commands.";
        }
    }

    private List<LocalUser> localUsers(String deviceId) {
        return inTx(() -> db.list("from LocalUser u where u.environmentId = :env and u.deviceId = :d order by u.username, u.id", LocalUser.class, "d", deviceId));
    }

    private String net(List<String> tokens, String computerName, SimActor actor) {
        String sub = tokens.size() > 1 ? Js.lower(tokens.get(1)) : "";
        if (sub.equals("user")) {
            String username = tokens.size() > 2 ? tokens.get(2) : null;
            Employee e = resolveEmployee(username);
            if (e == null) return truthy(username) ? "The user name could not be found." : "Usage: net user <username>";
            var status = inTx(() -> accountPolicy.accountStatus(e));
            return String.join("\n", "User name                    " + e.getUsername(), "Full Name                    " + e.getDisplayName(),
                    "Account active                " + yes(e.isAdEnabled()), "Account locked                " + yes(e.isAdLockedOut()),
                    "Account expires               " + (e.getAdAccountExpires() != null
                            ? LegacyFormat.localeString(e.getAdAccountExpires()) + (status.accountExpired() ? " (expired)" : "") : "Never"),
                    "Password last set             " + LegacyFormat.localeString(e.getAdPasswordLastSet()),
                    "Password expires              " + (truthy(status.passwordExpires())
                            ? LegacyFormat.localeString(Instant.parse(status.passwordExpires())) + (status.passwordExpired() ? " (expired)" : "") : "Never"),
                    "Can sign in                   " + (status.canSignIn() ? "Yes" : "No — " + String.join("; ", status.reasons())));
        }
        if (sub.equals("localgroup")) {
            String groupName = Js.lower(tokens.size() > 2 ? tokens.get(2) : "");
            if (!groupName.equals("administrators")) {
                return "Local group management in this simulator only models the built-in Administrators group. Use Get-ADGroup / Get-ADGroupMember for AD security groups.";
            }
            Target t = requireDevice(computerName);
            if (t.error() != null) return t.error();
            String member = tokens.size() > 3 ? tokens.get(3) : null;
            String op = Js.lower(tokens.size() > 4 ? tokens.get(4) : "");
            if (!truthy(member)) {
                List<LocalUser> admins = localUsers(t.device().getId()).stream().filter(LocalUser::isIsLocalAdmin).toList();
                if (admins.isEmpty()) return "(no members)";
                List<String> lines = new ArrayList<>(List.of("Alias                Administrators", "Members", "-------------------------------------------"));
                admins.forEach(u -> lines.add(u.getUsername()));
                return String.join("\n", lines);
            }
            boolean exists = inTx(() -> db.first("from LocalUser u where u.environmentId = :env and u.deviceId = :d and u.username = :n", LocalUser.class, "d",
                    t.device().getId(), "n", member).isPresent());
            if (!exists) return "net localgroup : The user name could not be found: " + member;
            if (!op.equals("/add") && !op.equals("/delete")) return "Usage: net localgroup administrators [<username> /add | /delete]";
            try {
                inTx(() -> tools.setLocalAdmin(t.device().getId(), member, op.equals("/add"), actor));
                return "The command completed successfully.";
            } catch (RuntimeException e) {
                return msg(e);
            }
        }
        return "The syntax of this command is incorrect. Supported: net user <username>, net localgroup, net use";
    }

    private static String firstNonNull(String... values) {
        for (String v : values) if (v != null) return v;
        return null;
    }

    private String reachability(String first, String fl, String tok1, Map<String, String> flags) {
        String cn = flags.get("computername");
        String target = truthy(cn) && fl.startsWith("test") ? cn : nz(tok1, cn);
        if (!truthy(target)) return "Usage: " + first + " <hostname-or-ip>";
        NetworkResource resource = inTx(() -> db.first("from NetworkResource r where r.environmentId = :env and (r.name = :t or r.ipAddress = :t) order by r.id",
                NetworkResource.class, "t", target).orElse(null));
        Device targetDevice = deviceByHostname(target);
        String port = flags.get("port");
        if (resource == null && targetDevice == null && !IPV4.matcher(target).matches()) {
            return first + " : Ping request could not find host " + target + ". Please check the name and try again.";
        }
        boolean reachable = true;
        String reason = "";
        if (targetDevice != null) {
            reachable = "ONLINE".equals(targetDevice.getOnlineStatus());
            reason = reachable ? "" : targetDevice.getHostname() + " is offline (no network adapter enabled).";
        } else if (resource != null) {
            reachable = !"Offline".equals(resource.getStatus());
            reason = reachable ? "" : resource.getName() + " is reporting status: " + resource.getStatus() + ".";
            if (reachable && truthy(port)) {
                double n = Js.number(port);
                int p = n == Math.rint(n) && Math.abs(n) < Integer.MAX_VALUE ? (int) n : -1;
                Boolean listening = inTx(() -> infra.portListening(resource.getName(), p));
                if (Boolean.FALSE.equals(listening)) {
                    return "ComputerName     : " + target + "\nRemoteAddress    : " + Js.str(resource.getIpAddress()) + "\nRemotePort       : " + port
                            + "\nTcpTestSucceeded : False\nPingSucceeded    : True";
                }
            }
        }
        String resourceIp = resource != null ? resource.getIpAddress() : null;
        String deviceIp = targetDevice != null ? targetDevice.getIpAddress() : null;
        String address = firstNonNull(resourceIp, deviceIp, target);
        if (fl.equals("ping")) {
            if (!reachable) return "Pinging " + target + "...\nRequest timed out.\n" + reason;
            return "Pinging " + target + " [" + address + "] with 32 bytes of data:\nReply from " + address + ": bytes=32 time<1ms TTL=128\n\nPing statistics: Sent = 4, Received = 4, Lost = 0 (0% loss)";
        }
        if (fl.equals("tracert")) {
            if (!reachable) return "Tracing route to " + target + "...\n  1    *        *        *     Request timed out.\n" + reason;
            return "Tracing route to " + target + " over a maximum of 30 hops:\n\n  1     1 ms     1 ms     1 ms  HQ-EDGE-RTR01 [10.10.0.1]\n  2     2 ms     1 ms     2 ms  "
                    + (resource != null ? resource.getName() : target) + " [" + Js.str(firstNonNull(resourceIp, deviceIp)) + "]\n\nTrace complete.";
        }
        return reachable
                ? "ComputerName     : " + target + "\nRemoteAddress    : " + address + "\n" + (truthy(port) ? "RemotePort       : " + port + "\nTcpTestSucceeded : True" : "PingSucceeded    : True")
                : "ComputerName     : " + target + "\n" + (truthy(port) ? "TcpTestSucceeded : False" : "PingSucceeded    : False") + "\nReason           : " + reason;
    }

    private String nslookup(String target, String computerName) {
        if (!truthy(target)) return "Usage: nslookup <hostname>";
        Device device = requireDevice(computerName).device();
        NetworkResource resource = inTx(() -> db.first("from NetworkResource r where r.environmentId = :env and r.name = :n order by r.id", NetworkResource.class, "n", target)
                .orElse(null));
        Device targetDevice = deviceByHostname(target);
        boolean isInternal = resource != null || targetDevice != null || isOrgDomainName(target) || !target.contains(".");
        if (isInternal && device != null) {
            List<String> dns = java.util.Arrays.stream(device.getDnsServers().split(",", -1)).map(String::strip).toList();
            if (!dns.containsAll(CORPORATE_DNS)) {
                return "Server:  UnKnown\nAddress:  " + dns.get(0) + "\n\n*** UnKnown can't find " + target + ": Non-existent domain";
            }
        }
        if (isInternal && inTx(() -> infra.outageState()).dnsDown()) {
            return "DNS request timed out.\n    timeout was 2 seconds.\nServer:  UnKnown\nAddress:  10.10.1.10\n\n*** Request to UnKnown timed-out";
        }
        String ip = resource != null ? nz(resource.getDnsRecordIp(), resource.getIpAddress()) : targetDevice != null ? targetDevice.getIpAddress() : null;
        Org o = org();
        String server = o.fqdn(o.srv("DNS01"));
        if (!truthy(ip)) return "Server:  " + server + "\nAddress:  10.10.1.10\n\n*** " + server + " can't find " + target + ": Non-existent domain";
        return "Server:  " + server + "\nAddress:  10.10.1.10\n\nName:    " + target + "\nAddress:  " + ip;
    }

    private String netstat(String computerName) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        Device d = t.device();
        if (!"ONLINE".equals(d.getOnlineStatus())) return "Active Connections\n\n  (no network adapter is enabled)";
        String ip = nz(d.getIpAddress(), "0.0.0.0");
        var procs = inTx(() -> workstation.listProcesses(d.getId()));
        java.util.function.Function<String, Integer> pidOf = service -> procs.stream().filter(p -> service.equals(p.service())).findFirst().map(WorkstationService.ProcessRow::pid)
                .orElse(4);
        List<FirewallRule> rules = inTx(() -> db.list("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.enabled = true and r.direction = 'Inbound'"
                + " and r.action = 'Allow' order by r.name, r.id", FirewallRule.class, "d", d.getId()));
        LinkedHashSet<String> listening = new LinkedHashSet<>(List.of("135", "445"));
        for (FirewallRule r : rules) if (r.getLocalPort() != null && DIGITS.matcher(r.getLocalPort()).matches()) listening.add(r.getLocalPort());
        JsonNode view = inTx(() -> workstation.explorerView(d.getId()));
        List<String> lines = new ArrayList<>(List.of("Active Connections", "", "  Proto  Local Address          Foreign Address        State           PID"));
        for (String port : listening) {
            lines.add("  TCP    0.0.0.0:" + Js.padEnd(port, 17) + " 0.0.0.0:0              LISTENING       " + (port.equals("135") || port.equals("445") ? 4 : pidOf.apply("MpsSvc")));
        }
        String[] dns = d.getDnsServers().split(",", -1);
        for (int i = 0; i < dns.length; i++) {
            lines.add("  UDP    " + Js.padEnd(ip + ":" + (52000 + i), 22) + " " + Js.padEnd(dns[i].strip() + ":53", 22) + " *:*             " + pidOf.apply("Dnscache"));
        }
        int i = 0;
        for (JsonNode drive : view.path("drives")) {
            JsonNode share = drive.path("share");
            if (share.isMissingNode() || share.isNull() || "NONE".equals(share.path("access").asString(null))) continue;
            lines.add("  TCP    " + Js.padEnd(ip + ":" + (49700 + i), 22) + " " + Js.padEnd("10.10.1.20:445", 22) + " ESTABLISHED     4");
            i++;
        }
        return String.join("\n", lines);
    }

    private String processes(String fl, String tok1, Map<String, String> flags, String computerName) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        Device d = t.device();
        var procs = inTx(() -> workstation.listProcesses(d.getId()));
        if (procs.isEmpty()) return d.getHostname() + " is offline.";
        String raw = fl.equals("get-process") ? nz(flags.get("name"), tok1) : null;
        String nameFilter = raw == null ? null : Js.lower(raw).replaceFirst("\\.exe$", "");
        var rows = truthy(nameFilter) ? procs.stream().filter(p -> Js.lower(p.name()).replaceFirst("\\.exe$", "").equals(nameFilter)).toList() : procs;
        if (truthy(nameFilter) && rows.isEmpty()) return "Get-Process : Cannot find a process with the name \"" + nameFilter + "\".";
        List<String> lines = new ArrayList<>();
        if (fl.equals("tasklist")) {
            lines.add("Image Name                     PID   Mem Usage");
            lines.add("========================= ======== ============");
            for (var p : rows) lines.add(Js.padEnd(p.name(), 25) + " " + Js.padStart(String.valueOf(p.pid()), 8) + " " + Js.padStart(Js.grouped(p.memoryMB() * 1024) + " K", 12));
        } else {
            lines.add("   Id  WS(MB)  ProcessName          Description");
            lines.add("  ---  ------  -----------          -----------");
            for (var p : rows) {
                lines.add(Js.padStart(String.valueOf(p.pid()), 5) + "  " + Js.padStart(String.valueOf(p.memoryMB()), 6) + "  "
                        + Js.padEnd(p.name().replaceFirst("(?i)\\.exe$", ""), 20) + " " + p.description());
            }
        }
        return String.join("\n", lines);
    }

    private String endProcess(String fl, String tok1, Map<String, String> flags, String computerName, SimActor actor) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        String pidRaw = nz(flags.get("pid"), flags.get("id"));
        String name = nz(nz(flags.get("im"), flags.get("name")), fl.equals("stop-process") && !truthy(pidRaw) ? tok1 : null);
        if (!truthy(pidRaw) && !truthy(name)) {
            return fl.equals("taskkill") ? "Usage: taskkill /PID <pid> /F  or  taskkill /IM <image> /F" : "Usage: Stop-Process -Id <pid>  or  Stop-Process -Name <name>";
        }
        String prefix = fl.equals("taskkill") ? "ERROR" : "Stop-Process";
        try {
            String n = truthy(name) && !name.matches("(?is).*\\.exe$") && !name.equals("System") ? name + ".exe" : name;
            if (truthy(pidRaw)) {
                double v = Js.number(pidRaw);
                if (v != Math.rint(v) || Math.abs(v) > Integer.MAX_VALUE) {
                    inTx(() -> ops.device(t.device().getId()));
                    return prefix + ": The process \"" + LegacyFormat.jsNumber(v) + "\" not found.";
                }
                return inTx(() -> workstation.endProcess(t.device().getId(), (int) v, null, actor));
            }
            return inTx(() -> workstation.endProcess(t.device().getId(), null, n, actor));
        } catch (RuntimeException e) {
            return prefix + ": " + msg(e);
        }
    }

    /** `^${glob with * → .*}$`, case-insensitive, escaping what the legacy code escaped. */
    private static Pattern globPattern(String glob) {
        StringBuilder sb = new StringBuilder("^");
        for (char c : glob.toCharArray()) {
            if (".+?^${}()|[]\\".indexOf(c) >= 0) sb.append('\\').append(c);
            else if (c == '*') sb.append(".*");
            else sb.append(c);
        }
        return Pattern.compile(sb.append('$').toString(), Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    }

    private String getPnpDevice(Map<String, String> flags, String computerName) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        String cls = flags.get("class") == null ? null : Js.lower(flags.get("class"));
        String status = flags.get("status") == null ? null : Js.lower(flags.get("status"));
        String fname = flags.get("friendlyname");
        Pattern re = truthy(fname) ? globPattern(fname) : null;
        JsonNode all = inTx(() -> drivers.listDrivers(t.device().getId()));
        List<JsonNode> rows = new ArrayList<>();
        for (JsonNode d : all) {
            int code = d.path("problemCode").asInt();
            boolean statusOk = !truthy(status) || (status.equals("error") ? code != 0 && code != 22 : !status.equals("ok") || code == 0);
            if ((!truthy(cls) || Js.lower(d.path("deviceClass").asString()).equals(cls)) && statusOk && (re == null || re.matcher(d.path("friendlyName").asString()).find())) {
                rows.add(d);
            }
        }
        if (rows.isEmpty()) return "Get-PnpDevice : No matching Win32_PnPEntity objects found.";
        List<String> lines = new ArrayList<>(List.of("Status     Class          FriendlyName                                      InstanceId",
                "------     -----          ------------                                      ----------"));
        for (JsonNode d : rows) {
            int code = d.path("problemCode").asInt();
            lines.add(Js.padEnd(code == 0 ? "OK" : "Error", 10) + " " + Js.padEnd(d.path("deviceClass").asString(), 14) + " " + Js.padEnd(d.path("friendlyName").asString(), 49) + " "
                    + d.path("instanceId").asString() + (code != 0 ? "   [Code " + code + "]" : ""));
        }
        return String.join("\n", lines);
    }

    private String pnputil(Map<String, String> flags, String computerName, SimActor actor) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        String deviceId = t.device().getId();
        if (flags.containsKey("scan-devices")) return "Scanning for device hardware changes.\n" + inTx(() -> drivers.scanForHardwareChanges(deviceId, actor));
        if (flags.containsKey("remove-device")) {
            String id = flags.get("remove-device");
            if (!truthy(id) || id.equals("true")) return "Usage: pnputil /remove-device \"<instance id>\"";
            try {
                return inTx(() -> drivers.uninstallDevice(deviceId, id, false, actor));
            } catch (RuntimeException e) {
                return "Failed to remove device: " + msg(e);
            }
        }
        if (flags.containsKey("enum-devices")) {
            JsonNode all = inTx(() -> drivers.listDrivers(deviceId));
            List<String> lines = new ArrayList<>(List.of("Microsoft PnP Utility", ""));
            boolean any = false;
            for (JsonNode d : all) {
                int code = d.path("problemCode").asInt();
                if (flags.containsKey("problem") && code == 0) continue;
                any = true;
                lines.add("Instance ID:                " + d.path("instanceId").asString());
                lines.add("Device Description:         " + d.path("friendlyName").asString());
                lines.add("Class Name:                 " + d.path("deviceClass").asString());
                lines.add("Status:                     " + (code == 0 ? "Started" : code == 22 ? "Disabled" : "Problem"));
                if (code != 0 && code != 22) lines.add("Problem Code:               " + code);
                lines.add("Driver Version:             " + d.path("version").asString());
                lines.add("");
            }
            if (!any) return "Microsoft PnP Utility\n\nNo devices were found on the system.";
            return String.join("\n", lines);
        }
        return "Usage: pnputil /enum-devices [/problem] | /scan-devices | /remove-device \"<instance id>\"";
    }

    private static String hklm(String path) {
        return path.replaceFirst("^HKLM", "HKEY_LOCAL_MACHINE");
    }

    private String reg(List<String> tokens, Map<String, String> flags, String computerName, SimActor actor) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        String deviceId = t.device().getId();
        String sub = tokens.size() > 1 ? Js.lower(tokens.get(1)) : "";
        String key = tokens.size() > 2 ? tokens.get(2) : null;
        if (!List.of("query", "add", "delete").contains(sub) || !truthy(key)) {
            return "Usage: reg query <key> [/v <name>] | reg add <key> /v <name> /t <type> /d <data> /f | reg delete <key> /v <name> /f   (quote keys with spaces)";
        }
        try {
            if (sub.equals("query")) {
                var k = inTx(() -> registry.readKey(deviceId, key));
                String name = flags.get("v");
                var vals = truthy(name) ? k.values().stream().filter(v -> Js.lower(v.name()).equals(Js.lower(name))).toList() : k.values();
                if (truthy(name) && vals.isEmpty()) return "ERROR: The system was unable to find the specified registry key or value.";
                String fullKey = hklm(k.path());
                List<String> lines = new ArrayList<>(List.of("", fullKey));
                for (var v : vals) {
                    lines.add("    " + Js.padEnd(v.name(), 28) + " " + Js.padEnd(v.type(), 14) + " " + ("REG_DWORD".equals(v.type()) ? "0x" + Js.hex(Js.number(v.data())) : v.data()));
                }
                if (!truthy(name)) {
                    lines.add("");
                    for (String s : k.subkeys()) lines.add(fullKey + "\\" + s);
                }
                return String.join("\n", lines);
            }
            String name = flags.get("v");
            if (!truthy(name) || name.equals("true")) return "ERROR: /v <value name> is required.";
            if (sub.equals("delete")) {
                inTx(() -> registry.deleteRegistryValue(deviceId, key, name, actor));
                return "The operation completed successfully.";
            }
            String type = nz(flags.get("t"), "REG_SZ").toUpperCase(Locale.ROOT);
            inTx(() -> registry.setRegistryValue(deviceId, key, name, type, nz(flags.get("d"), ""), actor));
            return "The operation completed successfully.";
        } catch (RuntimeException e) {
            return msg(e);
        }
    }

    private String itemProperty(String first, String fl, String tok1, Map<String, String> flags, String computerName, SimActor actor) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        String deviceId = t.device().getId();
        String path = nz(flags.get("path"), tok1);
        String name = flags.get("name");
        if (!truthy(path)) {
            return "Usage: " + first + " -Path \"HKLM:\\SOFTWARE\\...\" -Name <name>" + (fl.startsWith("get") || fl.startsWith("remove") ? "" : " -Value <data>");
        }
        try {
            if (fl.equals("get-itemproperty")) {
                var k = inTx(() -> registry.readKey(deviceId, path));
                var vals = truthy(name) ? k.values().stream().filter(v -> Js.lower(v.name()).equals(Js.lower(name))).toList() : k.values();
                if (truthy(name) && vals.isEmpty()) return "Get-ItemProperty : Property " + name + " does not exist at path " + hklm(k.path()) + ".";
                int w = Math.max(12, vals.stream().mapToInt(v -> v.name().length()).max().orElse(0));
                List<String> lines = new ArrayList<>();
                for (var v : vals) lines.add(Js.padEnd(v.name(), w) + " : " + v.data());
                lines.add(Js.padEnd("PSPath", w) + " : Microsoft.PowerShell.Core\\Registry::" + hklm(k.path()));
                return String.join("\n", lines);
            }
            if (!truthy(name)) return first + " : -Name is required.";
            if (fl.equals("remove-itemproperty")) {
                inTx(() -> registry.deleteRegistryValue(deviceId, path, name, actor));
                return "";
            }
            if (!flags.containsKey("value")) return first + " : -Value is required.";
            String value = flags.get("value");
            String psType = Js.lower(nz(nz(flags.get("type"), flags.get("propertytype")), ""));
            String type = switch (psType) {
                case "string" -> "REG_SZ";
                case "expandstring" -> "REG_EXPAND_SZ";
                case "multistring" -> "REG_MULTI_SZ";
                case "dword" -> "REG_DWORD";
                case "qword" -> "REG_QWORD";
                default -> null;
            };
            if (type == null) {
                String existing = null;
                try {
                    existing = inTx(() -> registry.readKey(deviceId, path)).values().stream().filter(v -> Js.lower(v.name()).equals(Js.lower(name))).findFirst()
                            .map(RegistryService.ValueView::type).orElse(null);
                } catch (RuntimeException ignored) {
                    // readKey(...).catch(() => null)
                }
                type = existing != null ? existing : "REG_SZ";
            }
            String finalType = type;
            inTx(() -> registry.setRegistryValue(deviceId, path, name, finalType, value, actor));
            return "";
        } catch (RuntimeException e) {
            return first + " : " + msg(e);
        }
    }

    private String services(String first, String fl, String tok1, Map<String, String> flags, String computerName, SimActor actor) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        String deviceId = t.device().getId();
        String name = nz(flags.get("name"), tok1);
        if (fl.equals("get-service")) {
            // Prisma `contains` on SQLite is LIKE: case-insensitive for ASCII.
            List<io.mrta.simulator.domain.model.DeviceService> all = inTx(() -> db.list(
                    "from DeviceService s where s.environmentId = :env and s.deviceId = :d order by s.serviceName, s.id", io.mrta.simulator.domain.model.DeviceService.class, "d",
                    deviceId));
            var services = truthy(name) ? all.stream().filter(s -> asciiLower(s.getServiceName()).contains(asciiLower(name))).toList() : all;
            if (services.isEmpty()) return "Cannot find any service with service name '" + Js.str(name) + "'.";
            List<String> lines = new ArrayList<>(List.of("Status   Name               StartType   DisplayName", "------   ----               ---------   -----------"));
            for (var s : services) {
                lines.add(("Running".equals(s.getStatus()) ? "Running " : "Stopped ") + " " + Js.padEnd(s.getServiceName(), 18) + " " + Js.padEnd(s.getStartType(), 11) + " "
                        + s.getDisplayName());
            }
            return String.join("\n", lines);
        }
        if (!truthy(name)) return "Usage: " + first + " -Name <serviceName>";
        String newStatus = fl.equals("stop-service") ? "Stopped" : "Running";
        try {
            JsonNode s = inTx(() -> devices.setServiceStatus(deviceId, name, newStatus, actor));
            return s.path("displayName").asString() + " is now " + s.path("status").asString() + ".";
        } catch (RuntimeException e) {
            return msg(e);
        }
    }

    private static String asciiLower(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        for (char c : s.toCharArray()) sb.append(c >= 'A' && c <= 'Z' ? (char) (c + 32) : c);
        return sb.toString();
    }

    private String getAdUser(String tok1, Map<String, String> flags) {
        String identity = nz(flags.get("identity"), tok1);
        Employee e = resolveEmployee(identity);
        if (e == null) return "Get-ADUser : Cannot find an object with identity: '" + Js.str(identity) + "'.";
        String props = flags.get("properties");
        String p = props == null ? null : Js.lower(props);
        boolean all = "*".equals(props);
        var status = inTx(() -> accountPolicy.accountStatus(e));
        List<String> lines = new ArrayList<>(List.of("Name                 : " + e.getDisplayName() + "\nSamAccountName       : " + e.getUsername() + "\nEnabled              : "
                + e.isAdEnabled()));
        if (p != null && p.contains("lockedout") || all) lines.add("LockedOut            : " + e.isAdLockedOut());
        if (p != null && p.contains("accountexpirationdate") || all) {
            lines.add("AccountExpirationDate: " + (e.getAdAccountExpires() != null ? LegacyFormat.localeString(e.getAdAccountExpires()) : ""));
        }
        if (p != null && p.contains("passwordexpired") || all) lines.add("PasswordExpired      : " + status.passwordExpired());
        if (p != null && p.contains("passwordneverexpires") || all) lines.add("PasswordNeverExpires : " + e.isAdPasswordNeverExpires());
        return String.join("\n", lines);
    }

    private String groupMember(String first, String fl, String tok1, Map<String, String> flags, SimActor actor) {
        String identity = nz(flags.get("identity"), tok1);
        String memberName = flags.get("members");
        SecurityGroup group = groupNamed(identity);
        if (group == null) return first + " : Cannot find an object with identity: '" + Js.str(identity) + "'.";
        Employee employee = resolveEmployee(memberName);
        SecurityGroup memberGroup = employee != null ? null : groupNamed(memberName);
        boolean add = fl.equals("add-adgroupmember");
        if (memberGroup != null) {
            try {
                if (add) inTx(() -> groups.addNested(group.getId(), memberGroup.getId(), actor));
                else inTx(() -> groups.removeNested(group.getId(), memberGroup.getId(), actor));
                return memberGroup.getName() + " " + (add ? "added to" : "removed from") + " " + group.getName() + ".";
            } catch (RuntimeException e) {
                return first + " : " + msg(e);
            }
        }
        if (employee == null) return first + " : Cannot find a member with identity: '" + Js.str(memberName) + "'.";
        try {
            if (add) inTx(() -> groups.addMember(group.getId(), employee.getId(), actor));
            else inTx(() -> groups.removeMember(group.getId(), employee.getId(), actor));
            return employee.getUsername() + " " + (add ? "added to" : "removed from") + " " + group.getName() + ".";
        } catch (RuntimeException e) {
            return msg(e);
        }
    }

    private String getFirewallRule(String tok1, Map<String, String> flags, String computerName) {
        Target t = requireDevice(computerName);
        if (t.error() != null) return t.error();
        String deviceId = t.device().getId();
        String name = nz(flags.get("displayname"), tok1);
        if (truthy(name)) {
            FirewallRule r = inTx(() -> db.first("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.name = :n", FirewallRule.class, "d", deviceId, "n", name)
                    .orElse(null));
            if (r == null) return "Get-NetFirewallRule : No MSFT_NetFirewallRule objects found with property 'DisplayName' equal to '" + name + "'.";
            return "DisplayName : " + r.getName() + "\nEnabled     : " + r.isEnabled() + "\nDirection   : " + r.getDirection() + "\nAction      : " + r.getAction()
                    + "\nProtocol    : " + r.getProtocol() + "\nLocalPort   : " + nz(r.getLocalPort(), "Any");
        }
        List<FirewallRule> rules = inTx(() -> db.list("from FirewallRule r where r.environmentId = :env and r.deviceId = :d order by r.name, r.id", FirewallRule.class, "d", deviceId));
        if (rules.isEmpty()) return "(no rules)";
        List<String> lines = new ArrayList<>(List.of("DisplayName                                 Direction  Action  Enabled", "-----------                                 ---------  ------  -------"));
        for (FirewallRule r : rules) lines.add(Js.padEnd(r.getName(), 45) + Js.padEnd(r.getDirection(), 11) + Js.padEnd(r.getAction(), 8) + r.isEnabled());
        return String.join("\n", lines);
    }
}
