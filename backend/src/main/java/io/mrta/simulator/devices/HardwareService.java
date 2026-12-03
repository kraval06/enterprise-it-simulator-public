package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceComponent;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.HardwareDiagnosticRun;
import io.mrta.simulator.domain.model.RepairWorkOrder;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Function;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The component half of hardwareService.ts: components from the model profile, faults with
 * evidence, read-only OEM diagnostics, and the on-site cable reconnect. Work orders and parts
 * are ported with the repairs module.
 */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class HardwareService {

    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;
    private final DriverService drivers;

    public HardwareService(DeviceOps ops, Db db, SimAuditService audit, ApiJson json, DriverService drivers) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.json = json;
        this.drivers = drivers;
    }

    private static String v(JsonNode m, String k) {
        return DeviceService.js(m.get(k));
    }

    private static boolean t(JsonNode m, String k) {
        return DeviceService.truthy(m.get(k));
    }

    static final Map<String, Function<JsonNode, String>> READS = Map.ofEntries(
            Map.entry("BATTERY", m -> "Health " + v(m, "healthPercent") + "% (" + v(m, "fullChargeWh") + " of " + v(m, "designWh") + " Wh), " + v(m, "cycleCount") + " cycles, "
                    + (t(m, "charging") ? "charging" : "not charging")),
            Map.entry("SSD", m -> "Health " + v(m, "healthPercent") + "%, reallocated sectors " + v(m, "reallocatedSectors") + ", media errors " + v(m, "mediaErrors")),
            Map.entry("RAM", m -> v(m, "detectedGB") + " of " + v(m, "capacityGB") + " GB detected, memory test errors " + v(m, "memtestErrors")),
            Map.entry("FAN", m -> "Fan " + v(m, "rpm") + " RPM, CPU " + v(m, "cpuTempC") + "°C, GPU " + v(m, "gpuTempC") + "°C" + (t(m, "dustBuildup") ? ", airflow restricted" : "")),
            Map.entry("KEYBOARD", m -> "Stuck keys " + v(m, "stuckKeys") + ", dead keys " + v(m, "deadKeys")),
            Map.entry("TOUCHPAD", m -> t(m, "responding") ? "Responding to input" : "Not responding to input"),
            Map.entry("DISPLAY", m -> "Dead pixels " + v(m, "deadPixels") + ", backlight " + (t(m, "backlightOk") ? "OK" : "failed")),
            Map.entry("MONITOR", m -> "Signal " + (t(m, "signalDetected") ? "detected" : "not detected") + ", dead pixels " + v(m, "deadPixels")),
            Map.entry("DOCK", m -> (t(m, "connected") ? "Connected" : "Not detected") + ", " + v(m, "displaysDetected") + " displays, USB " + (t(m, "usbOk") ? "OK" : "failing")),
            Map.entry("USB_PORT", m -> v(m, "portsWorking") + " of " + v(m, "portsTotal") + " ports working"),
            Map.entry("ETHERNET", m -> "Link " + (t(m, "linkSpeedMbps") ? v(m, "linkSpeedMbps") + " Mbps" : "down") + ", errors " + v(m, "linkErrors")),
            Map.entry("WIFI", m -> "Signal " + v(m, "signalDbm") + " dBm, radio " + (t(m, "radioOk") ? "OK" : "failed")),
            Map.entry("WEBCAM", m -> t(m, "capturing") ? "Capturing video" : "No video from sensor"),
            Map.entry("AUDIO", m -> t(m, "outputDetected") ? "Output detected" : "No output device detected"),
            Map.entry("CHARGER", m -> (t(m, "acConnected") ? "AC connected" : "AC not detected") + ", output " + v(m, "outputWatts") + " W"),
            Map.entry("PSU", m -> "Rails " + (t(m, "railVoltageOk") ? "in spec" : "out of spec") + ", unexpected shutdowns " + v(m, "unexpectedShutdowns")));

    private JsonNode metrics(DeviceComponent c) {
        String s = c.getMetricsJson();
        return json.mapper().readTree(s == null || s.isEmpty() ? "{}" : s);
    }

    private String reading(DeviceComponent c) {
        Function<JsonNode, String> f = READS.get(c.getKind());
        return f == null ? "" : f.apply(metrics(c));
    }

    public String label(String kind) {
        JsonNode l = ops.cat().path("hardware").path("componentLabel").get(kind);
        return l == null ? kind : l.asString();
    }

    private Asset asset(String deviceId) {
        return db.first("from Asset a where a.environmentId = :env and a.deviceId = :d", Asset.class, "d", deviceId).orElse(null);
    }

    /** Creates this computer's components from its model the first time they're needed. */
    public void ensureHardware(String deviceId) {
        if (db.count("select count(c) from DeviceComponent c where c.environmentId = :env and c.deviceId = :d", "d", deviceId) > 0) return;
        Device device = ops.device(deviceId);
        if (!List.of("WINDOWS_LAPTOP", "WINDOWS_DESKTOP").contains(device.getDeviceType())) return;
        Asset a = asset(deviceId);
        JsonNode profile = HardwareCatalog.profileFor(ops.cat(), a == null ? null : a.getModel(), device.getDeviceType());
        int n = 0;
        String tail = deviceId.substring(Math.max(0, deviceId.length() - 8)).toUpperCase(Locale.ROOT);
        for (var c : HardwareCatalog.componentsFor(profile, deviceId, device.getRamGB(), device.getStorageGB())) {
            db.persist(new DeviceComponent(Db.env(), Ids.newId()).setDeviceId(deviceId).setKind(c.kind()).setName(c.name()).setPartNumber(c.partNumber()).setSpec(c.spec())
                    .setSerialNumber(c.kind().substring(0, Math.min(3, c.kind().length())) + tail + n++).setMetricsJson(json.mapper().writeValueAsString(c.metrics())));
        }
        db.flush();
    }

    /** Session restart: every faulted component (on one device, or everywhere) back to OK with its model's healthy metrics. */
    public int resetFaultedComponents(String deviceId) {
        List<DeviceComponent> faulted = db.list("select c from DeviceComponent c where c.environmentId = :env and c.status <> 'OK'" + (deviceId != null ? " and c.deviceId = :d" : "")
                + " order by c.id", DeviceComponent.class, deviceId != null ? new Object[] {"d", deviceId} : new Object[0]);
        for (DeviceComponent c : faulted) {
            Device device = ops.device(c.getDeviceId());
            Asset a = asset(c.getDeviceId());
            JsonNode profile = HardwareCatalog.profileFor(ops.cat(), a == null ? null : a.getModel(), device.getDeviceType());
            var healthy = HardwareCatalog.componentsFor(profile, c.getDeviceId(), device.getRamGB(), device.getStorageGB()).stream()
                    .filter(x -> x.kind().equals(c.getKind())).findFirst().orElse(null);
            c.setStatus("OK").setFaultNote(null).setMetricsJson(json.mapper().writeValueAsString(healthy != null ? healthy.metrics() : java.util.Map.of()));
        }
        return faulted.size();
    }

    /** The Device Manager row (if any) that shows this component's failure. */
    public DeviceDriver linkedDriver(String deviceId, String kind) {
        JsonNode cls = ops.cat().path("hardware").path("componentDeviceClass").get(kind);
        if (cls == null || cls.isNull()) return null;
        List<DeviceDriver> rows = db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.deviceClass = :c order by d.id", DeviceDriver.class,
                "d", deviceId, "c", cls.asString());
        if (kind.equals("ETHERNET") || kind.equals("WIFI")) {
            String adapter = kind.equals("WIFI") ? "wifiEnabled" : "ethernetEnabled";
            return rows.stream().filter(d -> {
                JsonNode cd = DriverCatalog.device(ops.cat(), d.getInstanceId());
                return cd != null && adapter.equals(cd.path("adapter").asString(null));
            }).findFirst().orElse(null);
        }
        if (kind.equals("BATTERY")) return rows.stream().filter(d -> d.getFriendlyName().contains("Battery")).findFirst().orElse(null);
        return rows.isEmpty() ? null : rows.get(0);
    }

    public record FaultSpec(String kind, String status, Map<String, Object> metrics, String note, String level, String source, int eventId, String message, boolean pnpFailure) {
    }

    /** Applies a real hardware fault: the readings change, and the evidence is logged. */
    public DeviceComponent applyHardwareFault(String deviceId, FaultSpec spec, Instant now) {
        drivers.ensureDrivers(deviceId);
        ensureHardware(deviceId);
        DeviceComponent c = db.first("from DeviceComponent c where c.environmentId = :env and c.deviceId = :d and c.kind = :k", DeviceComponent.class,
                "d", deviceId, "k", spec.kind()).orElse(null);
        if (c == null || !"OK".equals(c.getStatus())) return null;
        ObjectNode m = (ObjectNode) metrics(c);
        spec.metrics().forEach((k, val) -> m.set(k, json.mapper().valueToTree(val)));
        c.setStatus(spec.status()).setFaultNote(spec.note()).setMetricsJson(m.toString()).setUpdatedAt(Instant.now());
        db.persist(new io.mrta.simulator.domain.model.EventLogEntry(Db.env(), Ids.newId()).setDeviceId(deviceId).setTimestamp(now.minusSeconds(40 * 60))
                .setLevel(spec.level()).setSource(spec.source()).setEventId(spec.eventId()).setMessage(spec.message()));
        if (spec.pnpFailure()) {
            DeviceDriver row = linkedDriver(deviceId, spec.kind());
            if (row != null) row.setHardwareFailed(true);
        }
        if (spec.kind().equals("PSU")) {
            db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.deviceClass = 'Net'", DeviceDriver.class, "d", deviceId)
                    .forEach(d -> d.setHardwareFailed(true));
        }
        db.flush();
        ops.refreshConnectivity(deviceId);
        return c;
    }

    private List<DeviceComponent> components(String deviceId) {
        return db.list("from DeviceComponent c where c.environmentId = :env and c.deviceId = :d order by c.kind, c.id", DeviceComponent.class, "d", deviceId);
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    public ObjectNode getHardware(String deviceId) {
        drivers.ensureDrivers(deviceId);
        ensureHardware(deviceId);
        Device device = ops.device(deviceId);
        Asset a = asset(deviceId);
        ObjectNode out = json.object().put("hostname", device.getHostname()).put("model", a == null ? null : a.getModel())
                .put("manufacturer", a == null ? null : a.getManufacturer()).put("serialNumber", a == null ? null : a.getSerialNumber())
                .put("assetTag", a == null ? null : a.getAssetTag()).put("warrantyExpiration", a == null ? null : iso(a.getWarrantyExpiration()));
        ArrayNode comps = out.putArray("components");
        for (DeviceComponent c : components(deviceId)) {
            comps.addObject().put("id", c.getId()).put("kind", c.getKind()).put("label", label(c.getKind())).put("name", c.getName()).put("spec", c.getSpec())
                    .put("serialNumber", c.getSerialNumber()).put("status", c.getStatus()).put("reading", reading(c)).put("replacements", c.getReplacements())
                    .put("installedAt", iso(c.getInstalledAt()));
        }
        ArrayNode wos = out.putArray("workOrders");
        for (RepairWorkOrder w : db.top(10, "from RepairWorkOrder w where w.environmentId = :env and w.deviceId = :d order by w.createdAt desc, w.id", RepairWorkOrder.class,
                "d", deviceId)) {
            wos.add(json.pick(w, "id", "number", "status", "componentKind", "createdAt", "completedAt", "verificationPassed"));
        }
        ArrayNode runs = out.putArray("diagnosticRuns");
        for (HardwareDiagnosticRun r : db.top(5, "from HardwareDiagnosticRun r where r.environmentId = :env and r.deviceId = :d order by r.createdAt desc, r.id",
                HardwareDiagnosticRun.class, "d", deviceId)) {
            ObjectNode o = runs.addObject().put("id", r.getId()).put("passed", r.isPassed()).put("actorName", r.getActorName()).put("createdAt", iso(r.getCreatedAt()));
            o.set("results", json.mapper().readTree(r.getResultsJson()));
        }
        return out;
    }

    public record DiagnosticLine(String kind, String label, String name, String verdict, String reading) {
    }

    /** Runs the OEM diagnostics. Read-only apart from recording the run. */
    public ObjectNode runHardwareDiagnostics(String deviceId, SimActor actor, String workOrderId) {
        ensureHardware(deviceId);
        List<DiagnosticLine> lines = components(deviceId).stream().map(c -> new DiagnosticLine(c.getKind(), label(c.getKind()), c.getName(),
                "OK".equals(c.getStatus()) ? "PASS" : "DEGRADED".equals(c.getStatus()) ? "WARNING" : "FAIL", reading(c))).toList();
        boolean passed = lines.stream().allMatch(l -> l.verdict().equals("PASS"));
        HardwareDiagnosticRun run = db.persist(new HardwareDiagnosticRun(Db.env(), Ids.newId()).setDeviceId(deviceId).setWorkOrderId(workOrderId).setPassed(passed)
                .setResultsJson(json.mapper().writeValueAsString(lines)).setActorName(actor.displayName()));
        audit.log(actor, "HARDWARE_DIAGNOSTICS", "Device", deviceId, "Diagnostics " + (passed ? "passed" : "found problems"));
        ObjectNode out = json.object().put("id", run.getId()).put("passed", passed);
        out.set("lines", json.mapper().valueToTree(lines));
        out.put("createdAt", iso(run.getCreatedAt()));
        return out;
    }

    public void reconnectCable(String deviceId, SimActor actor) {
        Device device = ops.device(deviceId);
        if (device.isEthernetCableConnected()) throw ApiException.status(400, device.getHostname() + "'s network cable is already connected.");
        DeviceService.touch(device).setEthernetCableConnected(true);
        db.flush();
        ops.refreshConnectivity(deviceId);
        audit.log(actor, "ONSITE_CABLE_RECONNECT", "Device", deviceId, device.getHostname() + ": network cable reconnected on site");
    }
}
