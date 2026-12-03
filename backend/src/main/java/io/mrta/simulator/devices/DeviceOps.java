package io.mrta.simulator.devices;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.DeviceUpdate;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.organization.OrganizationService;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;

/**
 * The device helpers every console shares, kept free of service-to-service cycles:
 * connectivityService.ts, windowsUpdateHealth.ts, and the restart-time pieces of
 * windowsUpdateService.ts / driverService.ts (completePendingUpdates, applyPendingDrivers,
 * installDriverVersion, missingRequiredUpdates, updateBlocker).
 */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class DeviceOps {

    private final Db db;
    private final Catalogs catalogs;
    private final InfrastructureService infra;
    private final OrganizationService organizations;

    public DeviceOps(Db db, Catalogs catalogs, InfrastructureService infra, OrganizationService organizations) {
        this.db = db;
        this.catalogs = catalogs;
        this.infra = infra;
        this.organizations = organizations;
    }

    public JsonNode cat() {
        return catalogs.current();
    }

    public Org org() {
        return new Org(organizations.load());
    }

    public Db db() {
        return db;
    }

    /** prisma.device.findUniqueOrThrow → 404 "Device not found". */
    public Device device(String id) {
        return db.require(Device.class, id, "Device");
    }

    public static Instant catalogDate(String isoDate) {
        return Instant.parse(isoDate + "T00:00:00Z");
    }

    public void event(String deviceId, String level, String source, int eventId, String message) {
        db.persist(new EventLogEntry(Db.env(), Ids.newId()).setDeviceId(deviceId).setLevel(level).setSource(source).setEventId(eventId).setMessage(message));
    }

    // ── connectivity ─────────────────────────────────────────────────────────────

    public boolean workingAdapter(Device device, List<DeviceDriver> drivers) {
        JsonNode c = cat();
        java.util.function.Predicate<String> usable = adapter -> {
            DeviceDriver row = drivers.stream().filter(d -> {
                JsonNode cd = DriverCatalog.device(c, d.getInstanceId());
                return cd != null && adapter.equals(cd.path("adapter").asString(null));
            }).findFirst().orElse(null);
            if (row == null) return true;
            return row.isInstalled() && !row.isHardwareFailed() && row.getProblemCode() == 0 && DriverCatalog.problemCode(c, row.getInstanceId(), row.getVersion()) == 0;
        };
        boolean wired = device.isEthernetEnabled() && device.isEthernetCableConnected() && usable.test("ethernetEnabled");
        boolean wireless = !"WINDOWS_DESKTOP".equals(device.getDeviceType()) && device.isWifiEnabled() && usable.test("wifiEnabled");
        return wired || wireless;
    }

    public boolean hasWorkingAdapter(String deviceId) {
        Device device = device(deviceId);
        List<DeviceDriver> drivers = db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.deviceClass = 'Net' order by d.instanceId, d.id",
                DeviceDriver.class, "d", deviceId);
        return workingAdapter(device, drivers);
    }

    /** Recomputes onlineStatus after anything that changes an adapter, driver or NIC. */
    public Device refreshConnectivity(String deviceId) {
        boolean online = hasWorkingAdapter(deviceId);
        // Prisma's update() always bumps updatedAt, even when onlineStatus is unchanged.
        return device(deviceId).setOnlineStatus(online ? "ONLINE" : "OFFLINE").setUpdatedAt(java.time.Instant.now());
    }

    // ── Windows Update state the compliance engine and restarts need ──────────────

    public record Missing(List<JsonNode> missing, List<JsonNode> pendingRestart) {
    }

    public Missing missingRequiredUpdates(String deviceId) {
        Map<String, String> status = new HashMap<>();
        for (DeviceUpdate r : db.list("from DeviceUpdate u where u.environmentId = :env and u.deviceId = :d order by u.kb, u.id", DeviceUpdate.class, "d", deviceId)) {
            status.put(r.getKb(), r.getStatus());
        }
        List<JsonNode> missing = new ArrayList<>();
        List<JsonNode> pending = new ArrayList<>();
        for (JsonNode u : WindowsUpdateCatalog.required(cat())) {
            String s = status.getOrDefault(u.path("kb").asString(), "");
            if (!s.equals("Installed") && !s.equals("PendingRestart")) missing.add(u);
            if (s.equals("PendingRestart")) pending.add(u);
        }
        return new Missing(missing, pending);
    }

    /** windowsUpdateHealth.active: the update server, or a damaged local store. */
    public String windowsUpdateProblem(String deviceId) {
        if (infra.outageState().wsusDown()) {
            return "We couldn't connect to the update service (0x80244022): the WSUS server " + org().srv("APP02") + " isn't responding.";
        }
        if (db.count("select count(i) from DeviceIssue i where i.environmentId = :env and i.deviceId = :d and i.kind = 'WU_CACHE' and i.clearedAt is null", "d", deviceId) > 0) {
            return "There were problems installing updates (0x80248007): the update data store on this computer is damaged.";
        }
        return null;
    }

    /** Why a scan or install can't run right now (the same text Settings and PowerShell show). */
    public String updateBlocker(Device device) {
        if (!"ONLINE".equals(device.getOnlineStatus())) {
            return "We couldn't connect to the update service (0x8024402c). " + device.getHostname() + " has no network connection.";
        }
        var svc = db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = 'wuauserv'", io.mrta.simulator.domain.model.DeviceService.class,
                "d", device.getId());
        if (svc.isPresent() && !"Running".equals(svc.get().getStatus())) {
            return "There were problems installing updates (0x80070422): the Windows Update service (wuauserv) on " + device.getHostname() + " is "
                    + svc.get().getStatus().toLowerCase(java.util.Locale.ROOT) + ".";
        }
        String wu = windowsUpdateProblem(device.getId());
        if (wu != null) return wu;
        if (device.getUpdatesPausedUntil() != null && device.getUpdatesPausedUntil().isAfter(Instant.now())) {
            return "Updates are paused until " + LegacyFormat.localeDate(device.getUpdatesPausedUntil()) + ". Resume updates first.";
        }
        return null;
    }

    /** Called by a restart: finishes every PendingRestart install. */
    public int completePendingUpdates(String deviceId) {
        List<DeviceUpdate> pending = db.list("from DeviceUpdate u where u.environmentId = :env and u.deviceId = :d and u.status = 'PendingRestart' order by u.kb, u.id",
                DeviceUpdate.class, "d", deviceId);
        Instant now = Instant.now();
        for (DeviceUpdate r : pending) {
            JsonNode meta = WindowsUpdateCatalog.find(cat(), r.getKb());
            r.setStatus("Installed").setInstalledAt(now);
            if (meta != null && meta.hasNonNull("osVersion")) device(deviceId).setOsVersion(meta.path("osVersion").asString());
            if (meta != null) {
                event(deviceId, "Information", "Microsoft-Windows-WindowsUpdateClient", 19,
                        "Installation Successful: Windows successfully installed the following update: " + meta.path("title").asString());
            }
        }
        return pending.size();
    }

    /** Called by a restart: drivers waiting on one take effect. */
    public int applyPendingDrivers(String deviceId) {
        List<DeviceDriver> pending = db.list("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.pendingVersion is not null order by d.id",
                DeviceDriver.class, "d", deviceId);
        for (DeviceDriver d : pending) {
            JsonNode v = DriverCatalog.version(cat(), d.getInstanceId(), d.getPendingVersion());
            String previous = "Not installed".equals(d.getVersion()) ? null : d.getVersion();
            d.setPreviousVersion(previous).setVersion(d.getPendingVersion()).setPendingVersion(null)
                    .setDriverDate(v != null ? catalogDate(v.path("date").asString()) : d.getDriverDate()).setProblemCode(0);
        }
        return pending.size();
    }

    /** Called by Windows Update when an optional driver update installs. */
    public void installDriverVersion(String deviceId, String instanceId, String version) {
        DeviceDriver d = db.first("from DeviceDriver d where d.environmentId = :env and d.deviceId = :d and d.instanceId = :i order by d.id", DeviceDriver.class,
                "d", deviceId, "i", instanceId).orElse(null);
        if (d == null || d.getVersion().equals(version)) return;
        JsonNode v = DriverCatalog.version(cat(), instanceId, version);
        d.setPreviousVersion(d.getVersion()).setVersion(version).setDriverDate(v != null ? catalogDate(v.path("date").asString()) : d.getDriverDate())
                .setProblemCode(0).setInstalled(true);
        event(deviceId, "Information", "Microsoft-Windows-Kernel-PnP", 400, "Device " + instanceId + " was configured. Driver version " + version + ".");
    }
}
