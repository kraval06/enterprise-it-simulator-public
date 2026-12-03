package io.mrta.simulator.hints;

import static io.mrta.simulator.hints.HintBody.a;

import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.ShareItem;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.FileServerService;
import io.mrta.simulator.shares.ShareAccessService;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.springframework.stereotype.Component;

/** Port of shareHints.ts: hints for the shared drive and file server check kinds, built from live state. */
@Component
class ShareHints {

    static final HintBody.Tool ADUC = new HintBody.Tool("active-directory", "Active Directory Users and Computers");
    static final HintBody.Tool RDP = new HintBody.Tool("remote-desktop", "Remote Desktop Connection");
    static final HintBody.Tool POWERSHELL = new HintBody.Tool("powershell", "Windows PowerShell");
    static final HintBody.Tool FILES = new HintBody.Tool("file-server-manager", "File Server Manager");
    static final HintBody.Tool MONITOR = new HintBody.Tool("network-monitor", "Network Monitoring");
    static final HintBody.Tool DESK = new HintBody.Tool("service-desk", "Service Desk");

    private final Db db;
    private final ShareAccessService access;
    private final DriveMapService drives;
    private final FileServerService files;

    ShareHints(Db db, ShareAccessService access, DriveMapService drives, FileServerService files) {
        this.db = db;
        this.access = access;
        this.drives = drives;
        this.files = files;
    }

    private static String arg(List<String> args, int i) {
        return args.size() > i ? args.get(i) : null;
    }

    /** ACCESS_LABEL[x] as a template value ("undefined" for an unknown level, like the legacy lookup). */
    static String label(String level) {
        String l = level == null ? null : ShareAccessService.ACCESS_LABEL.get(level);
        return l == null ? "undefined" : l;
    }

    private <T> T find(Class<T> type, String id) {
        return id == null ? null : db.find(type, id);
    }

    HintBody conditionHints(String kind, List<String> args, String resolveStep) {
        switch (kind) {
            case "access_request_fulfilled" -> {
                AccessRequest r = find(AccessRequest.class, arg(args, 0));
                if (r == null) return null;
                FileShare share = db.find(FileShare.class, r.getShareId());
                Employee e = db.find(Employee.class, r.getEmployeeId());
                Employee approver = find(Employee.class, r.getApproverEmployeeId());
                var eff = access.effectiveShareAccess(r.getEmployeeId(), r.getShareId());
                boolean waiting = "PENDING_APPROVAL".equals(r.getStatus()) || "PENDING_ADMIN_REVIEW".equals(r.getStatus());
                List<HintBody.Affected> affected = new ArrayList<>(List.of(a("Requester", e.getDisplayName() + " (" + e.getUsername() + ")"), a("Share", share.getUncPath()),
                        a("Requested", label(r.getLevel())), a("Approver", approver != null ? approver.getDisplayName() + " (share owner)" : "Administrative review")));
                if (r.getGroupName() != null && !r.getGroupName().isEmpty()) affected.add(a("Approved group", r.getGroupName()));
                return HintBody.of("Shared drive access request",
                        waiting ? "Nothing can be granted until the request is decided. Approval is a decision by the share owner (or an administrator's recorded review), not a status change."
                                : "It's approved: grant exactly the approved level through the share's access group, then verify.",
                        e.getDisplayName() + " asked for " + label(r.getLevel()) + " on " + share.getUncPath() + "; it is "
                                + r.getStatus().replace("_", " ").toLowerCase(Locale.ROOT) + ". Current effective access: " + label(eff.level()) + ".",
                        affected, DESK,
                        List.of("Open the ticket's Access Request panel: it shows the approver, the decision and the group the approval maps to.",
                                "File Server Manager > " + share.getName() + " > Effective access for " + e.getUsername() + " shows what they have now."),
                        waiting ? List.of("Wait for the share owner's decision (it appears in their portal under Approvals). Only an administrator can decide instead, with a reason, and that is recorded as an override.")
                                : List.of("Click \"Grant approved access\" in the Access Request panel, or add " + e.getDisplayName() + " to "
                                        + (r.getGroupName() != null ? r.getGroupName() : "the approved group") + " in ADUC.",
                                        "Don't use a broader group: more access than approved fails the check."),
                        r.getGroupName() != null && !r.getGroupName().isEmpty() ? List.of("Add-ADGroupMember -Identity " + r.getGroupName() + " -Members " + e.getUsername()) : List.of(),
                        List.of("Effective access is exactly " + label(r.getLevel()) + " and " + share.getUncPath() + " opens from the requester's computer.", resolveStep))
                        .kb("Shared drive access requests: approval and fulfilment");
            }
            case "drive_mapped" -> {
                String employeeId = arg(args, 0);
                String l = arg(args, 1);
                Employee e = find(Employee.class, employeeId);
                FileShare share = find(FileShare.class, arg(args, 2));
                if (e == null || share == null) return null;
                Device device = drives.primaryDeviceFor(employeeId);
                var drive = drives.drivesFor(employeeId, device != null ? device.getId() : null, false).stream().filter(d -> d.letter().equals(l + ":")).findFirst().orElse(null);
                String host = device != null ? device.getHostname() : "their computer";
                String rootCause;
                if (drive != null) {
                    String state = "OK".equals(drive.status()) ? "works" : drive.detail() != null ? drive.detail() : String.valueOf(drive.error() != null ? drive.error() : "undefined");
                    rootCause = l + ": on " + host + " → " + drive.uncPath() + " (" + ("GPO".equals(drive.source()) ? "Group Policy: " + drive.gpo() : "mapped by hand") + "): " + state + ".";
                } else {
                    rootCause = e.getDisplayName() + " has no " + l + ": drive; it should open " + share.getUncPath() + ".";
                }
                List<HintBody.Affected> affected = new ArrayList<>(List.of(a("User", e.getDisplayName() + " (" + e.getUsername() + ")"), a("Drive", l + ": → " + share.getUncPath())));
                if (device != null) affected.add(a("Computer", device.getHostname()));
                return HintBody.of("Mapped drive", "Separate the path from the letter: if typing the path works, access and the server are fine and the problem is how the letter is created.",
                        rootCause, affected, RDP,
                        List.of("On " + host + ": net use, then gpresult /r to see which drives policy applies.", "Test-Path " + share.getUncPath() + " — True means the path itself works."),
                        List.of("Policy drive: fix the GPO's drive item (letter, path or targeting) and run gpupdate /force.",
                                "Personal drive: net use " + l + ": /delete, then net use " + l + ": " + share.getUncPath() + " /persistent:yes (as the user, no /user)."),
                        device != null ? List.of("Connect-Computer " + device.getHostname(), "net use", "gpresult /r", "gpupdate /force") : List.of(),
                        List.of("net use shows " + l + ": → " + share.getUncPath() + " OK.", resolveStep)).kb("Mapped drives: persistent, per-user and Group Policy");
            }
            case "share_reachable" -> {
                Device d = find(Device.class, arg(args, 0));
                FileShare share = find(FileShare.class, arg(args, 1));
                if (d == null || share == null) return null;
                var p = drives.probePath(share.getUncPath(), null, d.getId());
                return HintBody.of("Shared drive unreachable", "Work outward: the computer, its network path (switches), name resolution, then the server and its SMB service.",
                        p.ok() ? share.getUncPath() + " opens from " + d.getHostname() + "."
                                : share.getUncPath() + " doesn't open from " + d.getHostname() + ": " + (p.detail() != null ? p.detail() : String.valueOf(p.error())),
                        List.of(a("Computer", d.getHostname()), a("Share", share.getUncPath())), MONITOR,
                        List.of("Network Monitoring topology: is anything between " + d.getHostname() + "'s switch and " + share.getServer() + " red?",
                                "Test-NetConnection " + share.getServer() + " -Port 445 and nslookup " + share.getServer() + " from " + d.getHostname() + "."),
                        List.of("Fix the first broken link on the path: adapter on the computer, switch uplink, DNS record, server power or the Server service."),
                        List.of("Connect-Computer " + d.getHostname(), "Test-NetConnection " + share.getServer() + " -Port 445", "nslookup " + share.getServer()),
                        List.of("Test-Path " + share.getUncPath() + " is True on " + d.getHostname() + ".", resolveStep)).kb("File server unreachable: work out from the server");
            }
            case "share_writable" -> {
                FileShare share = find(FileShare.class, arg(args, 0));
                if (share == null) return null;
                var v = files.volumeUsage(share.getServer());
                String free = v.freeGB() == null ? "?" : LegacyFormat.toFixed(v.freeGB(), 2);
                String cap = v.capacityGB() == null ? "?" : LegacyFormat.jsNumber(v.capacityGB());
                Integer quota = share.getQuotaMB();
                return HintBody.of("File server out of space", "\"Not enough space\" on a network drive is about the server's volume (or the share's quota), not the PC.",
                        "D: on " + share.getServer() + ": " + free + " GB free of " + cap + " GB" + (quota != null && quota != 0 ? "; " + share.getName() + " quota " + quota + " MB" : "") + ".",
                        List.of(a("Server", share.getServer()), a("Share", share.getUncPath())), FILES,
                        List.of("Network Monitoring: Disk Free on " + share.getServer() + ".", "File Server Manager > " + share.getServer() + ": what is using D:."),
                        List.of("Clean up D: (shadow copies and logs), extend the volume, or raise the share's quota."), List.of(),
                        List.of("Saving a new file to the share works.", resolveStep)).kb("Disk full on the file server");
            }
            case "folder_access" -> {
                Employee e = find(Employee.class, arg(args, 0));
                ShareItem item = find(ShareItem.class, arg(args, 1));
                if (e == null || item == null) return null;
                FileShare share = db.find(FileShare.class, item.getShareId());
                String want = arg(args, 2);
                String path = share.getUncPath() + "\\" + item.getName();
                return HintBody.of("Subfolder permissions", "The share opens but one folder doesn't: compare that folder's ACL with its parent's.",
                        path + ": inheritance " + (item.isInheritPermissions() ? "on" : "off") + ".",
                        List.of(a("User", e.getDisplayName() + " (" + e.getUsername() + ")"), a("Folder", path), a("Needed", label(want))), FILES,
                        List.of("Get-Acl " + path, "File Server Manager > " + share.getName() + " > Folders > " + item.getName() + "."),
                        List.of("Re-enable inheritance, or add the share's access group to the folder with the needed level."), List.of("Get-Acl " + path),
                        List.of(e.getDisplayName() + " has " + label(want) + " on the folder.", resolveStep)).kb("Subfolder access denied: inheritance and explicit entries");
            }
            case "dns_record_correct" -> {
                NetworkResource r = find(NetworkResource.class, arg(args, 0));
                if (r == null) return null;
                return HintBody.of("Stale DNS record", "The IP works and the name doesn't: check what the name resolves to.",
                        r.getName() + " resolves to " + (r.getDnsRecordIp() != null ? r.getDnsRecordIp() : r.getIpAddress()) + "; the server is at " + r.getIpAddress() + ".",
                        List.of(a("Server", r.getName() + " (" + r.getIpAddress() + ")")), POWERSHELL,
                        List.of("nslookup " + r.getName(), "Get-DnsServerResourceRecord -Name " + r.getName()),
                        List.of("Set-DnsServerResourceRecordA -Name " + r.getName() + " -IPv4Address " + r.getIpAddress() + " (or File Server Manager > DNS)."),
                        List.of("nslookup " + r.getName(), "Set-DnsServerResourceRecordA -Name " + r.getName() + " -IPv4Address " + r.getIpAddress()),
                        List.of("nslookup " + r.getName() + " returns " + r.getIpAddress() + ".", resolveStep)).kb("Name works, IP works: troubleshooting DNS for file servers");
            }
            case "network_resource_online", "infra_service_running" -> {
                NetworkResource r = find(NetworkResource.class, arg(args, 0));
                if (r == null) return null;
                String name = arg(args, 1);
                InfraService svc = name == null || name.isEmpty() ? null
                        : db.first("from InfraService s where s.environmentId = :env and s.resourceId = :r and s.name = :n order by s.id", InfraService.class, "r", r.getId(), "n", name)
                                .orElse(null);
                boolean blocked = svc != null && svc.getBlocker() != null && !svc.getBlocker().isEmpty();
                return HintBody.of(svc != null ? svc.getDisplayName() + " on " + r.getName() : r.getName() + " offline",
                        "Several things fail together: find what they share, then fix that one component.",
                        svc != null ? svc.getDisplayName() + " on " + r.getName() + " is " + svc.getStatus() + (blocked ? " (" + svc.getBlocker() + ")" : "") + "."
                                : r.getName() + " is " + r.getStatus() + ".",
                        List.of(a("Resource", r.getName() + " (" + r.getIpAddress() + ")")), MONITOR,
                        List.of("Network Monitoring: " + r.getName() + "'s sensors and its place in the topology.", "Get-InfraService " + r.getName() + " and Get-InfraEvent " + r.getName() + "."),
                        svc != null ? List.of((blocked ? "Run the maintenance action that clears the cause, then " : "") + "start " + svc.getDisplayName() + " in Network Administration > Infrastructure.")
                                : List.of("Power " + r.getName() + " on (File Server Manager or Network Administration)."),
                        List.of("Get-InfraService " + r.getName(), "Get-InfraEvent " + r.getName()),
                        List.of("Monitoring shows " + r.getName() + " Up.", resolveStep)).kb("File server unreachable: work out from the server");
            }
            default -> {
                return null;
            }
        }
    }
}
