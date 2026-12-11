package io.mrta.simulator.shares;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DriveMapping;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.ShareItem;
import io.mrta.simulator.shares.FileServerService.FsClient;
import io.mrta.simulator.shares.ShareAccessService.EffectiveAccess;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** Port of driveMapService.ts: GPO drive maps (applied at sign-in/gpupdate) and the user's own mappings. */
@Service
@Transactional(noRollbackFor = {FsError.class, DriveError.class, io.mrta.simulator.common.api.ApiException.class})
public class DriveMapService {

    public record GpoDriveMap(String letter, String path, String gpo, String group) {
    }

    public record DriveStatus(String letter, String uncPath, String source, String gpo, boolean persistent, String credentialUser, String status, String error,
            String detail, String shareId, String shareName, String access, String accessLabel) {
    }

    public record Probe(boolean ok, FileShare share, String error, String detail, String level) {
    }

    public record AppliedPolicy(List<GpoDriveMap> drives, List<GpoDriveMap> added, List<GpoDriveMap> removed) {
    }

    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final Pattern LETTER = Pattern.compile("^([A-Za-z]):?\\\\?$");
    private static final Set<String> LOCAL_LETTERS = Set.of("A:", "B:", "C:", "D:");

    private final Db db;
    private final FileServerService files;
    private final ShareAccessService access;
    private final SimAuditService audit;

    public DriveMapService(Db db, FileServerService files, ShareAccessService access, SimAuditService audit) {
        this.db = db;
        this.files = files;
        this.access = access;
        this.audit = audit;
    }

    public static String normalizeLetter(String raw) {
        Matcher m = LETTER.matcher(raw.strip());
        return m.matches() ? m.group(1).toUpperCase(Locale.ROOT) + ":" : null;
    }

    private List<String> ouChain(String ouId) {
        List<String> out = new ArrayList<>();
        String id = ouId;
        for (int depth = 0; id != null && depth < 10; depth++) {
            OrganizationalUnit ou = db.find(OrganizationalUnit.class, id);
            if (ou == null) break;
            out.add(ou.getId());
            id = ou.getParentId();
        }
        return out;
    }

    /** Drive maps current Group Policy would give this user (not what is applied yet). */
    public List<GpoDriveMap> policyDriveMapsFor(String employeeId) {
        Employee e = db.find(Employee.class, employeeId);
        if (e == null) return List.of();
        Set<String> groups = access.effectiveGroupIds(employeeId);
        Set<String> groupNames = groups.isEmpty() ? Set.of()
                : db.list("select g.name from SecurityGroup g where g.environmentId = :env and g.id in :ids", String.class, "ids", groups).stream()
                        .map(n -> n.toLowerCase(Locale.ROOT)).collect(Collectors.toSet());
        List<GpoDriveMap> out = new ArrayList<>();
        for (String ouId : ouChain(e.getOrganizationalUnitId())) {
            List<GroupPolicyObject> gpos = db.list("""
                    select g from GPOLink l join GroupPolicyObject g on g.environmentId = l.environmentId and g.id = l.gpoId
                    where l.environmentId = :env and l.ouId = :ou order by g.name, l.id""", GroupPolicyObject.class, "ou", ouId);
            for (GroupPolicyObject gpo : gpos) {
                JsonNode settings;
                try {
                    settings = JSON.readTree(gpo.getSettingsJson() == null || gpo.getSettingsJson().isEmpty() ? "{}" : gpo.getSettingsJson());
                } catch (RuntimeException ex) {
                    continue;
                }
                for (JsonNode d : settings.path("drives")) {
                    String letter = d.path("letter").isString() ? normalizeLetter(d.path("letter").asString()) : null;
                    String path = d.path("path").asString("");
                    if (letter == null || path.isEmpty() || out.stream().anyMatch(x -> x.letter().equals(letter))) continue;
                    String group = d.hasNonNull("group") && !d.path("group").asString("").isEmpty() ? d.path("group").asString() : null;
                    if (group != null && !groupNames.contains(group.toLowerCase(Locale.ROOT))) continue;
                    out.add(new GpoDriveMap(letter, path, gpo.getName(), d.hasNonNull("group") ? d.path("group").asString() : null));
                }
            }
        }
        return out;
    }

    private static String key(GpoDriveMap d) {
        return d.letter() + "=" + d.path().toLowerCase(Locale.ROOT);
    }

    /** gpupdate / sign-in: applies current policy to the user and records it. */
    public AppliedPolicy applyUserPolicy(String employeeId, Instant now) {
        List<GpoDriveMap> before = appliedSnapshot(employeeId);
        List<GpoDriveMap> drives = policyDriveMapsFor(employeeId);
        Employee e = db.require(Employee.class, employeeId, "Employee");
        e.setGpoDrivesJson(JSON.writeValueAsString(drives)).setGpoAppliedAt(now);
        List<GpoDriveMap> b = before == null ? List.of() : before;
        return new AppliedPolicy(drives, drives.stream().filter(d -> b.stream().noneMatch(x -> key(x).equals(key(d)))).toList(),
                b.stream().filter(x -> drives.stream().noneMatch(d -> key(x).equals(key(d)))).toList());
    }

    private static boolean sameMap(GpoDriveMap a, GpoDriveMap b) {
        return a.letter().equals(b.letter()) && a.path().equalsIgnoreCase(b.path()) && Objects.equals(a.gpo(), b.gpo()) && Objects.equals(a.group(), b.group());
    }

    /**
     * Re-applies policy for a user whose applied drive maps no longer match current policy (a session reset repaired a
     * GPO, a link or a group after this user's last refresh). A snapshot that still matches is left alone, applied time
     * included; returns whether it changed.
     */
    public boolean refreshIfStale(String employeeId, Instant now) {
        List<GpoDriveMap> applied = appliedSnapshot(employeeId);
        if (applied == null) return false; // never applied: policy is evaluated on first read anyway
        List<GpoDriveMap> policy = policyDriveMapsFor(employeeId);
        boolean same = applied.size() == policy.size();
        for (int i = 0; same && i < policy.size(); i++) same = sameMap(applied.get(i), policy.get(i));
        if (same) return false;
        db.require(Employee.class, employeeId, "Employee").setGpoDrivesJson(JSON.writeValueAsString(policy)).setGpoAppliedAt(now);
        return true;
    }

    private List<GpoDriveMap> appliedSnapshot(String employeeId) {
        Employee e = db.find(Employee.class, employeeId);
        if (e == null || e.getGpoDrivesJson() == null || e.getGpoDrivesJson().isEmpty()) return null;
        try {
            return JSON.readValue(e.getGpoDrivesJson(), new TypeReference<List<GpoDriveMap>>() {});
        } catch (RuntimeException ex) {
            return null;
        }
    }

    public List<GpoDriveMap> appliedGpoDrives(String employeeId) {
        List<GpoDriveMap> s = appliedSnapshot(employeeId);
        return s != null ? s : applyUserPolicy(employeeId, Instant.now()).drives();
    }

    /** Live status of one path as an identity, from a computer. */
    public Probe probePath(String path, String identityId, String deviceId) {
        try {
            FileServerService.Connection c = files.connect(path, new FsClient(identityId, "", deviceId));
            List<String> folderIds = new ArrayList<>();
            String parentId = null;
            for (String part : c.unc().parts()) {
                ShareItem hit = files.children(c.share().getId(), parentId).stream().filter(k -> k.isIsFolder() && k.getName().equalsIgnoreCase(part)).findFirst().orElse(null);
                if (hit == null) {
                    return new Probe(false, c.share(), "The network path was not found.", String.join("\\", c.unc().parts()) + " doesn't exist in " + c.share().getName() + ".", "NONE");
                }
                folderIds.add(hit.getId());
                parentId = hit.getId();
            }
            if (identityId == null) return new Probe(true, c.share(), null, null, "FULL_CONTROL");
            EffectiveAccess a = access.effectiveAccessAt(identityId, c.share().getId(), folderIds, null);
            if ("NONE".equals(a.level())) {
                return new Probe(false, c.share(), "Access is denied.", !a.deniedBy().isEmpty()
                        ? "Denied by " + a.deniedBy().stream().map(ShareAccessService.Denied::group).collect(Collectors.joining(", ")) + "."
                        : "No permission (share " + ShareAccessService.ACCESS_LABEL.get(a.shareLevel()) + ", NTFS " + ShareAccessService.ACCESS_LABEL.get(a.ntfsLevel()) + ").", a.level());
            }
            return new Probe(true, c.share(), null, null, a.level());
        } catch (FsError e) {
            return new Probe(false, null, e.getMessage(), e.detail(), "NONE");
        }
    }

    /** The user's assigned, non-retired Windows computer (first by hostname). */
    public Device primaryDeviceFor(String employeeId) {
        return db.first("select d from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false"
                + " and d.deviceType in ('WINDOWS_LAPTOP', 'WINDOWS_DESKTOP') order by d.hostname, d.id", Device.class, "e", employeeId).orElse(null);
    }

    public List<DriveStatus> drivesFor(String employeeId, String deviceId, boolean markDisconnected) {
        List<GpoDriveMap> gpo = appliedGpoDrives(employeeId);
        List<DriveMapping> mine = db.list("select m from DriveMapping m where m.environmentId = :env and m.employeeId = :e order by m.letter, m.id", DriveMapping.class, "e", employeeId);
        List<DriveStatus> out = new ArrayList<>();
        for (GpoDriveMap g : gpo) {
            Probe p = probePath(g.path(), employeeId, deviceId);
            out.add(new DriveStatus(g.letter(), g.path(), "GPO", g.gpo(), true, null, p.ok() ? "OK" : "UNAVAILABLE", p.error(), p.detail(),
                    p.share() == null ? null : p.share().getId(), p.share() == null ? null : p.share().getName(), p.level(), ShareAccessService.ACCESS_LABEL.get(p.level())));
        }
        for (DriveMapping m : mine) {
            if (out.stream().anyMatch(d -> d.letter().equals(m.getLetter()))) continue;
            String identity = m.getCredentialEmployeeId() != null ? m.getCredentialEmployeeId() : employeeId;
            Employee cred = m.getCredentialEmployeeId() == null ? null : db.find(Employee.class, m.getCredentialEmployeeId());
            Probe p = m.getCredentialEmployeeId() != null && (cred == null || cred.getDeletedAt() != null || !cred.isAdEnabled())
                    ? new Probe(false, null, "The referenced account is currently disabled and may not be logged on to.",
                            "The drive was mapped with saved credentials for " + (cred != null ? cred.getUsername() : "a deleted account")
                                    + ", which is disabled. Remove the mapping and map it again as the user.", "NONE")
                    : probePath(m.getUncPath(), identity, deviceId);
            boolean disconnected = m.isDisconnected();
            if (!p.ok() && !disconnected && markDisconnected && (p.error() == null || !p.error().contains("Access is denied"))) {
                m.setDisconnected(true);
                disconnected = true;
            }
            out.add(new DriveStatus(m.getLetter(), m.getUncPath(), "USER", null, m.isPersistent(),
                    m.getCredentialEmployeeId() != null ? (cred != null ? cred.getUsername() : "(deleted account)") : null,
                    disconnected ? "DISCONNECTED" : p.ok() ? "OK" : "UNAVAILABLE",
                    disconnected ? (p.ok() ? "This network connection is disconnected. Open the drive (or reconnect it) to restore it." : (p.error() != null ? p.error() : "Disconnected")) : p.error(),
                    disconnected && p.ok() ? "The mapping was marked disconnected when the path failed earlier; the path works now." : p.detail(),
                    p.share() == null ? null : p.share().getId(), p.share() == null ? null : p.share().getName(), p.level(), ShareAccessService.ACCESS_LABEL.get(p.level())));
        }
        out.sort(Comparator.comparing(DriveStatus::letter));
        return out;
    }

    private Employee resolveCredential(String username) {
        if (username == null || username.isEmpty()) return null;
        String u = username.replaceAll("^.*\\\\", "").replaceAll("@.*$", "");
        Employee e = db.first("select e from Employee e where e.environmentId = :env and e.username = :u and e.deletedAt is null order by e.id", Employee.class, "u", u).orElse(null);
        if (e == null) throw new DriveError("The user name or password is incorrect.", 1326);
        if (!e.isAdEnabled()) throw new DriveError("The referenced account is currently disabled and may not be logged on to.", 1331);
        return e;
    }

    public DriveMapping mapDrive(String employeeId, String deviceId, String rawLetter, String uncPath, Boolean persistent, String credentialUsername, SimActor actor) {
        String letter = normalizeLetter(rawLetter);
        if (letter == null) throw new DriveError("\"" + rawLetter + "\" isn't a drive letter.", 87);
        if (FileServerService.parseUnc(uncPath) == null) throw new DriveError("The network path was not found.", 53, "\"" + uncPath + "\" isn't a \\\\server\\share path.");
        if (LOCAL_LETTERS.contains(letter)) throw new DriveError("The local device name is already in use.", 85, letter + " is a local drive.");
        List<DriveStatus> existing = drivesFor(employeeId, deviceId, false);
        DriveStatus taken = existing.stream().filter(d -> d.letter().equals(letter)).findFirst().orElse(null);
        if (taken != null) {
            throw new DriveError("The local device name is already in use.", 85, letter + " is already mapped" + ("GPO".equals(taken.source()) ? " by Group Policy" : "")
                    + ". Delete it first (net use " + letter + " /delete).");
        }
        Employee cred = resolveCredential(credentialUsername);
        Probe p = probePath(uncPath, cred != null ? cred.getId() : employeeId, deviceId);
        if (!p.ok()) {
            String err = p.error() != null ? p.error() : "The network path was not found.";
            throw new DriveError(err, "Access is denied.".equals(p.error()) ? 5 : p.error() != null && p.error().contains("name cannot") ? 67 : 53, p.detail());
        }
        Instant now = Instant.now();
        DriveMapping mapping = db.persist(new DriveMapping(Db.env(), Ids.newId()).setEmployeeId(employeeId).setLetter(letter).setUncPath(uncPath)
                .setPersistent(persistent == null || persistent).setCredentialEmployeeId(cred == null ? null : cred.getId()).setCreatedAt(now).setUpdatedAt(now));
        Employee who = db.find(Employee.class, employeeId);
        audit.related(actor, "DRIVE_MAP", "Employee", employeeId, deviceId, (who == null ? "undefined" : who.getUsername()) + ": mapped " + letter + " to " + uncPath
                + (mapping.isPersistent() ? " (persistent)" : "") + (cred != null ? " as " + cred.getUsername() : ""));
        return mapping;
    }

    public String unmapDrive(String employeeId, String rawLetter, SimActor actor, String deviceId) {
        String letter = normalizeLetter(rawLetter);
        if (letter == null) throw new DriveError("\"" + rawLetter + "\" isn't a drive letter.", 87);
        DriveMapping mine = db.first("select m from DriveMapping m where m.environmentId = :env and m.employeeId = :e and m.letter = :l", DriveMapping.class,
                "e", employeeId, "l", letter).orElse(null);
        String what;
        if (mine != null) {
            db.remove(mine);
            what = letter + " (" + mine.getUncPath() + ")";
        } else {
            List<GpoDriveMap> snap = appliedGpoDrives(employeeId);
            GpoDriveMap g = snap.stream().filter(d -> d.letter().equals(letter)).findFirst().orElse(null);
            if (g == null) throw new DriveError("The network connection could not be found.", 2250);
            db.require(Employee.class, employeeId, "Employee").setGpoDrivesJson(JSON.writeValueAsString(snap.stream().filter(d -> !d.letter().equals(letter)).toList()));
            what = letter + " (" + g.path() + ", from " + g.gpo() + " — returns at the next policy refresh)";
        }
        Employee who = db.find(Employee.class, employeeId);
        audit.related(actor, "DRIVE_UNMAP", "Employee", employeeId, deviceId, (who == null ? "undefined" : who.getUsername()) + ": deleted " + what);
        return what;
    }

    public record Reconnect(boolean reconnected, String error, String detail) {
    }

    public Reconnect reconnectDrive(String employeeId, String deviceId, String rawLetter, SimActor actor) {
        String letter = normalizeLetter(rawLetter);
        DriveMapping mine = letter == null ? null : db.first("select m from DriveMapping m where m.environmentId = :env and m.employeeId = :e and m.letter = :l",
                DriveMapping.class, "e", employeeId, "l", letter).orElse(null);
        if (mine == null || !mine.isDisconnected()) return new Reconnect(false, null, null);
        Probe p = probePath(mine.getUncPath(), mine.getCredentialEmployeeId() != null ? mine.getCredentialEmployeeId() : employeeId, deviceId);
        if (!p.ok()) return new Reconnect(false, p.error(), p.detail());
        mine.setDisconnected(false);
        if (actor != null) audit.related(actor, "DRIVE_RECONNECT", "Employee", employeeId, deviceId, "Reconnected " + letter + " (" + mine.getUncPath() + ")");
        return new Reconnect(true, null, null);
    }

    /** Sign-in after a restart: non-persistent mappings are gone and Group Policy applies again. */
    public AppliedPolicy signInUser(String employeeId) {
        db.update("delete from DriveMapping m where m.environmentId = :env and m.employeeId = :e and m.persistent = false", "e", employeeId);
        return applyUserPolicy(employeeId, Instant.now());
    }

    /** "S:\folder" → the UNC path behind the user's drive. */
    public String resolveDrivePath(String employeeId, String deviceId, String path) {
        Matcher m = Pattern.compile("^([A-Za-z]):\\\\?(.*)$", Pattern.DOTALL).matcher(path.strip());
        if (!m.matches()) return path;
        String letter = m.group(1).toUpperCase(Locale.ROOT) + ":";
        DriveStatus d = drivesFor(employeeId, deviceId, false).stream().filter(x -> x.letter().equals(letter)).findFirst().orElse(null);
        if (d == null) throw new DriveError(letter + "\\ is not accessible. The system cannot find the drive specified.", 15);
        String rest = m.group(2).replaceAll("\\\\+$", "");
        return rest.isEmpty() ? d.uncPath() : d.uncPath().replaceAll("\\\\+$", "") + "\\" + rest;
    }


}
