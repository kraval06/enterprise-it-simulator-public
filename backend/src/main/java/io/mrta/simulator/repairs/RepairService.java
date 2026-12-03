package io.mrta.simulator.repairs;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.HardwareCatalog;
import io.mrta.simulator.devices.HardwareService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.AssetMaintenanceEvent;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceComponent;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.HardwareDiagnosticRun;
import io.mrta.simulator.domain.model.PartReservation;
import io.mrta.simulator.domain.model.RepairWorkOrder;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.SparePart;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of hardwareService.ts work orders and spare parts. Replacement happens only through an on-site work order, and a
 * work order completes only after post-repair diagnostics pass on the repaired state. Legacy service errors are 400s.
 */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class RepairService {

    static final long PARTS_LEAD_MS = 90_000;
    static final List<String> FINISHED = List.of("COMPLETED", "CANCELLED");
    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("h:mm:ss a", Locale.US);

    private final Db db;
    private final DeviceOps ops;
    private final HardwareService hardware;
    private final SimAuditService audit;
    private final ApiJson json;

    public RepairService(Db db, DeviceOps ops, HardwareService hardware, SimAuditService audit, ApiJson json) {
        this.db = db;
        this.ops = ops;
        this.hardware = hardware;
        this.audit = audit;
        this.json = json;
    }

    private static ApiException bad(String message) {
        return ApiException.status(400, message);
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    private static String time(Instant t) {
        return TIME.format(t.atZone(LegacyFormat.zone()));
    }

    private RepairWorkOrder wo(String id) {
        RepairWorkOrder wo = id == null ? null : db.find(RepairWorkOrder.class, id);
        if (wo == null) throw ApiException.status(404, "Work order not found.");
        return wo;
    }

    private void woAudit(SimActor actor, RepairWorkOrder wo, String details, boolean success) {
        audit.log(actor, "REPAIR_WORK_ORDER", "RepairWorkOrder", wo.getId(), wo.getNumber() + ": " + details, success, null);
    }

    private Asset assetFor(String deviceId) {
        return db.first("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", deviceId).orElse(null);
    }

    private String nextWorkOrderNumber() {
        String latest = db.top(1, "select w.number from RepairWorkOrder w where w.environmentId = :env order by w.number desc", String.class).stream().findFirst().orElse(null);
        int n = (latest != null ? Integer.parseInt(latest.substring(2)) : 1000) + 1;
        return "WO" + String.format("%07d", n);
    }

    public record NewWorkOrder(String deviceId, String ticketId, String componentKind, String repairType, String faultDescription) {
    }

    public RepairWorkOrder createWorkOrder(NewWorkOrder in, SimActor actor) {
        Device device = db.find(Device.class, in.deviceId());
        if (device == null) throw bad("No Device found");
        hardware.ensureHardware(in.deviceId());
        Asset asset = assetFor(device.getId());
        DeviceComponent component = db.first("from DeviceComponent c where c.environmentId = :env and c.deviceId = :d and c.kind = :k", DeviceComponent.class, "d",
                in.deviceId(), "k", in.componentKind()).orElse(null);
        if (component == null) throw bad(device.getHostname() + " doesn't have a " + in.componentKind().toLowerCase(Locale.ROOT).replace("_", " ") + ".");
        if (in.faultDescription().strip().isEmpty()) throw bad("Describe the fault.");
        RepairWorkOrder open = db.first("from RepairWorkOrder w where w.environmentId = :env and w.deviceId = :d and w.componentKind = :k and w.status not in :f order by w.id",
                RepairWorkOrder.class, "d", in.deviceId(), "k", in.componentKind(), "f", FINISHED).orElse(null);
        if (open != null) throw bad(open.getNumber() + " is already open for this " + hardware.label(in.componentKind()).toLowerCase(Locale.ROOT) + ".");
        Ticket ticket = in.ticketId() != null ? db.find(Ticket.class, in.ticketId()) : null;
        SimulationSession session = db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.id", SimulationSession.class)
                .orElse(null);
        String sessionId = ticket != null && ticket.getSessionId() != null ? ticket.getSessionId() : session != null ? session.getId() : null;
        RepairWorkOrder wo = db.persist(new RepairWorkOrder(Db.env(), Ids.newId()).setNumber(nextWorkOrderNumber()).setDeviceId(device.getId())
                .setAssetId(asset != null ? asset.getId() : null).setEmployeeId(device.getAssignedEmployeeId()).setTicketId(in.ticketId()).setSessionId(sessionId)
                .setComponentId(component.getId()).setComponentKind(component.getKind()).setRepairType(in.repairType()).setFaultDescription(in.faultDescription().strip())
                .setAssignedTechnician(actor.displayName()));
        if (in.ticketId() != null) {
            db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(in.ticketId()).setActor(actor.displayName()).setAction("WORK_ORDER_CREATED")
                    .setDetails(wo.getNumber() + " opened for " + component.getName()));
        }
        woAudit(actor, wo, "opened for " + device.getHostname() + " " + component.getName(), true);
        db.flush();
        return wo;
    }

    /** Records findings from a diagnostics run on this computer; the work order then needs a part. */
    public RepairWorkOrder recordDiagnosis(String id, String findings, SimActor actor) {
        RepairWorkOrder wo = wo(id);
        if (!"AWAITING_DIAGNOSIS".equals(wo.getStatus())) throw bad("This work order has already been diagnosed.");
        boolean recent = !db.top(1, "from HardwareDiagnosticRun r where r.environmentId = :env and r.deviceId = :d and r.createdAt >= :since order by r.createdAt desc, r.id",
                HardwareDiagnosticRun.class, "d", wo.getDeviceId(), "since", Instant.now().minusSeconds(24 * 3600)).isEmpty();
        if (!recent) throw bad("Run hardware diagnostics on this computer first, so the findings come from evidence.");
        String f = findings.strip();
        wo.setDiagnosticFindings(f.isEmpty() ? "See the attached diagnostics run." : f).setStatus("SERVICE".equals(wo.getRepairType()) ? "READY_FOR_REPAIR" : "AWAITING_PARTS");
        woAudit(actor, wo, "diagnosis recorded", true);
        return wo;
    }

    public int receiveDueParts(Instant now) {
        List<SparePart> due = db.list("from SparePart p where p.environmentId = :env and p.expectedAt <= :now order by p.id", SparePart.class, "now", now);
        for (SparePart p : due) p.setQuantity(p.getQuantity() + p.getOnOrderQty()).setOnOrderQty(0).setExpectedAt(null);
        db.flush();
        return due.size();
    }

    public ArrayNode listSpareParts() {
        receiveDueParts(Instant.now());
        ArrayNode out = json.mapper().createArrayNode();
        for (SparePart p : db.list("from SparePart p where p.environmentId = :env order by p.kind, p.partNumber, p.id", SparePart.class)) out.add(partRow(p));
        return out;
    }

    private ObjectNode partRow(SparePart p) {
        ObjectNode o = json.row(p);
        o.put("available", p.getQuantity() - p.getReserved());
        o.put("reservationStatus", p.getReserved() != 0 ? p.getReserved() + " reserved" : "None reserved");
        return o;
    }

    private HardwareCatalog.Fit fit(SparePart p, DeviceComponent c, String assetModel) {
        return HardwareCatalog.partFits(p.getKind(), p.getCompatibleModels(), p.getSpec(), c.getKind(), c.getSpec(), assetModel);
    }

    /** Parts on this work order's menu, each marked with whether it fits. */
    public ArrayNode partsForWorkOrder(String id) {
        RepairWorkOrder wo = wo(id);
        DeviceComponent component = wo.getComponentId() == null ? null : db.find(DeviceComponent.class, wo.getComponentId());
        Asset asset = wo.getAssetId() == null ? null : db.find(Asset.class, wo.getAssetId());
        ArrayNode out = json.mapper().createArrayNode();
        receiveDueParts(Instant.now());
        for (SparePart p : db.list("from SparePart p where p.environmentId = :env and p.kind = :k order by p.kind, p.partNumber, p.id", SparePart.class, "k",
                wo.getComponentKind())) {
            ObjectNode o = partRow(p);
            HardwareCatalog.Fit f = component != null ? fit(p, component, asset != null ? asset.getModel() : null) : new HardwareCatalog.Fit(false, "No component on record.");
            o.put("fits", f.fits());
            o.put("fitReason", f.reason());
            out.add(o);
        }
        return out;
    }

    /** Holds a compatible part. Stock isn't deducted until the part is actually used. */
    public RepairWorkOrder reservePart(String id, String partId, SimActor actor) {
        receiveDueParts(Instant.now());
        RepairWorkOrder wo = wo(id);
        if (!"AWAITING_PARTS".equals(wo.getStatus())) {
            throw bad("AWAITING_DIAGNOSIS".equals(wo.getStatus()) ? "Record the diagnosis first." : "This work order isn't waiting for a part.");
        }
        if (db.count("select count(r) from PartReservation r where r.environmentId = :env and r.workOrderId = :w and r.status = 'RESERVED'", "w", id) > 0) {
            throw bad("A part is already reserved for this work order.");
        }
        SparePart part = partId == null || partId.isEmpty() ? null : db.find(SparePart.class, partId);
        if (part == null) throw bad("No SparePart found");
        DeviceComponent component = wo.getComponentId() == null ? null : db.find(DeviceComponent.class, wo.getComponentId());
        if (component == null) throw bad("This work order has no component on record.");
        Asset asset = wo.getAssetId() == null ? null : db.find(Asset.class, wo.getAssetId());
        HardwareCatalog.Fit f = fit(part, component, asset != null ? asset.getModel() : null);
        if (!f.fits()) throw bad("Incompatible part: " + f.reason());
        int claimed = db.update("update SparePart p set p.reserved = p.reserved + 1 where p.environmentId = :env and p.id = :id and p.reserved < :q", "id", partId, "q",
                part.getQuantity());
        if (claimed == 0) throw bad(part.getPartNumber() + " is out of stock. Order it and the work order stays Awaiting Parts until it arrives.");
        db.em().refresh(part);
        db.persist(new PartReservation(Db.env(), Ids.newId()).setWorkOrderId(id).setPartId(partId));
        wo.setStatus("READY_FOR_REPAIR");
        woAudit(actor, wo, "reserved " + part.getPartNumber(), true);
        return wo;
    }

    public record Ordered(String message, Instant expectedAt) {
    }

    public Ordered orderPart(String partId, SimActor actor) {
        SparePart part = partId == null || partId.isEmpty() ? null : db.find(SparePart.class, partId);
        if (part == null) throw ApiException.status(404, "Spare part not found.");
        if (part.getExpectedAt() != null) return new Ordered(part.getPartNumber() + " is already on order, due " + time(part.getExpectedAt()) + ".", part.getExpectedAt());
        Instant expectedAt = Instant.now().plusMillis(PARTS_LEAD_MS);
        part.setOnOrderQty(2).setExpectedAt(expectedAt);
        audit.log(actor, "PART_ORDERED", "SparePart", partId, part.getPartNumber() + ": 2 ordered");
        return new Ordered("Ordered 2 × " + part.getPartNumber() + ". Expected at " + time(expectedAt) + ".", expectedAt);
    }

    /**
     * The hands-on step. The component is replaced whatever its state, but only replacing the one at fault fixes
     * anything: otherwise the part is used and the fault stays.
     */
    public RepairWorkOrder performOnSiteRepair(String id, SimActor actor) {
        RepairWorkOrder wo = wo(id);
        if (!"READY_FOR_REPAIR".equals(wo.getStatus())) {
            throw bad("AWAITING_PARTS".equals(wo.getStatus()) ? "Reserve a compatible part first."
                    : "AWAITING_DIAGNOSIS".equals(wo.getStatus()) ? "Record the diagnosis first." : "This work order isn't ready for repair.");
        }
        DeviceComponent component = wo.getComponentId() == null ? null : db.find(DeviceComponent.class, wo.getComponentId());
        if (component == null) throw bad("This work order has no component on record.");
        PartReservation reservation = db.first("from PartReservation r where r.environmentId = :env and r.workOrderId = :w and r.status = 'RESERVED' order by r.id",
                PartReservation.class, "w", id).orElse(null);
        boolean replace = "REPLACE".equals(wo.getRepairType());
        if (replace && reservation == null) throw bad("No part is reserved.");
        SparePart part = reservation != null ? db.find(SparePart.class, reservation.getPartId()) : null;
        Device device = ops.device(wo.getDeviceId());
        Instant now = Instant.now();
        boolean wasFaulty = !"OK".equals(component.getStatus());
        ObjectNode metrics = (ObjectNode) json.mapper().readTree(component.getMetricsJson() == null || component.getMetricsJson().isEmpty() ? "{}" : component.getMetricsJson());
        Asset asset = assetFor(wo.getDeviceId());
        JsonNode profile = HardwareCatalog.profileFor(ops.cat(), asset != null ? asset.getModel() : null, device.getDeviceType());
        Map<String, Object> baseline = HardwareCatalog.componentsFor(profile, wo.getDeviceId(), device.getRamGB(), device.getStorageGB()).stream()
                .filter(c -> c.kind().equals(component.getKind())).map(HardwareCatalog.Component::metrics).findFirst().orElse(null);
        wo.setStatus("IN_REPAIR").setStartedAt(wo.getStartedAt() != null ? wo.getStartedAt() : now);
        boolean dust = DeviceOpsBridge.truthy(metrics.get("dustBuildup"));
        if (replace) {
            Map<String, Object> fresh = new LinkedHashMap<>();
            if (baseline != null) fresh.putAll(baseline);
            else metrics.properties().forEach(e -> fresh.put(e.getKey(), e.getValue()));
            if (component.getKind().equals("BATTERY")) {
                fresh.put("healthPercent", 100);
                fresh.put("cycleCount", 0);
                fresh.put("fullChargeWh", baseline != null ? baseline.get("designWh") : metrics.get("designWh"));
                fresh.put("charging", true);
            }
            if (component.getKind().equals("SSD")) fresh.put("healthPercent", 100);
            component.setStatus("OK").setFaultNote(null).setMetricsJson(json.mapper().writeValueAsString(fresh)).setInstalledAt(now)
                    .setReplacements(component.getReplacements() + 1)
                    .setSerialNumber(component.getKind().substring(0, Math.min(3, component.getKind().length())) + Long.toString(now.toEpochMilli(), 36).toUpperCase(Locale.ROOT));
            part.setQuantity(part.getQuantity() - 1).setReserved(part.getReserved() - 1);
            reservation.setStatus("CONSUMED");
        } else if (dust) {
            metrics.put("dustBuildup", false).put("cpuTempC", 52).put("gpuTempC", 50).put("rpm", 2300);
            component.setStatus("OK").setFaultNote(null).setMetricsJson(json.mapper().writeValueAsString(metrics));
        }
        if (component.getKind().equals("SSD")) device.setSystemFilesCorrupt(false).setComponentStoreCorrupt(false).setUpdatedAt(now);
        if (wasFaulty) {
            DeviceDriver row = hardware.linkedDriver(wo.getDeviceId(), component.getKind());
            if (row != null && (replace || dust)) row.setHardwareFailed(false).setUpdatedAt(now);
            if (component.getKind().equals("PSU")) {
                db.update("update DeviceDriver d set d.hardwareFailed = false, d.updatedAt = :now where d.environmentId = :env and d.deviceId = :d and d.deviceClass = 'Net'", "now",
                        now, "d", wo.getDeviceId());
            }
        }
        db.flush();
        ops.refreshConnectivity(wo.getDeviceId());
        wo.setStatus("TESTING").setCost(replace ? part.getUnitCost() : 25).setMisdiagnosed(!wasFaulty);
        ops.event(wo.getDeviceId(), "Information", "On-site service", 1000, wo.getNumber() + ": " + component.getName() + " "
                + (replace ? "replaced with " + part.getPartNumber() : "serviced") + " by " + actor.displayName() + ".");
        woAudit(actor, wo, "on-site " + (replace ? "replacement with " + part.getPartNumber() : "service") + " performed on " + device.getHostname(), true);
        db.flush();
        return wo;
    }

    public record Verified(boolean passed, JsonNode lines, String message) {
    }

    /** Post-repair diagnostics: completes the work order only if the hardware now really passes. */
    public Verified verifyRepair(String id, SimActor actor) {
        RepairWorkOrder wo = wo(id);
        if (!"TESTING".equals(wo.getStatus())) throw bad("Perform the on-site repair before verifying it.");
        ObjectNode run = hardware.runHardwareDiagnostics(wo.getDeviceId(), actor, wo.getId());
        ArrayNode lines = (ArrayNode) run.get("lines");
        JsonNode line = null;
        for (JsonNode l : lines) if (l.path("kind").asString().equals(wo.getComponentKind())) {
            line = l;
            break;
        }
        boolean passed = line != null && "PASS".equals(line.path("verdict").asString()) && !wo.isMisdiagnosed();
        Instant now = Instant.now();
        String linesJson = json.mapper().writeValueAsString(lines);
        if (!passed) {
            wo.setStatus("AWAITING_DIAGNOSIS").setVerificationPassed(false).setVerificationJson(linesJson).setDiagnosticFindings(null);
            List<String> bad = new ArrayList<>();
            for (JsonNode l : lines) if (!"PASS".equals(l.path("verdict").asString())) bad.add(l.path("label").asString() + " " + l.path("reading").asString());
            woAudit(actor, wo, "post-repair diagnostics failed: " + String.join("; ", bad), false);
            return new Verified(false, lines, "Post-repair diagnostics failed: the fault is still there. Review the results and diagnose again.");
        }
        wo.setStatus("COMPLETED").setCompletedAt(now).setVerificationPassed(true).setVerificationJson(linesJson);
        Asset asset = wo.getAssetId() == null ? null : db.find(Asset.class, wo.getAssetId());
        if (asset != null) {
            db.flush();
            long previous = db.count("select count(w) from RepairWorkOrder w where w.environmentId = :env and w.assetId = :a and w.status = 'COMPLETED'", "a", asset.getId());
            asset.setTotalRepairCost(asset.getTotalRepairCost() + wo.getCost()).setConditionRating(previous >= 3 ? "Poor" : previous == 2 ? "Fair" : "Good");
            DeviceComponent component = wo.getComponentId() == null ? null : db.find(DeviceComponent.class, wo.getComponentId());
            db.persist(new AssetMaintenanceEvent(Db.env(), Ids.newId()).setAssetId(asset.getId()).setEventType("Repair")
                    .setNotes(wo.getNumber() + ": " + (component != null ? component.getName() : wo.getComponentKind()) + " " + ("REPLACE".equals(wo.getRepairType()) ? "replaced" : "serviced")
                            + " ($" + LegacyFormat.toFixed(wo.getCost(), 2) + "). Post-repair diagnostics passed.")
                    .setPerformedBy(actor.displayName()));
        }
        if (wo.getTicketId() != null) {
            db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(wo.getTicketId()).setActor(actor.displayName()).setAction("REPAIR_VERIFIED")
                    .setDetails(wo.getNumber() + " passed post-repair diagnostics"));
        }
        woAudit(actor, wo, "post-repair diagnostics passed", true);
        return new Verified(true, lines, wo.getNumber() + " completed: diagnostics passed.");
    }

    public void cancelWorkOrder(String id, SimActor actor) {
        RepairWorkOrder wo = wo(id);
        if (List.of("COMPLETED", "CANCELLED", "IN_REPAIR", "TESTING").contains(wo.getStatus())) throw bad("This work order can't be cancelled now.");
        for (PartReservation r : db.list("from PartReservation r where r.environmentId = :env and r.workOrderId = :w and r.status = 'RESERVED' order by r.id", PartReservation.class,
                "w", id)) {
            SparePart p = db.find(SparePart.class, r.getPartId());
            p.setReserved(p.getReserved() - 1);
            r.setStatus("RELEASED");
        }
        wo.setStatus("CANCELLED");
        woAudit(actor, wo, "cancelled; reserved parts released", true);
    }

    /** Prisma's include shape: scalars, then device, asset, employee, ticket, component, reservations (with part). */
    ObjectNode workOrderRow(RepairWorkOrder w) {
        ObjectNode o = json.row(w);
        Device d = db.find(Device.class, w.getDeviceId());
        o.set("device", d == null ? null : json.pick(d, "id", "hostname"));
        Asset a = w.getAssetId() == null ? null : db.find(Asset.class, w.getAssetId());
        o.set("asset", a == null ? null : json.pick(a, "id", "assetTag", "serialNumber", "model"));
        Employee e = w.getEmployeeId() == null ? null : db.find(Employee.class, w.getEmployeeId());
        o.set("employee", e == null ? null : json.pick(e, "id", "displayName"));
        Ticket t = w.getTicketId() == null ? null : db.find(Ticket.class, w.getTicketId());
        o.set("ticket", t == null ? null : json.pick(t, "id", "number", "status"));
        DeviceComponent c = w.getComponentId() == null ? null : db.find(DeviceComponent.class, w.getComponentId());
        o.set("component", c == null ? null : json.pick(c, "name", "spec", "status"));
        ArrayNode res = o.putArray("reservations");
        for (PartReservation r : db.list("from PartReservation r where r.environmentId = :env and r.workOrderId = :w order by r.id", PartReservation.class, "w", w.getId())) {
            ObjectNode ro = json.row(r);
            SparePart p = db.find(SparePart.class, r.getPartId());
            ro.set("part", p == null ? null : json.pick(p, "partNumber", "description", "unitCost"));
            res.add(ro);
        }
        return o;
    }

    public ArrayNode listWorkOrders(String sessionId, String deviceId, String assetId, String ticketId) {
        StringBuilder q = new StringBuilder("from RepairWorkOrder w where w.environmentId = :env");
        List<Object> params = new ArrayList<>();
        if (sessionId != null) {
            q.append(" and w.sessionId = :s");
            params.add("s");
            params.add(sessionId);
        }
        if (deviceId != null && !deviceId.isEmpty()) {
            q.append(" and w.deviceId = :d");
            params.add("d");
            params.add(deviceId);
        }
        if (assetId != null && !assetId.isEmpty()) {
            q.append(" and w.assetId = :a");
            params.add("a");
            params.add(assetId);
        }
        if (ticketId != null && !ticketId.isEmpty()) {
            q.append(" and w.ticketId = :t");
            params.add("t");
            params.add(ticketId);
        }
        q.append(" order by w.createdAt desc, w.id");
        ArrayNode out = json.mapper().createArrayNode();
        for (RepairWorkOrder w : db.top(200, q.toString(), RepairWorkOrder.class, params.toArray())) out.add(workOrderRow(w));
        return out;
    }

    public ObjectNode getWorkOrder(String id) {
        RepairWorkOrder w = wo(id);
        db.flush();
        ObjectNode o = workOrderRow(w);
        HardwareDiagnosticRun latest = db.top(1, "from HardwareDiagnosticRun r where r.environmentId = :env and r.deviceId = :d order by r.createdAt desc, r.id",
                HardwareDiagnosticRun.class, "d", w.getDeviceId()).stream().findFirst().orElse(null);
        if (latest == null) o.putNull("latestDiagnostics");
        else {
            ObjectNode l = o.putObject("latestDiagnostics").put("passed", latest.isPassed()).put("createdAt", iso(latest.getCreatedAt()));
            l.set("lines", json.mapper().readTree(latest.getResultsJson()));
        }
        return o;
    }

    public String deviceIdOf(String workOrderId) {
        return wo(workOrderId).getDeviceId();
    }

    /** JS truthiness for metric values. */
    static final class DeviceOpsBridge {
        static boolean truthy(JsonNode v) {
            if (v == null || v.isNull() || v.isMissingNode()) return false;
            if (v.isBoolean()) return v.asBoolean();
            if (v.isNumber()) return v.asDouble() != 0 && !Double.isNaN(v.asDouble());
            if (v.isString()) return !v.asString().isEmpty();
            return true;
        }
    }
}
