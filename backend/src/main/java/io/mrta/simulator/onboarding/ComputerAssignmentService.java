package io.mrta.simulator.onboarding;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.AssetMaintenanceEvent;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimRole;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Port of computerAssignmentService.ts: workstation naming (one LT/DT counter), spare eligibility, reservations (a
 * conditional claim on the reservation token, 30-minute expiry) and the final assignment, plus idGenerator.nextAssetTag.
 */
@Service
@Transactional
public class ComputerAssignmentService {

    public record Kind(String category, String deviceType, String code, String label) {
    }

    public static final Map<String, Kind> COMPUTER_KINDS = Map.of("LAPTOP", new Kind("LAPTOP", "WINDOWS_LAPTOP", "LT", "laptop"), "DESKTOP",
            new Kind("DESKTOP", "WINDOWS_DESKTOP", "DT", "desktop"));
    public static final long RESERVATION_TTL_MS = 30 * 60_000;
    static final Map<String, Integer> CONDITION_RANK = Map.of("Excellent", 0, "Good", 1, "Fair", 2);
    static final List<String> OPEN_WORK_ORDER_STATUSES = List.of("AWAITING_DIAGNOSIS", "AWAITING_PARTS", "READY_FOR_REPAIR", "IN_REPAIR", "TESTING");
    private static final Pattern WORKSTATION_NAME = Pattern.compile("^(.*?)(LT|DT)(\\d+)$");
    private static final Pattern HOSTNAME = Pattern.compile("^[A-Z0-9-]{3,15}$");

    private final Db db;
    private final DeviceOps ops;
    private final DeviceService devices;
    private final SimAuditService audit;

    public ComputerAssignmentService(Db db, DeviceOps ops, DeviceService devices, SimAuditService audit) {
        this.db = db;
        this.ops = ops;
        this.devices = devices;
        this.audit = audit;
    }

    /** AssignmentError: the computers route answers it with 409. */
    public static ApiException assignmentError(String message) {
        return new ApiException(org.springframework.http.HttpStatus.CONFLICT, "assignment", message);
    }

    public static String kindForCategory(String category) {
        return "LAPTOP".equals(category) ? "LAPTOP" : "DESKTOP".equals(category) ? "DESKTOP" : null;
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    // ── naming ──

    record Convention(String prefix, int width, Set<String> prefixes) {
    }

    static Convention namingConvention(List<String> hostnames, Org org) {
        Set<String> prefixes = new HashSet<>();
        for (String p : org.allHostnamePrefixes()) prefixes.add((p + "-").toUpperCase(Locale.ROOT));
        Map<Integer, Integer> widths = new LinkedHashMap<>();
        for (String h : hostnames) {
            Matcher m = WORKSTATION_NAME.matcher(h);
            if (!m.find() || !prefixes.contains(m.group(1).toUpperCase(Locale.ROOT))) continue;
            widths.merge(m.group(3).length(), 1, Integer::sum);
        }
        int width = widths.entrySet().stream().sorted((a, b) -> b.getValue() - a.getValue()).map(Map.Entry::getKey).findFirst().orElse(4);
        return new Convention(org.o().hostnamePrefix() + "-", width, prefixes);
    }

    /** The next free name for kind given every taken name (one counter shared by laptops and desktops). */
    static String nextNameFrom(String kind, List<String> taken, Org org) {
        List<String> names = taken.stream().map(n -> n.toUpperCase(Locale.ROOT)).toList();
        Convention c = namingConvention(names, org);
        Set<String> used = new HashSet<>(names);
        long max = 0;
        for (String h : names) {
            Matcher m = WORKSTATION_NAME.matcher(h);
            if (m.find() && c.prefixes().contains(m.group(1))) max = Math.max(max, Long.parseLong(m.group(3)));
        }
        for (long n = max + 1;; n++) {
            String digits = String.valueOf(n);
            String name = c.prefix() + COMPUTER_KINDS.get(kind).code() + "0".repeat(Math.max(0, c.width() - digits.length())) + digits;
            if (!used.contains(name)) return name;
        }
    }

    private List<String> takenNames(Instant now, String exceptToken) {
        List<String> out = new ArrayList<>(db.list("select d.hostname from Device d where d.environmentId = :env order by d.id", String.class));
        String q = "select a.reservedHostname from Asset a where a.environmentId = :env and a.reservationToken is not null and a.reservationExpiresAt > :now"
                + " and a.reservedHostname is not null" + (exceptToken != null ? " and a.reservationToken <> :t" : "") + " order by a.id";
        out.addAll(exceptToken != null ? db.list(q, String.class, "now", now, "t", exceptToken) : db.list(q, String.class, "now", now));
        return out;
    }

    public String nextComputerName(String kind, String exceptToken, Instant now) {
        return nextNameFrom(kind, takenNames(now, exceptToken), ops.org());
    }

    /** Why hostname can't be used for a new computer, or null if it can. */
    public String hostnameProblem(String hostname, String exceptToken, String ownDeviceId, Instant now) {
        String host = hostname.strip().toUpperCase(Locale.ROOT);
        if (!HOSTNAME.matcher(host).matches()) return "Computer name must be 3–15 letters, digits or hyphens.";
        Device device = db.first("from Device d where d.environmentId = :env and d.hostname = :h", Device.class, "h", host).orElse(null);
        if (device != null && !device.getId().equals(ownDeviceId)) return "A device named " + host + " already exists.";
        String q = "from Asset a where a.environmentId = :env and a.reservationToken is not null and a.reservationExpiresAt > :now and a.reservedHostname = :h"
                + (exceptToken != null ? " and a.reservationToken <> :t" : "") + " order by a.id";
        Asset held = (exceptToken != null ? db.first(q, Asset.class, "now", now, "h", host, "t", exceptToken) : db.first(q, Asset.class, "now", now, "h", host)).orElse(null);
        if (held != null) {
            return host + " is reserved by another onboarding in progress (" + held.getAssetTag() + ", " + (held.getReservedByName() != null ? held.getReservedByName() : "another technician") + ").";
        }
        return null;
    }

    /** A free address from the workstation DHCP scope. */
    public String leaseAddress() {
        Set<String> taken = new HashSet<>(db.list("select d.ipAddress from Device d where d.environmentId = :env", String.class));
        for (int third = 0; third < 40; third++) {
            for (int host = 50; host < 250; host++) {
                String ip = "10.20." + third + "." + host;
                if (!taken.contains(ip)) return ip;
            }
        }
        throw ApiException.status(400, "The workstation DHCP scope has no free addresses.");
    }

    /** idGenerator.nextAssetTag: <prefix>-AST-<5 digits>, continuing across former prefixes. */
    public String nextAssetTag() {
        Org org = ops.org();
        List<String> prefixes = org.allHostnamePrefixes().stream().map(p -> p + "-AST-").toList();
        Pattern seq = Pattern.compile("-AST-(\\d+)$");
        long last = 0;
        for (String tag : db.list("select a.assetTag from Asset a where a.environmentId = :env", String.class)) {
            if (prefixes.stream().noneMatch(tag::startsWith)) continue;
            Matcher m = seq.matcher(tag);
            if (m.find()) last = Math.max(last, Long.parseLong(m.group(1)));
        }
        String digits = String.valueOf(last + 1);
        return org.o().hostnamePrefix() + "-AST-" + "0".repeat(Math.max(0, 5 - digits.length())) + digits;
    }

    // ── eligibility ──

    /** Why this asset can't be handed to a new hire (null = eligible). Reservation is checked separately. */
    public String ineligibility(Asset a, String kind) {
        Kind k = COMPUTER_KINDS.get(kind);
        if (!k.category().equals(a.getCategory())) return a.getAssetTag() + " is a " + a.getCategory().toLowerCase(Locale.ROOT) + ", not a " + k.label() + ".";
        if (!"IN_STORAGE".equals(a.getStatus())) {
            return a.getAssetTag() + " isn't an In Storage " + k.label() + ": it is " + a.getStatus().replaceFirst("_", " ").toLowerCase(Locale.ROOT) + ".";
        }
        if (a.getAssignedEmployeeId() != null) return a.getAssetTag() + " is assigned to someone.";
        if (!CONDITION_RANK.containsKey(a.getConditionRating())) return a.getAssetTag() + " is in " + a.getConditionRating() + " condition.";
        if (db.count("select count(w) from RepairWorkOrder w where w.environmentId = :env and w.assetId = :a and w.status in :s", "a", a.getId(), "s",
                OPEN_WORK_ORDER_STATUSES) > 0) {
            return a.getAssetTag() + " has an open repair work order.";
        }
        Device d = a.getDeviceId() == null ? null : db.find(Device.class, a.getDeviceId());
        if (d != null) {
            if (d.isRetired()) return d.getHostname() + " is retired.";
            if (d.getAssignedEmployeeId() != null) return d.getHostname() + " still has a primary user.";
            if (!k.deviceType().equals(d.getDeviceType())) return d.getHostname() + " isn't a " + k.label() + ".";
            if (db.count("select count(c) from DeviceComponent c where c.environmentId = :env and c.deviceId = :d and c.status = 'FAILED'", "d", d.getId()) > 0) {
                return d.getHostname() + " has a failed component.";
            }
            if (db.count("select count(i) from DeviceIssue i where i.environmentId = :env and i.deviceId = :d and i.clearedAt is null", "d", d.getId()) > 0) {
                return d.getHostname() + " has an open hardware issue.";
            }
        }
        return null;
    }

    static final Comparator<Asset> BEST_FIRST = Comparator.<Asset>comparingInt(a -> CONDITION_RANK.getOrDefault(a.getConditionRating(), 9))
            .thenComparing(Asset::getPurchaseDate, Comparator.reverseOrder()).thenComparing(Asset::getAssetTag);

    /** Every eligible, unreserved computer of kind, best first. */
    public List<Asset> eligibleComputers(String kind, Instant now) {
        List<Asset> rows = db.list("from Asset a where a.environmentId = :env and a.category = :c and a.status = 'IN_STORAGE' and a.assignedEmployeeId is null"
                + " and (a.reservationToken is null or a.reservationExpiresAt is null or a.reservationExpiresAt <= :now) order by a.id", Asset.class, "c",
                COMPUTER_KINDS.get(kind).category(), "now", now);
        return rows.stream().filter(a -> ineligibility(a, kind) == null).sorted(BEST_FIRST).toList();
    }

    public Map<String, Integer> availabilitySummary(Instant now) {
        Map<String, Integer> out = new LinkedHashMap<>();
        out.put("LAPTOP", eligibleComputers("LAPTOP", now).size());
        out.put("DESKTOP", eligibleComputers("DESKTOP", now).size());
        return out;
    }

    // ── reservation ──

    public Map<String, Object> shapeReservation(Asset a) {
        Device d = a.getDeviceId() == null ? null : db.find(Device.class, a.getDeviceId());
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("token", a.getReservationToken());
        o.put("kind", kindForCategory(a.getCategory()));
        o.put("assetId", a.getId());
        o.put("assetTag", a.getAssetTag());
        o.put("serialNumber", a.getSerialNumber());
        o.put("manufacturer", a.getManufacturer());
        o.put("model", a.getModel());
        o.put("conditionRating", a.getConditionRating());
        o.put("purchaseDate", iso(a.getPurchaseDate()));
        o.put("warrantyExpiration", iso(a.getWarrantyExpiration()));
        o.put("location", a.getLocation());
        o.put("existingDeviceId", d != null ? d.getId() : null);
        o.put("hostname", d != null ? d.getHostname() : a.getReservedHostname());
        o.put("hostnameFixed", d != null);
        o.put("expiresAt", iso(a.getReservationExpiresAt()));
        return o;
    }

    private void clearReservation(String token) {
        db.update("update Asset a set a.reservationToken = null, a.reservedById = null, a.reservedByName = null, a.reservedAt = null, a.reservationExpiresAt = null,"
                + " a.reservedHostname = null, a.updatedAt = :now where a.environmentId = :env and a.reservationToken = :t", "now", Instant.now(), "t", token);
    }

    private Map<String, Object> claim(Asset asset, String kind, SimActor actor, Instant now) {
        String token = UUID.randomUUID().toString();
        int count = db.update("update Asset a set a.reservationToken = :t, a.reservedById = :by, a.reservedByName = :name, a.reservedAt = :now, a.reservationExpiresAt = :exp,"
                + " a.updatedAt = :now where a.environmentId = :env and a.id = :id and a.status = 'IN_STORAGE' and a.assignedEmployeeId is null"
                + " and (a.reservationToken is null or a.reservationExpiresAt is null or a.reservationExpiresAt <= :now)", "t", token, "by", actor.id(), "name",
                actor.displayName(), "now", now, "exp", now.plusMillis(RESERVATION_TTL_MS), "id", asset.getId());
        if (count == 0) return null;
        db.em().refresh(asset);
        if (asset.getDeviceId() == null) {
            asset.setReservedHostname(nextComputerName(kind, token, now)).setUpdatedAt(Instant.now());
            db.flush();
        }
        return shapeReservation(asset);
    }

    private Asset releaseOwned(String token, SimActor actor) {
        Asset held = db.first("from Asset a where a.environmentId = :env and a.reservationToken = :t", Asset.class, "t", token).orElse(null);
        if (held == null) return null;
        if (!actor.id().equals(held.getReservedById()) && actor.role() != SimRole.ADMIN) throw assignmentError("That reservation belongs to another technician.");
        clearReservation(token);
        db.em().refresh(held);
        return held;
    }

    /** Auto-Assign: reserves the best eligible computer; null when nothing eligible is in storage. */
    public Map<String, Object> reserveNextComputer(String kind, SimActor actor, String releaseToken) {
        Instant now = Instant.now();
        if (releaseToken != null) releaseOwned(releaseToken, actor);
        Map<String, Object> reserved = null;
        for (Asset candidate : eligibleComputers(kind, now)) {
            reserved = claim(candidate, kind, actor, now);
            if (reserved != null) break;
        }
        if (reserved != null) {
            audit.log(actor, "RESERVE_COMPUTER", "Asset", (String) reserved.get("assetId"), reserved.get("assetTag") + " (" + reserved.get("manufacturer") + " "
                    + reserved.get("model") + ") reserved for onboarding as " + reserved.get("hostname"));
        }
        return reserved;
    }

    public Map<String, Object> reserveSpecificComputer(String assetId, SimActor actor, String releaseToken) {
        Instant now = Instant.now();
        if (releaseToken != null) releaseOwned(releaseToken, actor);
        Asset asset = assetId == null ? null : db.find(Asset.class, assetId);
        if (asset == null) throw assignmentError("That computer no longer exists.");
        String kind = kindForCategory(asset.getCategory());
        if (kind == null) throw assignmentError(asset.getAssetTag() + " isn't a laptop or desktop.");
        String problem = ineligibility(asset, kind);
        if (problem != null) throw assignmentError(problem);
        Map<String, Object> r = claim(asset, kind, actor, now);
        if (r == null) throw assignmentError(asset.getAssetTag() + " is already reserved by another onboarding in progress.");
        audit.log(actor, "RESERVE_COMPUTER", "Asset", (String) r.get("assetId"), r.get("assetTag") + " reserved for onboarding as " + r.get("hostname"));
        return r;
    }

    /** Cancel: returns the computer to the pool. Idempotent. */
    public boolean releaseReservation(String token, SimActor actor, String reason) {
        Asset held = releaseOwned(token, actor);
        if (held != null) audit.log(actor, "RELEASE_COMPUTER", "Asset", held.getId(), held.getAssetTag() + ": reservation released (" + reason + ")");
        return held != null;
    }

    public Map<String, Object> getReservation(String token, Instant now) {
        return db.first("from Asset a where a.environmentId = :env and a.reservationToken = :t and a.reservationExpiresAt > :now order by a.id", Asset.class, "t", token, "now", now)
                .map(this::shapeReservation).orElse(null);
    }

    /** Autofill Next Available Name; with a reservation for a spare without a device, the name is held on it. */
    public Map<String, Object> autofillComputerName(String kind, SimActor actor, String token) {
        Instant now = Instant.now();
        Asset held = token == null ? null
                : db.first("from Asset a where a.environmentId = :env and a.reservationToken = :t and a.reservationExpiresAt > :now order by a.id", Asset.class, "t", token, "now", now)
                        .orElse(null);
        Map<String, Object> out = new LinkedHashMap<>();
        Device heldDevice = held == null || held.getDeviceId() == null ? null : db.find(Device.class, held.getDeviceId());
        if (heldDevice != null) {
            out.put("hostname", heldDevice.getHostname());
            out.put("held", false);
            out.put("note", held.getAssetTag() + " already has the computer object " + heldDevice.getHostname() + "; existing devices keep their name.");
            return out;
        }
        String hostname = nextComputerName(kind, token, now);
        if (held != null && actor.id().equals(held.getReservedById())) {
            held.setReservedHostname(hostname).setUpdatedAt(Instant.now());
            out.put("hostname", hostname);
            out.put("held", true);
            out.put("note", hostname + " is held for " + held.getAssetTag() + " until onboarding completes or is cancelled.");
            return out;
        }
        out.put("hostname", hostname);
        out.put("held", false);
        out.put("note", "Not held yet: auto-assign a computer to hold this name.");
        return out;
    }

    // ── final assignment ──

    public record Assigned(String assetId, String assetTag, String serialNumber, String model, String kind, String deviceId, String hostname, boolean reusedDevice) {
    }

    /** Consumes the reservation and hands the computer to the employee (caller's transaction). */
    public Assigned assignReservedComputer(String token, String employeeId, String hostnameIn, String organizationalUnitId, boolean enroll, SimActor actor) {
        Instant now = Instant.now();
        Asset asset = db.first("from Asset a where a.environmentId = :env and a.reservationToken = :t order by a.id", Asset.class, "t", token).orElse(null);
        if (asset == null) throw assignmentError("The computer reservation no longer exists — auto-assign a computer again.");
        if (asset.getReservationExpiresAt() == null || !asset.getReservationExpiresAt().isAfter(now)) {
            throw assignmentError("The reservation for " + asset.getAssetTag() + " expired — auto-assign a computer again.");
        }
        String kind = kindForCategory(asset.getCategory());
        String problem = ineligibility(asset, kind);
        if (problem != null) throw assignmentError(problem);
        Employee employee = db.find(Employee.class, employeeId);
        if (employee == null) throw assignmentError("No Employee found");
        Device existing = asset.getDeviceId() == null ? null : db.find(Device.class, asset.getDeviceId());
        String deviceId = existing != null ? existing.getId() : null;
        String hostname = existing != null ? existing.getHostname() : hostnameIn.strip().toUpperCase(Locale.ROOT);
        if (existing == null) {
            String issue = hostnameProblem(hostname, token, null, now);
            if (issue != null) throw assignmentError(issue);
        }
        int count = db.update("update Asset a set a.status = 'IN_USE', a.assignedEmployeeId = :e, a.reservationToken = null, a.reservedById = null, a.reservedByName = null,"
                + " a.reservedAt = null, a.reservationExpiresAt = null, a.reservedHostname = null, a.updatedAt = :now where a.environmentId = :env and a.id = :id"
                + " and a.reservationToken = :t and a.status = 'IN_STORAGE' and a.assignedEmployeeId is null", "e", employee.getId(), "now", now, "id", asset.getId(), "t", token);
        if (count == 0) throw assignmentError(asset.getAssetTag() + " was taken by another workflow.");
        db.em().refresh(asset);
        if (enroll) {
            if (existing != null) {
                existing.setAssignedEmployeeId(employee.getId()).setOrganizationalUnitId(organizationalUnitId).setDomainJoined(true).setIntuneEnrolled(true)
                        .setEntraDeviceEnabled(true).setEnrollmentDate(now).setLastCheckIn(now).setUpdatedAt(now);
            } else {
                Device device = devices.insertManagedDevice(hostname, COMPUTER_KINDS.get(kind).deviceType(), organizationalUnitId, employee.getId(), leaseAddress());
                device.setIntuneEnrolled(true).setDomainJoined(true).setEncryptionEnabled(true).setEntraDeviceEnabled(true).setStorageGB(512).setRamGB(16).setUpdatedAt(Instant.now());
                asset.setDeviceId(device.getId()).setUpdatedAt(Instant.now());
                deviceId = device.getId();
            }
        } else if (existing != null) {
            hostname = existing.getHostname();
        }
        db.persist(new AssetMaintenanceEvent(Db.env(), Ids.newId()).setAssetId(asset.getId()).setEventType("Check-out")
                .setNotes("Onboarding: checked out to " + employee.getDisplayName() + " (" + employee.getEmployeeNumber() + ")" + (enroll ? " as " + hostname : "") + ". Serial "
                        + asset.getSerialNumber() + ".")
                .setPerformedBy(actor.displayName()));
        audit.log(actor, "ASSET_CHECK_OUT", "Asset", asset.getId(), asset.getAssetTag() + " (" + asset.getSerialNumber() + ") checked out to " + employee.getDisplayName()
                + " during onboarding", true, employee.getId());
        if (enroll && deviceId != null) {
            audit.log(actor, "ASSIGN_COMPUTER", "Device", deviceId, hostname + " (" + asset.getAssetTag() + ") " + (existing != null ? "reassigned" : "created")
                    + ": domain-joined, Intune-enrolled, primary user " + employee.getDisplayName(), true, employee.getId());
        }
        db.flush();
        return new Assigned(asset.getId(), asset.getAssetTag(), asset.getSerialNumber(), asset.getManufacturer() + " " + asset.getModel(), kind, deviceId, hostname, existing != null);
    }

}
