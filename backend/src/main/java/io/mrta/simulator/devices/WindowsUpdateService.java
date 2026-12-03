package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceUpdate;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of windowsUpdateService.ts: scans and installs that depend on the device's real state.
 * Like the legacy code (no transaction), a refused or failed install still records what
 * happened (audit, Failed rows, event log) before the error: ApiException does not roll back.
 */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class WindowsUpdateService {

    private static final String SOURCE = "Microsoft-Windows-WindowsUpdateClient";
    private final DeviceOps ops;
    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;

    public WindowsUpdateService(DeviceOps ops, Db db, SimAuditService audit, ApiJson json) {
        this.ops = ops;
        this.db = db;
        this.audit = audit;
        this.json = json;
    }

    private List<DeviceUpdate> rows(String deviceId) {
        return db.list("from DeviceUpdate u where u.environmentId = :env and u.deviceId = :d order by u.kb, u.id", DeviceUpdate.class, "d", deviceId);
    }

    static String isoMillis(Instant t) {
        return io.mrta.simulator.common.json.JsonConfig.JS_ISO.format(t);
    }

    public ObjectNode getUpdateState(String deviceId) {
        Device device = ops.device(deviceId);
        JsonNode cat = ops.cat();
        List<ObjectNode> rows = new ArrayList<>();
        for (DeviceUpdate r : rows(deviceId)) {
            JsonNode meta = WindowsUpdateCatalog.find(cat, r.getKb());
            if (meta == null) continue;
            ObjectNode row = ((ObjectNode) meta).deepCopy();
            row.put("status", r.getStatus());
            row.put("errorCode", r.getErrorCode());
            row.put("installedAt", r.getInstalledAt() == null ? null : isoMillis(r.getInstalledAt()));
            rows.add(row);
        }
        var svc = db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = 'wuauserv'",
                io.mrta.simulator.domain.model.DeviceService.class, "d", deviceId);
        DeviceOps.Missing m = ops.missingRequiredUpdates(deviceId);
        ObjectNode out = json.object();
        out.put("deviceId", deviceId);
        out.put("hostname", device.getHostname());
        out.put("osVersion", device.getOsVersion());
        out.put("lastUpdateCheck", device.getLastUpdateCheck() == null ? null : isoMillis(device.getLastUpdateCheck()));
        Instant paused = device.getUpdatesPausedUntil();
        out.put("pausedUntil", paused != null && paused.isAfter(Instant.now()) ? isoMillis(paused) : null);
        out.put("serviceRunning", svc.map(s -> s.getStatus()).orElse("Running").equals("Running"));
        out.put("online", "ONLINE".equals(device.getOnlineStatus()));
        out.put("upToDate", m.missing().isEmpty() && m.pendingRestart().isEmpty());
        out.put("restartRequired", rows.stream().anyMatch(r -> "PendingRestart".equals(r.path("status").asString())));
        ArrayNode available = json.arrayNode();
        rows.stream().filter(r -> Set.of("Available", "Failed", "PendingRestart").contains(r.path("status").asString()))
                .sorted(Comparator.comparing((ObjectNode r) -> r.path("released").asString()).reversed()).forEach(available::add);
        ArrayNode history = json.arrayNode();
        rows.stream().filter(r -> "Installed".equals(r.path("status").asString()))
                .sorted(Comparator.comparing((ObjectNode r) -> r.path("installedAt").asString("")).reversed()).forEach(history::add);
        out.set("available", available);
        out.set("history", history);
        return out;
    }

    private void blocked(Device device, String action, String blocker, SimActor actor) {
        audit.log(actor, action, "Device", device.getId(), device.getHostname() + ": " + blocker, false, null);
        throw ApiException.status(400, blocker);
    }

    /** "Check for updates": offers every applicable update the device lacks (only the newest cumulative). */
    public ObjectNode checkForUpdates(String deviceId, SimActor actor) {
        Device device = ops.device(deviceId);
        String blocker = ops.updateBlocker(device);
        if (blocker != null) blocked(device, "WINDOWS_UPDATE_SCAN", blocker, actor);
        JsonNode cat = ops.cat();
        List<DeviceUpdate> rows = db.list("from DeviceUpdate u where u.environmentId = :env and u.deviceId = :d order by u.kb, u.id", DeviceUpdate.class, "d", deviceId);
        Set<String> have = rows.stream().map(DeviceUpdate::getKb).collect(Collectors.toSet());
        String installedCumulative = rows.stream().filter(r -> !"Available".equals(r.getStatus())).map(r -> WindowsUpdateCatalog.find(cat, r.getKb()))
                .filter(u -> u != null && u.path("cumulative").asBoolean(false)).map(u -> u.path("released").asString()).max(Comparator.naturalOrder()).orElse("");
        JsonNode newest = WindowsUpdateCatalog.newestCumulative(cat);
        List<JsonNode> offer = new ArrayList<>();
        List<String> superseded = new ArrayList<>();
        for (JsonNode u : WindowsUpdateCatalog.all(cat)) {
            if (u.path("cumulative").asBoolean(false) && u != newest) superseded.add(u.path("kb").asString());
            if (have.contains(u.path("kb").asString())) continue;
            if (u.path("cumulative").asBoolean(false)) {
                if (u == newest && u.path("released").asString().compareTo(installedCumulative) > 0) offer.add(u);
                continue;
            }
            if (u.hasNonNull("osVersion") && device.getOsVersion().compareTo(u.path("osVersion").asString()) >= 0) continue;
            offer.add(u);
        }
        for (DeviceUpdate r : rows) {
            if ("Available".equals(r.getStatus()) && superseded.contains(r.getKb())) db.remove(r);
        }
        db.flush();
        for (JsonNode u : offer) {
            db.persist(new DeviceUpdate(Db.env(), Ids.newId()).setDeviceId(deviceId).setKb(u.path("kb").asString()).setStatus("Available"));
        }
        device.setLastUpdateCheck(Instant.now());
        String kbs = offer.stream().map(u -> u.path("kb").asString()).collect(Collectors.joining(", "));
        audit.log(actor, "WINDOWS_UPDATE_SCAN", "Device", deviceId, device.getHostname() + ": " + offer.size() + " new update(s) found" + (offer.isEmpty() ? "" : " — " + kbs));
        db.flush();
        return getUpdateState(deviceId);
    }

    /** Installs the given available updates, or every non-optional one ({@code kbs == null}: "Install all"). */
    public ObjectNode installUpdates(String deviceId, List<String> kbs, SimActor actor) {
        Device device = ops.device(deviceId);
        String blocker = ops.updateBlocker(device);
        if (blocker != null) blocked(device, "WINDOWS_UPDATE_INSTALL", blocker, actor);
        JsonNode cat = ops.cat();
        List<DeviceUpdate> candidates = db.list("from DeviceUpdate u where u.environmentId = :env and u.deviceId = :d and u.status in ('Available', 'Failed') order by u.kb, u.id",
                DeviceUpdate.class, "d", deviceId);
        List<DeviceUpdate> chosen = candidates.stream().filter(r -> {
            JsonNode meta = WindowsUpdateCatalog.find(cat, r.getKb());
            return meta != null && (kbs == null ? !meta.path("optional").asBoolean(false) : kbs.contains(r.getKb()));
        }).toList();
        if (chosen.isEmpty()) {
            throw ApiException.status(400, kbs == null ? "No updates are waiting to install. Check for updates first." : "None of those updates are available on this device.");
        }
        Instant now = Instant.now();
        List<String> failed = new ArrayList<>();
        for (DeviceUpdate r : chosen) {
            JsonNode meta = WindowsUpdateCatalog.find(cat, r.getKb());
            String cls = meta.path("classification").asString();
            String title = meta.path("title").asString();
            if (device.isComponentStoreCorrupt() && (cls.equals("Security") || cls.equals("Update") || cls.equals("Feature"))) {
                r.setStatus("Failed").setErrorCode("0x800f081f");
                ops.event(deviceId, "Error", SOURCE, 20, "Installation Failure: Windows failed to install the following update with error 0x800F081F: " + title);
                failed.add(r.getKb());
                continue;
            }
            boolean restart = meta.path("requiresRestart").asBoolean(false);
            if (restart) r.setStatus("PendingRestart").setErrorCode(null);
            else r.setStatus("Installed").setInstalledAt(now).setErrorCode(null);
            ops.event(deviceId, "Information", SOURCE, restart ? 43 : 19, restart ? "Installation Started: Windows has started installing the following update: " + title
                    : "Installation Successful: Windows successfully installed the following update: " + title);
            if (cls.equals("Driver")) {
                for (JsonNode d : cat.path("drivers").path("catalog")) {
                    JsonNode v = null;
                    for (JsonNode x : d.path("versions")) if (r.getKb().equals(x.path("wuKb").asString(null))) { v = x; break; }
                    if (v != null) {
                        ops.installDriverVersion(deviceId, d.path("instanceId").asString(), v.path("version").asString());
                        break;
                    }
                }
            }
        }
        List<DeviceUpdate> done = chosen.stream().filter(r -> !failed.contains(r.getKb())).toList();
        long pending = done.stream().filter(r -> WindowsUpdateCatalog.find(cat, r.getKb()).path("requiresRestart").asBoolean(false)).count();
        String details = device.getHostname() + ": " + (done.isEmpty() ? "nothing installed" : "installed " + done.stream().map(DeviceUpdate::getKb).collect(Collectors.joining(", ")))
                + (pending > 0 ? " — restart required to finish " + pending : "")
                + (failed.isEmpty() ? "" : " — FAILED " + String.join(", ", failed) + " (0x800f081f: component store corrupt)");
        audit.log(actor, "WINDOWS_UPDATE_INSTALL", "Device", deviceId, details, failed.isEmpty(), null);
        if (!failed.isEmpty()) {
            throw ApiException.status(400, "Some updates failed to install (0x800f081f): " + String.join(", ", failed) + ". The component store on " + device.getHostname()
                    + " is corrupt — run DISM /Online /Cleanup-Image /RestoreHealth, then try again.");
        }
        db.flush();
        return getUpdateState(deviceId);
    }

    public ObjectNode setUpdatesPaused(String deviceId, Integer days, SimActor actor) {
        Instant until = days != null && days != 0 ? Instant.now().plusMillis(days * 86_400_000L) : null;
        Device device = ops.device(deviceId).setUpdatesPausedUntil(until);
        boolean pause = days != null && days != 0;
        audit.log(actor, pause ? "WINDOWS_UPDATE_PAUSE" : "WINDOWS_UPDATE_RESUME", "Device", deviceId,
                pause ? device.getHostname() + ": updates paused until " + LegacyFormat.localeDate(until) : device.getHostname() + ": updates resumed");
        db.flush();
        return getUpdateState(deviceId);
    }
}
