package io.mrta.simulator.devices;

import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.Like;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.domain.model.FirewallRule;
import io.mrta.simulator.domain.model.LocalUser;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.domain.model.Ticket;
import java.util.ArrayList;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** The read side of legacy /api/devices and /api/devices/[id] (Prisma include shapes). */
@Service
@Transactional(readOnly = true)
public class DeviceQueryService {

    private final Db db;
    private final ApiJson json;

    public DeviceQueryService(Db db, ApiJson json) {
        this.db = db;
        this.json = json;
    }

    private JsonNode pickOrNull(Object entity, String... fields) {
        return entity == null ? json.mapper().nullNode() : json.pick(entity, fields);
    }

    public ArrayNode list(String q, String organizationalUnitId, String complianceStatus, boolean includeRetired) {
        StringBuilder jpql = new StringBuilder("select d from Device d left join Employee e on e.environmentId = d.environmentId and e.id = d.assignedEmployeeId"
                + " where d.environmentId = :env");
        List<Object> params = new ArrayList<>();
        if (q != null && !q.isEmpty()) {
            jpql.append(" and (lower(d.hostname) like :q escape '\\' or lower(d.ipAddress) like :q escape '\\' or lower(e.displayName) like :q escape '\\'"
                    + " or lower(e.username) like :q escape '\\')");
            params.add("q");
            params.add(Like.contains(q));
        }
        if (organizationalUnitId != null) {
            jpql.append(" and d.organizationalUnitId = :ou");
            params.add("ou");
            params.add(organizationalUnitId);
        }
        if (complianceStatus != null) {
            jpql.append(" and d.complianceStatus = :cs");
            params.add("cs");
            params.add(complianceStatus);
        }
        if (!includeRetired) jpql.append(" and d.retired = false");
        jpql.append(" order by d.hostname, d.id");
        ArrayNode out = json.arrayNode();
        for (Device d : db.top(500, jpql.toString(), Device.class, params.toArray())) {
            ObjectNode n = json.row(d);
            n.set("assignedEmployee", pickOrNull(db.find(Employee.class, d.getAssignedEmployeeId()), "id", "displayName"));
            n.set("organizationalUnit", pickOrNull(db.find(OrganizationalUnit.class, d.getOrganizationalUnitId()), "id", "name", "path"));
            n.set("asset", pickOrNull(asset(d.getId()), "id", "assetTag", "manufacturer", "model"));
            out.add(n);
        }
        return out;
    }

    private Asset asset(String deviceId) {
        return db.first("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", deviceId).orElse(null);
    }

    /** null when the device doesn't exist. */
    public ObjectNode detail(String id) {
        Device d = db.find(Device.class, id);
        if (d == null) return null;
        ObjectNode n = json.row(d);
        n.set("assignedEmployee", pickOrNull(db.find(Employee.class, d.getAssignedEmployeeId()), "id", "displayName", "employeeNumber", "username", "jobTitle", "adEnabled",
                "adLockedOut", "entraMfaRegistered"));
        n.set("organizationalUnit", pickOrNull(db.find(OrganizationalUnit.class, d.getOrganizationalUnitId()), "id", "name", "path"));
        Asset a = asset(id);
        n.set("asset", a == null ? json.mapper().nullNode() : json.row(a));
        n.set("services", json.array(db.list("from DeviceService s where s.environmentId = :env and s.deviceId = :d order by s.serviceName, s.id",
                io.mrta.simulator.domain.model.DeviceService.class, "d", id), json::row));
        n.set("eventLogs", json.array(db.top(50, "from EventLogEntry l where l.environmentId = :env and l.deviceId = :d order by l.timestamp desc, l.id",
                EventLogEntry.class, "d", id), json::row));
        n.set("installedApps", json.array(db.list("from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d order by i.id",
                SoftwareInstallation.class, "d", id), json::row));
        n.set("firewallRules", json.array(db.list("from FirewallRule r where r.environmentId = :env and r.deviceId = :d order by r.name, r.id", FirewallRule.class, "d", id),
                json::row));
        n.set("localUsers", json.array(db.list("from LocalUser u where u.environmentId = :env and u.deviceId = :d order by u.username, u.id", LocalUser.class, "d", id),
                json::row));
        n.set("affectedTickets", json.array(db.list("from Ticket t where t.environmentId = :env and t.affectedDeviceId = :d order by t.id", Ticket.class, "d", id),
                t -> json.pick(t, "id", "number", "shortDescription", "status")));
        return n;
    }
}
