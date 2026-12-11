package io.mrta.simulator.scenarios;

import static io.mrta.simulator.scenarios.ScenarioSupport.escalate;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.HardwareService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceIssue;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.scenarios.ScenarioSupport.Target;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * Port of scenarios/factory.ts scenario() and issueScenario(): each spec (text, targeting, guide and view templates) comes
 * from catalogs.json scenarioSpecs; the fault (and, for "picked" specs, the picker) is Java code registered by id.
 */
@Component
class FactoryScenarios implements ScenarioSource {

    /** What a fault did: the resolution check, extra ticket data, and the computer if it chose one. */
    record FaultResult(String check, LinkedHashMap<String, String> data, Device device) {

        static FaultResult of(String check, String... kv) {
            return new FaultResult(check, BuiltScenario.data(kv), null);
        }
    }

    /** The scenario's target: requester, computer (if any), and for share scenarios the share context. */
    record Picked(Employee employee, Device device, ShareScenarios.ShareTarget share) {
    }

    @FunctionalInterface
    interface Fault {
        FaultResult apply(ScenarioContext ctx, Picked target);
    }

    @FunctionalInterface
    interface Picker {
        Picked pick(ScenarioContext ctx);
    }

    /** Fault (and picker) implementations, keyed by scenario id. */
    interface Faults {
        Map<String, Fault> faults();

        default Map<String, Picker> pickers() {
            return Map.of();
        }
    }

    private final ScenarioSupport s;
    private final Db db;
    private final HardwareService hardware;
    private final List<Faults> sources;

    FactoryScenarios(ScenarioSupport s, @Lazy HardwareService hardware, List<Faults> sources) {
        this.s = s;
        this.db = s.db();
        this.hardware = hardware;
        this.sources = sources;
    }

    @Override
    public Map<String, ScenarioDef.Creator> creators() {
        Map<String, Fault> faults = new LinkedHashMap<>();
        Map<String, Picker> pickers = new LinkedHashMap<>();
        for (Faults f : sources) {
            faults.putAll(f.faults());
            pickers.putAll(f.pickers());
        }
        Map<String, ScenarioDef.Creator> c = new LinkedHashMap<>();
        for (JsonNode raw : s.rawCat().path("scenarioSpecs")) {
            String id = raw.path("id").asString();
            Fault fault = raw.hasNonNull("issue") ? issueFault(raw.path("issue").asString()) : faults.get(id);
            if (fault == null && hasHardwareFault(id)) fault = hardwareFault(id);
            if (fault == null) continue;
            Fault f = fault;
            c.put(id, ctx -> create(ctx, spec(id), f, pickers.get(id)));
        }
        return c;
    }

    /** issueScenario(): a software fault on a computer, cleared by one specific maintenance operation. */
    private Fault issueFault(String issue) {
        return (ctx, t) -> {
            JsonNode def = s.cat().path("deviceIssues").path("kinds").path(issue);
            db.persist(new DeviceIssue(Db.env(), Ids.newId()).setDeviceId(t.device().getId()).setKind(issue));
            db.persist(new EventLogEntry(Db.env(), Ids.newId()).setDeviceId(t.device().getId()).setTimestamp(ctx.minutesAgo(25)).setLevel(def.path("level").asString())
                    .setSource(def.path("source").asString()).setEventId(def.path("eventId").asInt()).setMessage(def.path("event").asString()));
            return FaultResult.of("issue_cleared:" + t.device().getId() + ":" + issue);
        };
    }

    /** The spec with this environment's organization filled in. */
    private JsonNode spec(String id) {
        for (JsonNode spec : s.cat().path("scenarioSpecs")) if (spec.path("id").asString().equals(id)) return spec;
        throw new IllegalStateException("No scenario spec " + id);
    }

    private boolean hasHardwareFault(String id) {
        for (JsonNode h : s.rawCat().path("hardwareScenarioFaults")) if (h.path("id").asString().equals(id)) return true;
        return false;
    }

    /** hardware.ts hw(): a failing component, repaired through a work order. */
    private Fault hardwareFault(String id) {
        return (ctx, t) -> {
            JsonNode h = null;
            for (JsonNode x : s.cat().path("hardwareScenarioFaults")) if (x.path("id").asString().equals(id)) h = x;
            {
                String deviceId = t.device().getId();
                hardware.ensureHardware(deviceId);
                Map<String, Object> metrics = new LinkedHashMap<>();
                h.path("metrics").properties().forEach(e -> metrics.put(e.getKey(), e.getValue().isBoolean() ? (Object) e.getValue().asBoolean()
                        : e.getValue().isNumber() ? (Object) e.getValue().numberValue() : e.getValue().asString()));
                JsonNode ev = h.path("event");
                var applied = hardware.applyHardwareFault(deviceId, new HardwareService.FaultSpec(h.path("kind").asString(), h.path("status").asString(), metrics,
                        h.path("note").asString(), ev.path("level").asString(), ev.path("source").asString(), ev.path("eventId").asInt(), ev.path("message").asString(),
                        h.path("pnpFailure").asBoolean()), ctx.now());
                if (applied == null) return null;
                String kind = h.path("kind").asString();
                return FaultResult.of("component_ok:" + deviceId + ":" + kind + "&&repair_verified:" + deviceId + ":" + kind + ":" + ctx.nowMs(), "componentId",
                        applied.getId());
            }
        };
    }

    private BuiltScenario create(ScenarioContext ctx, JsonNode spec, Fault fault, Picker picker) {
        String on = spec.path("on").asString("device");
        Employee employee;
        Device device = null;
        FaultResult result;
        if (on.equals("picked")) {
            Picked picked = picker.pick(ctx);
            if (picked == null) return null;
            employee = picked.employee();
            device = picked.device();
            result = fault.apply(ctx, picked);
        } else if (on.equals("employee")) {
            String where = whereJpql(spec.path("where"), "e");
            employee = s.pickEmployee(ctx, "e.adEnabled = true" + (where.isEmpty() ? "" : " and " + where));
            if (employee == null) return null;
            result = fault.apply(ctx, new Picked(employee, null, null));
            device = result == null ? null : result.device();
        } else {
            List<String> conds = new ArrayList<>();
            if (on.equals("laptop")) conds.add("d.deviceType = 'WINDOWS_LAPTOP'");
            if (on.equals("desktop")) conds.add("d.deviceType = 'WINDOWS_DESKTOP'");
            String where = whereJpql(spec.path("where"), "d");
            if (!where.isEmpty()) conds.add(where);
            Target picked = s.pickDevice(ctx, String.join(" and ", conds));
            if (picked == null) return null;
            employee = picked.employee();
            device = picked.device();
            result = fault.apply(ctx, new Picked(employee, device, null));
        }
        if (result == null) return null;
        LinkedHashMap<String, String> data = BuiltScenario.data("employeeId", employee.getId(), "name", employee.getDisplayName(), "first", employee.getFirstName(),
                "username", employee.getUsername());
        if (device != null) {
            data.put("deviceId", device.getId());
            data.put("host", device.getHostname());
        }
        if (result.data() != null) data.putAll(result.data());
        String id = spec.path("id").asString();
        s.audit(ctx, "SIMULATED_FAULT", device != null ? "Device" : "Employee", device != null ? device.getId() : employee.getId(),
                id + ": " + s.fill(spec.path("short").asString(), data));
        Asset asset = spec.path("affectedAsset").asBoolean() && device != null
                ? db.first("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", device.getId()).orElse(null) : null;
        var level = escalate(employee, spec.path("priority").asString("P3"), spec.path("impact").asString("Low"), spec.path("urgency").asString("Medium"));
        String source = ScenarioSupport.source(ctx);
        List<String> voices = spec.path("voice").valueStream().map(JsonNode::asString).toList();
        String voice = s.fill(ctx.rng().pick(voices), data);
        String monitoring = spec.hasNonNull("monitoring") ? s.fill(spec.path("monitoring").asString(), data) : null;
        return new BuiltScenario(data, ScenarioTicket.of(spec.path("type").asString("INC"), s.fill(spec.path("short").asString(), data),
                s.fill(spec.path("description").asString(), data), spec.path("category").asString(), spec.path("subcategory").asString(), level, employee.getId(),
                device != null ? device.getId() : null, asset != null ? asset.getId() : null, source, voice, monitoring, result.check()));
    }

    /** The Prisma {@code where} shapes the factory specs use, as JPQL on the employee ({@code e}) or device ({@code d}) alias. */
    static String whereJpql(JsonNode where, String alias) {
        if (where == null || where.isMissingNode() || where.isNull()) return "";
        List<String> out = new ArrayList<>();
        for (var e : where.properties()) {
            String k = e.getKey();
            JsonNode v = e.getValue();
            if (v.isBoolean()) out.add(alias + "." + k + " = " + v.asBoolean());
            else if (v.isString()) out.add(alias + "." + k + " = '" + v.asString().replace("'", "''") + "'");
            else if (alias.equals("e") && k.equals("organizationalUnit") && v.has("isNot")) out.add("e.organizationalUnitId is not null");
            else if (alias.equals("e") && k.equals("groupMemberships") && v.path("some").path("group").path("name").has("startsWith")) {
                out.add("exists (select 1 from GroupMembership m, SecurityGroup g where m.environmentId = e.environmentId and m.employeeId = e.id"
                        + " and g.environmentId = m.environmentId and g.id = m.groupId and g.name like '" + v.path("some").path("group").path("name").path("startsWith").asString()
                        + "%')");
            } else if (alias.equals("e") && k.equals("licenseAssignments")) {
                out.add("exists (select 1 from LicenseAssignment a, License l where a.environmentId = e.environmentId and a.employeeId = e.id and l.environmentId ="
                        + " a.environmentId and l.id = a.licenseId and l.skuName in (" + quoted(v.path("some").path("license").path("skuName").path("in")) + "))");
            } else if (alias.equals("e") && k.equals("entraRoles") && v.has("none")) {
                out.add("not exists (select 1 from EntraRoleAssignment r where r.environmentId = e.environmentId and r.employeeId = e.id)");
            } else if (alias.equals("e") && k.equals("department")) {
                out.add("exists (select 1 from Department x where x.environmentId = e.environmentId and x.id = e.departmentId and x.name = '"
                        + v.path("name").asString() + "')");
            } else if (alias.equals("d") && k.equals("services")) {
                JsonNode some = v.path("some");
                out.add("exists (select 1 from DeviceService v where v.environmentId = d.environmentId and v.deviceId = d.id and v.serviceName = '"
                        + some.path("serviceName").asString() + "' and v.status = '" + some.path("status").asString() + "')");
            } else if (alias.equals("d") && k.equals("asset")) {
                // { asset: { is: { model: { in | notIn: [...] } } } }: the device has an asset record, of (or not of) these models.
                JsonNode model = v.path("is").path("model");
                String op = model.has("in") ? "in" : "not in";
                JsonNode list = model.has("in") ? model.path("in") : model.path("notIn");
                out.add(list.isEmpty() ? (op.equals("in") ? "1 = 0" : "exists (select 1 from Asset a where a.environmentId = d.environmentId and a.deviceId = d.id)")
                        : "exists (select 1 from Asset a where a.environmentId = d.environmentId and a.deviceId = d.id and a.model " + op + " (" + quoted(list) + "))");
            } else {
                throw new IllegalStateException("Unsupported scenario where clause " + k + ": " + v);
            }
        }
        return String.join(" and ", out);
    }

    private static String quoted(JsonNode list) {
        List<String> out = new ArrayList<>();
        for (JsonNode x : list) out.add("'" + x.asString().replace("'", "''") + "'");
        return String.join(", ", out);
    }
}
