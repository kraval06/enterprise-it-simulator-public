package io.mrta.simulator.terminal;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.SharePermission;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.policies.PolicyService;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.shares.DriveError;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.FileServerAdminService;
import io.mrta.simulator.shares.FileServerService;
import io.mrta.simulator.shares.FsError;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simaudit.SimAuditService;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import io.mrta.simulator.common.tenancy.ServiceCall;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Port of shareCommands.ts: net use, the SMB cmdlets, Test-Path, Get-Acl, Get-ChildItem / type on network paths,
 * gpupdate/gpresult and the DNS record cmdlets. Each service call runs in its own transaction, so a failure the legacy
 * code catches never rolls back what already happened.
 */
@Component
class ShareCommands {

    record Context(SimActor actor, Device device, String deviceError) {
    }

    private record Identity(String employeeId, String userName, String deviceId, String where) {
    }

    private static final List<String> KNOWN = List.of("get-smbmapping", "new-smbmapping", "remove-smbmapping", "get-smbshare", "get-smbshareaccess", "test-path", "get-acl",
            "get-childitem", "dir", "ls", "gci", "gpupdate", "gpresult", "get-dnsserverresourcerecord", "set-dnsserverresourcerecorda", "add-dnsserverresourcerecorda", "type",
            "get-content", "cat");
    private static final List<String> LISTING = List.of("get-childitem", "dir", "ls", "gci", "type", "get-content", "cat");
    private static final Pattern DRIVE_LETTER = Pattern.compile("^[A-Za-z]:.*", Pattern.DOTALL);
    private static final Pattern NON_C_DRIVE = Pattern.compile("^[D-Zd-z]:.*", Pattern.DOTALL);
    private static final JsonMapper JSON = JsonMapper.builder().build();

    private final Db db;
    private final ServiceCall tx;
    private final DeviceOps ops;
    private final DriveMapService drives;
    private final FileServerService files;
    private final FileServerAdminService admin;
    private final InfrastructureService infra;
    private final PolicyService policies;
    private final ScenarioEngine scenarios;
    private final SimAuditService audit;

    ShareCommands(Db db, PlatformTransactionManager txm, DeviceOps ops, DriveMapService drives, FileServerService files, FileServerAdminService admin,
            InfrastructureService infra, PolicyService policies, ScenarioEngine scenarios, SimAuditService audit) {
        this.db = db;
        this.tx = new ServiceCall(txm);
        this.ops = ops;
        this.drives = drives;
        this.files = files;
        this.admin = admin;
        this.infra = infra;
        this.policies = policies;
        this.scenarios = scenarios;
        this.audit = audit;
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

    static String winError(RuntimeException e) {
        if (e instanceof DriveError d) return "System error " + d.winCode() + " has occurred.\n\n" + d.getMessage() + (d.detail() != null && !d.detail().isEmpty() ? "\n\n(" + d.detail() + ")" : "");
        if (e instanceof FsError f) return f.getMessage() + (f.detail() != null && !f.detail().isEmpty() ? "\n(" + f.detail() + ")" : "");
        return e.getMessage();
    }

    /** pad() in shareCommands.ts: a value at least as wide as the column still gets one space. */
    private static String pad(String s, int n) {
        return s.length() >= n ? s + " " : Js.padEnd(s, n);
    }

    private static String statusWord(String status) {
        return "OK".equals(status) ? "OK" : "DISCONNECTED".equals(status) ? "Disconnected" : "Unavailable";
    }

    private Object identity(Context ctx) {
        return inTx(() -> {
            if (ctx.device() != null) {
                if (ctx.device().getAssignedEmployeeId() == null) return "No one is signed in to " + ctx.device().getHostname() + " (it has no assigned user).";
                Employee e = db.find(Employee.class, ctx.device().getAssignedEmployeeId());
                if (e == null) return ctx.device().getHostname() + "'s user no longer exists.";
                return new Identity(e.getId(), e.getUsername(), ctx.device().getId(), ctx.device().getHostname());
            }
            SimOperator op = db.find(SimOperator.class, ctx.actor().id());
            String me = op == null ? null : scenarios.employeeIdForOperator(op);
            Employee e = me == null ? null : db.find(Employee.class, me);
            return new Identity(e != null ? e.getId() : null, e != null ? e.getUsername() : ctx.actor().username(), null, "the admin workstation");
        });
    }

    private static FileServerService.FsClient fsClient(Identity id) {
        return new FileServerService.FsClient(id.employeeId(), id.userName(), id.deviceId());
    }

    /** Drive-letter paths become UNC paths through the user's drives. */
    private String toUnc(String path, Identity id) {
        if (DRIVE_LETTER.matcher(path).matches()) {
            if (id.employeeId() == null) throw new DriveError(path.substring(0, 2) + "\\ is not accessible.", 15);
            if (path.startsWith("C:") || path.startsWith("c:")) throw new FsError("BAD_PATH", "Local drives aren't modelled here; use a network path or a mapped drive.");
            return inTx(() -> drives.resolveDrivePath(id.employeeId(), id.deviceId(), path));
        }
        return path;
    }

    private static boolean isOpt(String a) {
        return a.startsWith("/");
    }

    private String netUse(List<String> tokens, Context ctx, Identity id) {
        if (id.employeeId() == null) return "net use needs a signed-in user. Connect to the user's computer first: Connect-Computer <hostname>";
        List<String> args = tokens.subList(Math.min(2, tokens.size()), tokens.size());
        List<String> opts = args.stream().filter(ShareCommands::isOpt).toList();
        List<String> pos = args.stream().filter(a -> !isOpt(a)).toList();
        boolean del = opts.stream().anyMatch(o -> o.matches("(?i)^/d(elete)?$"));
        String persistentOpt = opts.stream().filter(o -> o.matches("(?is)^/persistent:.*")).findFirst().orElse(null);
        String userOpt = opts.stream().filter(o -> o.matches("(?is)^/user:.*")).findFirst().orElse(null);
        try {
            if (pos.isEmpty() && !del) {
                var list = inTx(() -> drives.drivesFor(id.employeeId(), id.deviceId(), true));
                List<String> lines = new ArrayList<>(List.of("New connections will be remembered.", "", "Status       Local     Remote                    Network",
                        "-------------------------------------------------------------------------------"));
                if (list.isEmpty()) lines.add("There are no entries in the list.");
                for (var d : list) lines.add(pad(statusWord(d.status()), 13) + pad(d.letter(), 10) + pad(d.uncPath(), 26) + "Microsoft Windows Network");
                if (!list.isEmpty()) lines.add("The command completed successfully.");
                return String.join("\n", lines);
            }
            if (del) {
                String target = pos.isEmpty() ? null : pos.get(0);
                if (target == null || target.isEmpty()) {
                    return "The syntax of this command is:\n\nNET USE [devicename | *] [\\\\computername\\sharename] [/DELETE] [/PERSISTENT:{YES | NO}] [/USER:username]";
                }
                if (target.equals("*")) {
                    var list = inTx(() -> drives.drivesFor(id.employeeId(), id.deviceId(), false));
                    for (var d : list) inTx(() -> drives.unmapDrive(id.employeeId(), d.letter(), ctx.actor(), id.deviceId()));
                    return list.isEmpty() ? "There are no entries in the list."
                            : "You have these remote connections:\n\n" + list.stream().map(d -> "    " + d.letter() + "  " + d.uncPath()).collect(Collectors.joining("\n"))
                                    + "\n\nThe connections were deleted.\nThe command completed successfully.";
                }
                String letter = DriveMapService.normalizeLetter(target);
                if (letter == null) return "The network connection could not be found.";
                inTx(() -> drives.unmapDrive(id.employeeId(), letter, ctx.actor(), id.deviceId()));
                return letter + " was deleted successfully.";
            }
            String a = pos.get(0);
            String b = pos.size() > 1 ? pos.get(1) : null;
            String letter = DriveMapService.normalizeLetter(a);
            if (letter != null && (b == null || b.isEmpty())) {
                var r = inTx(() -> drives.reconnectDrive(id.employeeId(), id.deviceId(), letter, ctx.actor()));
                if (r.reconnected()) return "The command completed successfully.";
                var d = inTx(() -> drives.drivesFor(id.employeeId(), id.deviceId(), false)).stream().filter(x -> x.letter().equals(letter)).findFirst().orElse(null);
                if (d == null) return "System error 2250 has occurred.\n\nThe network connection could not be found.";
                return "Local name        " + d.letter() + "\nRemote name       " + d.uncPath() + "\nResource type     Disk\nStatus            " + statusWord(d.status())
                        + (d.error() != null && !d.error().isEmpty() ? "\nError             " + d.error() : "") + "\nSource            "
                        + ("GPO".equals(d.source()) ? "Group Policy (" + Js.str(d.gpo()) + ")" : "User");
            }
            String unc = letter != null ? b : a;
            if (unc == null || unc.isEmpty() || FileServerService.parseUnc(unc) == null) return "System error 67 has occurred.\n\nThe network name cannot be found.";
            boolean persistent = persistentOpt == null || persistentOpt.matches("(?is).*:y(es)?$");
            String credentialUsername = userOpt != null ? userOpt.substring(6) : null;
            if (letter == null) {
                var p = inTx(() -> drives.probePath(unc, id.employeeId(), id.deviceId()));
                return p.ok() ? "The command completed successfully." : "System error " + ("Access is denied.".equals(p.error()) ? 5 : 53) + " has occurred.\n\n" + Js.str(p.error());
            }
            inTx(() -> drives.mapDrive(id.employeeId(), id.deviceId(), letter, unc, persistent, credentialUsername, ctx.actor()));
            return "The command completed successfully.";
        } catch (RuntimeException e) {
            return winError(e);
        }
    }

    private String smbMapping(String cmd, Map<String, String> flags, List<String> tokens, Context ctx, Identity id) {
        if (id.employeeId() == null) return cmd + " : needs a signed-in user. Connect to the user's computer first.";
        try {
            if (cmd.equals("get-smbmapping")) {
                var list = inTx(() -> drives.drivesFor(id.employeeId(), id.deviceId(), true));
                if (list.isEmpty()) return "";
                List<String> lines = new ArrayList<>(List.of("Status       Local Path Remote Path", "------       ---------- -----------"));
                for (var d : list) lines.add(pad(statusWord(d.status()), 13) + pad(d.letter(), 11) + d.uncPath());
                return String.join("\n", lines);
            }
            String tok1 = tokens.size() > 1 ? tokens.get(1) : null;
            if (cmd.equals("new-smbmapping")) {
                String local = flags.containsKey("localpath") ? flags.get("localpath") : tok1;
                String remote = flags.containsKey("remotepath") ? flags.get("remotepath") : tokens.size() > 2 ? tokens.get(2) : null;
                if (local == null || local.isEmpty() || remote == null || remote.isEmpty()) {
                    return "New-SmbMapping : Usage: New-SmbMapping -LocalPath S: -RemotePath \\\\server\\share [-Persistent $true] [-UserName user]";
                }
                boolean persistent = !Js.lower(flags.getOrDefault("persistent", "$true")).equals("$false");
                inTx(() -> drives.mapDrive(id.employeeId(), id.deviceId(), local, remote, persistent, flags.get("username"), ctx.actor()));
                String norm = DriveMapService.normalizeLetter(local);
                var d = inTx(() -> drives.drivesFor(id.employeeId(), id.deviceId(), false)).stream().filter(x -> x.letter().equals(norm)).findFirst().orElse(null);
                return "Status Local Path Remote Path\n------ ---------- -----------\n" + (d != null && "OK".equals(d.status()) ? "OK    " : "Unavailable") + " "
                        + (norm == null ? "null" : norm) + "         " + remote;
            }
            String local = flags.containsKey("localpath") ? flags.get("localpath") : tok1;
            if (local == null || local.isEmpty()) return "Remove-SmbMapping : Usage: Remove-SmbMapping -LocalPath S: [-Force]";
            inTx(() -> drives.unmapDrive(id.employeeId(), local, ctx.actor(), id.deviceId()));
            return "";
        } catch (RuntimeException e) {
            return cmd + " : " + winError(e);
        }
    }

    private String getSmbShare(String cmd, Map<String, String> flags, List<String> tokens) {
        return inTx(() -> {
            String tok1 = tokens.size() > 1 ? tokens.get(1) : null;
            String name = flags.containsKey("name") ? flags.get("name") : tok1 != null && !tok1.isEmpty() && !tok1.startsWith("-") ? tok1 : null;
            String serverName = flags.containsKey("cimsession") ? flags.get("cimsession") : flags.get("computername");
            boolean byName = name != null && !name.isEmpty();
            List<FileShare> all = byName
                    ? db.list("from FileShare s where s.environmentId = :env and s.name = :n order by s.id", FileShare.class, "n", name)
                    : db.list("from FileShare s where s.environmentId = :env order by s.id", FileShare.class);
            List<String> hosting = new ArrayList<>(new LinkedHashSet<>(all.stream().map(FileShare::getServer).toList()));
            List<String> servers = serverName != null ? List.of(serverName) : !hosting.isEmpty() ? hosting
                    : db.top(1, "from NetworkResource r where r.environmentId = :env and r.type = 'FILE_SERVER' order by r.id", NetworkResource.class).stream()
                            .map(NetworkResource::getName).toList();
            String dom = ops.org().o().shortName().toUpperCase(java.util.Locale.ROOT);
            List<String> lines = new ArrayList<>();
            for (String sv : servers) {
                NetworkResource r = db.first("from NetworkResource r where r.environmentId = :env and r.name = :n order by r.id", NetworkResource.class, "n", sv).orElse(null);
                if (r == null) {
                    lines.add(cmd + " : The WinRM client cannot process the request: cannot find the computer " + sv + ".");
                    continue;
                }
                if ("Offline".equals(r.getStatus()) || !infra.loadTopology().fromProbe(r.getName()).ok()) {
                    lines.add(cmd + " : WinRM cannot complete the operation. Verify that " + r.getName() + " is on and reachable on the network.");
                    continue;
                }
                InfraService smb = db.first("from InfraService s where s.environmentId = :env and s.resourceId = :r and s.name = 'LanmanServer' order by s.id", InfraService.class,
                        "r", r.getId()).orElse(null);
                if (smb == null || !"Running".equals(smb.getStatus()) || (smb.getBlocker() != null && !smb.getBlocker().isEmpty())) {
                    lines.add(cmd + " : The service has not been started. (Server service / LanmanServer on " + sv + " is "
                            + (smb != null && "Running".equals(smb.getStatus()) ? "failing" : "stopped") + ")");
                    continue;
                }
                List<FileShare> shares = byName
                        ? db.list("from FileShare s where s.environmentId = :env and s.server = :sv and s.name = :n order by s.name, s.id", FileShare.class, "sv", r.getName(), "n", name)
                        : db.list("from FileShare s where s.environmentId = :env and s.server = :sv order by s.name, s.id", FileShare.class, "sv", r.getName());
                if (byName && shares.isEmpty()) {
                    lines.add(cmd + " : No MSFT_SMBShare objects found with property 'Name' equal to '" + name + "'.");
                    continue;
                }
                if (cmd.equals("get-smbshare")) {
                    if (lines.isEmpty()) {
                        lines.add("Name             ScopeName Path                      Description");
                        lines.add("----             --------- ----                      -----------");
                    }
                    for (FileShare s : shares) lines.add(pad(s.getName() + (s.isEnabled() ? "" : " (offline)"), 17) + "*         " + pad(s.getLocalPath(), 26) + s.getDescription());
                    if (!byName && sv.equals(servers.get(servers.size() - 1))) {
                        lines.add("ADMIN$           *         C:\\Windows                Remote Admin");
                        lines.add("C$               *         C:\\                       Default share");
                        lines.add("IPC$             *                                   Remote IPC");
                    }
                } else {
                    if (lines.isEmpty()) {
                        lines.add("Name             ScopeName AccountName                         AccessControlType AccessRight");
                        lines.add("----             --------- -----------                         ----------------- -----------");
                    }
                    for (FileShare s : shares) {
                        for (SharePermission p : db.list("from SharePermission p where p.environmentId = :env and p.shareId = :s order by p.groupId", SharePermission.class, "s", s.getId())) {
                            SecurityGroup g = db.find(SecurityGroup.class, p.getGroupId());
                            lines.add(pad(s.getName(), 17) + "*         " + pad(dom + "\\" + g.getName(), 36) + "Allow             "
                                    + ("CHANGE".equals(p.getAccess()) ? "Change" : "FULL".equals(p.getAccess()) ? "Full" : "Read"));
                        }
                    }
                }
            }
            return String.join("\n", lines);
        });
    }

    private String getChildItem(String path, Identity id) {
        String unc = toUnc(path, id);
        var l = inTx(() -> files.listFolder(unc, fsClient(id)));
        List<String> lines = new ArrayList<>(List.of("", "    Directory: " + path, "", "Mode                 LastWriteTime         Length Name",
                "----                 -------------         ------ ----"));
        for (var e : l.entries()) {
            lines.add((e.isFolder() ? "d-----" : "-a----") + "        " + Js.padEnd(Js.localeString24(Instant.parse(e.modifiedAt())), 22)
                    + Js.padStart(e.isFolder() ? "" : LegacyFormat.jsNumber(Math.floor(e.sizeBytes() + 0.5)), 14) + " " + e.name());
        }
        lines.add("");
        return String.join("\n", lines);
    }

    private String gpupdate(Context ctx, Identity id) {
        return inTx(() -> {
            List<String> lines = new ArrayList<>(List.of("Updating policy...", "", "Computer Policy update has completed successfully."));
            Device dev = ctx.device();
            if (dev != null && dev.getOrganizationalUnitId() != null) {
                JsonNode r = policies.gpupdate(dev.getOrganizationalUnitId());
                List<String> names = new ArrayList<>();
                r.path("appliedGpos").forEach(g -> names.add(g.path("name").asString()));
                lines.add(!names.isEmpty() ? "Applied computer GPOs for " + r.path("ouPath").asString() + ": " + String.join(", ", names)
                        : "No Group Policy Objects are linked to " + r.path("ouPath").asString() + ".");
            }
            if (id.employeeId() != null && dev != null) {
                if (!"ONLINE".equals(dev.getOnlineStatus())) {
                    return "Updating policy...\n\nUser Policy could not be updated successfully. The following errors were encountered:\n\n"
                            + "The processing of Group Policy failed because of lack of network connectivity to a domain controller.";
                }
                var r = drives.applyUserPolicy(id.employeeId(), Instant.now());
                audit.log(ctx.actor(), "GPUPDATE", "Device", dev.getId(), "gpupdate /force as " + id.userName() + ": " + r.drives().size() + " drive map(s)"
                        + (r.added().isEmpty() ? "" : "; added " + r.added().stream().map(DriveMapService.GpoDriveMap::letter).collect(Collectors.joining(", ")))
                        + (r.removed().isEmpty() ? "" : "; removed " + r.removed().stream().map(DriveMapService.GpoDriveMap::letter).collect(Collectors.joining(", "))),
                        true, id.employeeId());
                lines.add("User Policy update has completed successfully.");
                if (!r.added().isEmpty() || !r.removed().isEmpty()) {
                    lines.add("");
                    for (var d : r.added()) lines.add("  Drive Maps: " + d.letter() + " → " + d.path() + " (" + d.gpo() + ")");
                    for (var d : r.removed()) lines.add("  Drive Maps: removed " + d.letter() + " (" + d.path() + ")");
                }
            }
            return String.join("\n", lines);
        });
    }

    private String gpresult(Context ctx, Identity id) {
        return inTx(() -> {
            List<String> lines = new ArrayList<>(List.of("Microsoft (R) Windows (R) Operating System Group Policy Result tool v2.0", ""));
            Device dev = ctx.device();
            if (dev != null) {
                lines.addAll(List.of("COMPUTER SETTINGS", "-----------------", "    " + dev.getHostname()));
                if (dev.getOrganizationalUnitId() != null) {
                    JsonNode r = policies.gpupdate(dev.getOrganizationalUnitId());
                    lines.addAll(List.of("    OU: " + r.path("ouPath").asString(), "", "    Applied Group Policy Objects", "    -----------------------------"));
                    if (r.path("appliedGpos").isEmpty()) lines.add("        N/A");
                    r.path("appliedGpos").forEach(g -> lines.add("        " + g.path("name").asString()));
                } else {
                    lines.add("    No organizational unit assigned to this computer.");
                }
                lines.add("");
            }
            if (id.employeeId() != null) {
                Employee e = db.find(Employee.class, id.employeeId());
                if (e == null) throw ApiException.status(400, "No Employee found");
                OrganizationalUnit ou = e.getOrganizationalUnitId() == null ? null : db.find(OrganizationalUnit.class, e.getOrganizationalUnitId());
                JsonNode snap = e.getGpoDrivesJson() == null || e.getGpoDrivesJson().isEmpty() ? null : JSON.readTree(e.getGpoDrivesJson());
                List<String> gpos = new ArrayList<>(new LinkedHashSet<>(drives.policyDriveMapsFor(e.getId()).stream().map(DriveMapService.GpoDriveMap::gpo).toList()));
                lines.addAll(List.of("USER SETTINGS", "-------------", "    " + ops.org().o().shortName().toUpperCase(java.util.Locale.ROOT) + "\\" + e.getUsername(),
                        "    OU: " + (ou != null ? ou.getPath() : "(none)"),
                        "    Last time Group Policy was applied: " + (e.getGpoAppliedAt() != null ? LegacyFormat.localeString(e.getGpoAppliedAt()) : "never"), "",
                        "    Applied Group Policy Objects (drive maps)", "    -----------------------------"));
                if (gpos.isEmpty()) lines.add("        N/A");
                for (String g : gpos) lines.add("        " + g);
                lines.addAll(List.of("", "    Drive Maps (as last applied)", "    ----------"));
                if (snap == null || snap.isEmpty()) lines.add("        N/A");
                else snap.forEach(d -> lines.add("        " + d.path("letter").asString() + "  " + d.path("path").asString() + "  (" + d.path("gpo").asString() + ")"));
                lines.addAll(List.of("", "    The user is a part of the following security groups", "    ---------------------------------------------------"));
                for (GroupMembership m : db.list("from GroupMembership m where m.environmentId = :env and m.employeeId = :e order by m.groupId", GroupMembership.class, "e", e.getId())) {
                    lines.add("        " + db.find(SecurityGroup.class, m.getGroupId()).getName());
                }
            }
            return String.join("\n", lines);
        });
    }

    private String dnsCommand(String first, Map<String, String> flags, Context ctx) {
        String adDomain = org().o().adDomain();
        if (first.equals("get-dnsserverresourcerecord")) {
            String name = flags.get("name");
            boolean filtered = name != null && !name.isEmpty();
            var recs = inTx(admin::dnsRecords).stream().filter(r -> !filtered || Js.lower((String) r.get("name")).equals(Js.lower(name))).toList();
            if (filtered && recs.isEmpty()) return "Get-DnsServerResourceRecord : Failed to get " + name + " record in " + adDomain + " zone.";
            List<String> lines = new ArrayList<>(List.of("HostName                  RecordType Type       Timestamp            TimeToLive      RecordData",
                    "--------                  ---------- ----       ---------            ----------      ----------"));
            for (var r : recs) lines.add(pad((String) r.get("name"), 26) + "A          1          0                    01:00:00        " + r.get("data"));
            return String.join("\n", lines);
        }
        String name = flags.get("name");
        String ip = flags.get("ipv4address");
        if (name == null || name.isEmpty() || ip == null || ip.isEmpty()) {
            return first + " : Usage: " + (first.equals("add-dnsserverresourcerecorda") ? "Add" : "Set") + "-DnsServerResourceRecordA -Name <host> -ZoneName " + adDomain
                    + " -IPv4Address <ip>";
        }
        String rid = inTx(() -> db.first("from NetworkResource r where r.environmentId = :env and r.name = :n order by r.id", NetworkResource.class, "n", name)
                .map(NetworkResource::getId).orElse(null));
        if (rid == null) return first + " : " + name + " isn't a server this simulator manages DNS for.";
        try {
            inTx(() -> admin.setDnsRecord(rid, ip, ctx.actor()));
            return "";
        } catch (RuntimeException e) {
            return first + " : " + winError(e);
        }
    }

    /** Returns null when the command isn't a shared-drive command. */
    String run(String first, List<String> tokens, Map<String, String> flags, Context ctx) {
        String sub = tokens.size() > 1 ? Js.lower(tokens.get(1)) : "";
        boolean isNetUse = first.equals("net") && sub.equals("use");
        if (!isNetUse && !KNOWN.contains(first)) return null;
        String pathArg = flags.containsKey("path") ? flags.get("path")
                : flags.containsKey("literalpath") ? flags.get("literalpath")
                        : tokens.stream().skip(1).filter(t -> !t.startsWith("-") && !t.startsWith("|")).findFirst().orElse(null);
        boolean hasPath = pathArg != null && !pathArg.isEmpty();
        if (LISTING.contains(first) && !(hasPath && (pathArg.startsWith("\\\\") || NON_C_DRIVE.matcher(pathArg).matches()))) return null;
        if (first.equals("get-smbshare") || first.equals("get-smbshareaccess")) return getSmbShare(first, flags, tokens);
        if (first.equals("get-dnsserverresourcerecord") || first.equals("set-dnsserverresourcerecorda") || first.equals("add-dnsserverresourcerecorda")) {
            return dnsCommand(first, flags, ctx);
        }
        if (ctx.deviceError() != null && (first.equals("gpupdate") || first.equals("gpresult"))) return ctx.deviceError();
        Object who = identity(ctx);
        if (who instanceof String s) return s;
        Identity id = (Identity) who;
        if (isNetUse) return netUse(tokens, ctx, id);
        if (first.endsWith("smbmapping")) return smbMapping(first, flags, tokens, ctx, id);
        if (first.equals("gpupdate")) return gpupdate(ctx, id);
        if (first.equals("gpresult")) return gpresult(ctx, id);
        if (!hasPath) return first + " : Supply a path, e.g. " + first + " \\\\server\\share or S:\\";
        try {
            if (first.equals("test-path")) {
                String unc;
                try {
                    unc = toUnc(pathArg, id);
                } catch (RuntimeException e) {
                    return "False";
                }
                if (unc == null || unc.isEmpty()) return "False";
                return inTx(() -> files.testPath(unc, fsClient(id))).exists() ? "True" : "False";
            }
            if (first.equals("get-acl")) {
                String unc = toUnc(pathArg, id);
                var acl = inTx(() -> files.aclFor(unc, fsClient(id)));
                String dom = org().o().shortName().toUpperCase(java.util.Locale.ROOT);
                List<String> aces = new ArrayList<>();
                for (int i = 0; i < acl.aces().size(); i++) {
                    var a = acl.aces().get(i);
                    aces.add((i > 0 ? "         " : "") + dom + "\\" + a.identity() + " " + ("DENY".equals(a.type()) ? "Deny" : "Allow") + "  "
                            + ("FULL_CONTROL".equals(a.access()) ? "FullControl" : "MODIFY".equals(a.access()) ? "Modify, Synchronize" : "ReadAndExecute, Synchronize")
                            + (a.inherited() ? "" : " (explicit)"));
                }
                String joined = String.join("\n", aces);
                return String.join("\n", "Path   : " + pathArg, "Owner  : " + acl.owner(), "Access : " + (joined.isEmpty() ? "(none)" : joined),
                        "Inheritance : " + (acl.inheritanceEnabled() ? "Enabled" : "Disabled"));
            }
            if (first.equals("type") || first.equals("get-content") || first.equals("cat")) {
                String unc = toUnc(pathArg, id);
                var f = inTx(() -> files.readFile(unc, fsClient(id)));
                return f.binary() ? "(" + f.name() + " is a binary file, " + LegacyFormat.jsNumber(Math.floor(f.sizeBytes() / 1024 + 0.5)) + " KB)"
                        : f.content() != null ? f.content() : "";
            }
            return getChildItem(pathArg, id);
        } catch (RuntimeException e) {
            return (first.equals("dir") ? "" : first + " : ") + winError(e);
        }
    }
}
