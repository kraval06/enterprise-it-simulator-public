package io.mrta.simulator.assets;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.json.Like;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.devices.HardwareService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.AssetMaintenanceEvent;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceComponent;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.repairs.RepairService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of assetService.ts, the asset routes' queries and hardwareService.assetLifecycle. Service errors are 400s. */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class AssetService {

    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;
    private final RepairService repairs;
    private final HardwareService hardware;

    public AssetService(Db db, SimAuditService audit, ApiJson json, RepairService repairs, HardwareService hardware) {
        this.db = db;
        this.audit = audit;
        this.json = json;
        this.repairs = repairs;
        this.hardware = hardware;
    }

    private Asset asset(String id) {
        Asset a = id == null ? null : db.find(Asset.class, id);
        if (a == null) throw ApiException.status(400, "No Asset found");
        return a;
    }

    private Employee employee(String id) {
        Employee e = id == null ? null : db.find(Employee.class, id);
        if (e == null) throw ApiException.status(400, "No Employee found");
        return e;
    }

    private void maintenance(String assetId, String type, String notes, String by) {
        db.persist(new AssetMaintenanceEvent(Db.env(), Ids.newId()).setAssetId(assetId).setEventType(type).setNotes(notes).setPerformedBy(by));
    }

    private static Asset touch(Asset a) {
        return a.setUpdatedAt(Instant.now());
    }

    public Asset checkOut(String id, String employeeId, SimActor actor, String notes) {
        Asset a = asset(id);
        if ("RETIRED".equals(a.getStatus())) throw ApiException.status(400, "Cannot check out a retired asset.");
        Employee e = employee(employeeId);
        touch(a).setAssignedEmployeeId(employeeId).setStatus("IN_USE");
        maintenance(id, "Check-out", notes != null ? notes : "Checked out to " + e.getDisplayName() + " (" + e.getEmployeeNumber() + ").", actor.displayName());
        audit.log(actor, "ASSET_CHECK_OUT", "Asset", id, a.getAssetTag() + " checked out to " + e.getDisplayName());
        return a;
    }

    public Asset checkIn(String id, SimActor actor, String notes) {
        Asset a = asset(id);
        Employee from = a.getAssignedEmployeeId() == null ? null : db.find(Employee.class, a.getAssignedEmployeeId());
        touch(a).setAssignedEmployeeId(null).setStatus("IN_STORAGE");
        maintenance(id, "Check-in", notes != null ? notes : "Checked in" + (from != null ? " from " + from.getDisplayName() : "") + "; returned to storage.", actor.displayName());
        audit.log(actor, "ASSET_CHECK_IN", "Asset", id, a.getAssetTag() + " checked in to storage");
        return a;
    }

    public Asset transfer(String id, String employeeId, SimActor actor, String notes) {
        Asset a = asset(id);
        if ("RETIRED".equals(a.getStatus())) throw ApiException.status(400, "Cannot transfer a retired asset.");
        Employee to = employee(employeeId);
        String previousId = a.getAssignedEmployeeId();
        Employee from = previousId == null ? null : db.find(Employee.class, previousId);
        touch(a).setAssignedEmployeeId(employeeId).setStatus("IN_USE");
        maintenance(id, "Transfer", notes != null ? notes : "Transferred" + (from != null ? " from " + from.getDisplayName() : "") + " to " + to.getDisplayName() + ".",
                actor.displayName());
        audit.log(actor, "ASSET_TRANSFER", "Asset", id, a.getAssetTag() + " transferred to " + to.getDisplayName(), true, previousId);
        return a;
    }

    public Asset retire(String id, SimActor actor, String notes) {
        Asset a = asset(id);
        touch(a).setAssignedEmployeeId(null).setStatus("RETIRED");
        maintenance(id, "Retirement", notes != null ? notes : "Asset retired and removed from active inventory.", actor.displayName());
        audit.log(actor, "ASSET_RETIRE", "Asset", id, a.getAssetTag() + " retired");
        return a;
    }

    public Asset markInRepair(String id, SimActor actor, String notes) {
        Asset a = asset(id);
        touch(a).setStatus("IN_REPAIR").setNotes(notes);
        maintenance(id, "Repair", notes, actor.displayName());
        audit.log(actor, "ASSET_REPAIR", "Asset", id, a.getAssetTag() + ": " + notes);
        return a;
    }

    public Asset markRepaired(String id, SimActor actor, String notes) {
        Asset a = asset(id);
        touch(a).setStatus("IN_STORAGE");
        maintenance(id, "Repair", notes != null ? notes : "Repair completed; returned to storage pending reassignment.", actor.displayName());
        audit.log(actor, "ASSET_REPAIR_COMPLETE", "Asset", id, a.getAssetTag());
        return a;
    }

    private ObjectNode department(String departmentId) {
        Department d = departmentId == null ? null : db.find(Department.class, departmentId);
        return d == null ? null : json.pick(d, "name");
    }

    /** GET /api/assets: search across tag, serial, maker, model, hostname and assignee; 500 rows by tag. */
    public ArrayNode list(String q, String category, String status) {
        StringBuilder jpql = new StringBuilder("select a from Asset a left join Device d on d.environmentId = a.environmentId and d.id = a.deviceId"
                + " left join Employee e on e.environmentId = a.environmentId and e.id = a.assignedEmployeeId where a.environmentId = :env");
        List<Object> params = new ArrayList<>();
        if (q != null && !q.isEmpty()) {
            jpql.append(" and (lower(a.assetTag) like :q escape '\\' or lower(a.serialNumber) like :q escape '\\' or lower(a.manufacturer) like :q escape '\\'"
                    + " or lower(a.model) like :q escape '\\' or lower(d.hostname) like :q escape '\\' or lower(e.displayName) like :q escape '\\'"
                    + " or lower(e.username) like :q escape '\\')");
            params.add("q");
            params.add(Like.contains(q));
        }
        if (category != null && !category.isEmpty()) {
            jpql.append(" and a.category = :c");
            params.add("c");
            params.add(category);
        }
        if (status != null && !status.isEmpty()) {
            jpql.append(" and a.status = :s");
            params.add("s");
            params.add(status);
        }
        jpql.append(" order by a.assetTag, a.id");
        ArrayNode out = json.mapper().createArrayNode();
        for (Asset a : db.top(500, jpql.toString(), Asset.class, params.toArray())) {
            ObjectNode o = json.row(a);
            Employee e = a.getAssignedEmployeeId() == null ? null : db.find(Employee.class, a.getAssignedEmployeeId());
            if (e == null) o.putNull("assignedEmployee");
            else o.putObject("assignedEmployee").put("id", e.getId()).put("displayName", e.getDisplayName()).set("department", department(e.getDepartmentId()));
            Device d = a.getDeviceId() == null ? null : db.find(Device.class, a.getDeviceId());
            o.set("device", d == null ? null : json.pick(d, "id", "hostname", "complianceStatus"));
            out.add(o);
        }
        return out;
    }

    /** GET /api/assets/[id]: null when missing. */
    public ObjectNode detail(String id) {
        Asset a = db.find(Asset.class, id);
        if (a == null) return null;
        ObjectNode o = json.row(a);
        Employee e = a.getAssignedEmployeeId() == null ? null : db.find(Employee.class, a.getAssignedEmployeeId());
        if (e == null) o.putNull("assignedEmployee");
        else o.putObject("assignedEmployee").put("id", e.getId()).put("displayName", e.getDisplayName()).put("employeeNumber", e.getEmployeeNumber())
                .set("department", department(e.getDepartmentId()));
        Device d = a.getDeviceId() == null ? null : db.find(Device.class, a.getDeviceId());
        o.set("device", d == null ? null : json.row(d));
        ArrayNode history = o.putArray("maintenanceHistory");
        for (AssetMaintenanceEvent m : db.list("from AssetMaintenanceEvent m where m.environmentId = :env and m.assetId = :a order by m.createdAt desc, m.id",
                AssetMaintenanceEvent.class, "a", id)) history.add(json.row(m));
        ArrayNode related = o.putArray("relatedTickets");
        for (Ticket t : db.list("from Ticket t where t.environmentId = :env and t.affectedAssetId = :a order by t.id", Ticket.class, "a", id)) {
            related.add(json.pick(t, "id", "number", "shortDescription", "status"));
        }
        return o;
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    /** Asset view: repairs, components and whether it's time to replace the machine. */
    public ObjectNode lifecycle(String id) {
        Asset asset = db.find(Asset.class, id);
        if (asset == null) throw ApiException.status(404, "Asset not found");
        ArrayNode orders = repairs.listWorkOrders(null, null, id, null);
        List<JsonNode> completed = new ArrayList<>();
        for (JsonNode o : orders) if ("COMPLETED".equals(o.path("status").asString())) completed.add(o);
        Map<String, Integer> byKind = new LinkedHashMap<>();
        for (JsonNode o : completed) byKind.merge(o.path("componentKind").asString(), 1, Integer::sum);
        ArrayNode repeat = json.mapper().createArrayNode();
        List<String> repeatText = new ArrayList<>();
        byKind.forEach((kind, n) -> {
            if (n > 1) {
                String label = hardware.label(kind);
                repeat.addObject().put("kind", kind).put("label", label).put("count", n);
                repeatText.add(label + " (" + n + ")");
            }
        });
        boolean outOfWarranty = asset.getWarrantyExpiration().isBefore(Instant.now());
        List<String> reasons = new ArrayList<>();
        if (!repeatText.isEmpty()) reasons.add("Repeat failures: " + String.join(", ", repeatText) + ".");
        if (completed.size() >= 4) reasons.add(completed.size() + " repairs on record.");
        if (outOfWarranty && asset.getTotalRepairCost() >= 300) reasons.add("Out of warranty with $" + LegacyFormat.toFixed(asset.getTotalRepairCost(), 2) + " spent on repairs.");
        ObjectNode out = json.object().put("conditionRating", asset.getConditionRating()).put("totalRepairCost", asset.getTotalRepairCost())
                .put("warranty", outOfWarranty ? "Expired" : "Active").put("warrantyExpiration", iso(asset.getWarrantyExpiration()));
        out.set("workOrders", orders);
        out.set("repeatFailures", repeat);
        out.put("retirementRecommended", !reasons.isEmpty());
        ArrayNode r = out.putArray("retirementReasons");
        reasons.forEach(r::add);
        ArrayNode comps = out.putArray("components");
        if (asset.getDeviceId() != null) {
            for (DeviceComponent c : db.list("from DeviceComponent c where c.environmentId = :env and c.deviceId = :d order by c.kind, c.id", DeviceComponent.class, "d",
                    asset.getDeviceId())) {
                comps.addObject().put("kind", c.getKind()).put("name", c.getName()).put("status", c.getStatus()).put("replacements", c.getReplacements())
                        .put("installedAt", iso(c.getInstalledAt())).put("spec", c.getSpec());
            }
        }
        return out;
    }
}
