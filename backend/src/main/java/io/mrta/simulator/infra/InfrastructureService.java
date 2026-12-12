package io.mrta.simulator.infra;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.InfraCertificate;
import io.mrta.simulator.domain.model.InfraEvent;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.SparePart;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of infrastructureService.ts + networkTopologyService.ts (loadTopology/ensureTopology) + networkService.ts. */
@Service
@Transactional
public class InfrastructureService {

    public static final long FLAP_MS = 30_000;
    private static final Duration DAY = Duration.ofDays(1);

    public record OutageState(boolean dnsDown, boolean dhcpDown, List<String> downFileServers, boolean printServerDown, boolean vpnDown,
            boolean vpnCertExpired, boolean appServerDown, boolean appCertExpired, boolean wsusDown, boolean intuneConnectorDown,
            boolean exchangeDown, boolean authDown, List<String> downSwitches, List<String> downAccessPoints) {
    }

    private final Db db;
    private final Catalogs catalogs;
    private final OrganizationService organizations;
    private final SimAuditService audit;
    private final ApiJson json;

    public InfrastructureService(Db db, Catalogs catalogs, OrganizationService organizations, SimAuditService audit, ApiJson json) {
        this.db = db;
        this.catalogs = catalogs;
        this.organizations = organizations;
        this.audit = audit;
        this.json = json;
    }

    private Org org() {
        return new Org(organizations.load());
    }

    private static boolean healthy(InfraService s) {
        return s != null && "Running".equals(s.getStatus()) && s.getBlocker() == null;
    }

    private List<NetworkResource> resources() {
        return db.list("select r from NetworkResource r where r.environmentId = :env order by r.id", NetworkResource.class);
    }

    private Map<String, List<InfraService>> servicesByResource() {
        Map<String, List<InfraService>> m = new HashMap<>();
        for (InfraService s : db.list("select s from InfraService s where s.environmentId = :env order by s.id", InfraService.class)) {
            m.computeIfAbsent(s.getResourceId(), k -> new ArrayList<>()).add(s);
        }
        return m;
    }

    // ── topology ──

    public Topology loadTopology() {
        List<NetworkResource> rs = resources();
        Map<String, List<InfraService>> services = servicesByResource();
        Map<String, String> nameById = rs.stream().collect(Collectors.toMap(NetworkResource::getId, NetworkResource::getName));
        List<Topology.Node> nodes = new ArrayList<>();
        for (NetworkResource r : rs) {
            String reason = null;
            if ("Offline".equals(r.getStatus())) {
                reason = r.getName() + " is offline.";
            } else if ("SWITCH".equals(r.getType())) {
                InfraService uplink = services.getOrDefault(r.getId(), List.of()).stream().filter(s -> "Uplink".equals(s.getName())).findFirst().orElse(null);
                if (uplink != null && !healthy(uplink)) {
                    reason = r.getName() + ": " + uplink.getDisplayName() + " is down.";
                }
            }
            nodes.add(new Topology.Node(r.getId(), r.getName(), r.getType(), r.getStatus(), r.getIpAddress(), r.getUplinkId(),
                    r.getUplinkId() == null ? null : nameById.get(r.getUplinkId()), reason == null, reason));
        }
        return new Topology(nodes);
    }

    /** Default uplinks and data-volume sizes for resources that have none yet (idempotent). */
    public void ensureTopology() {
        JsonNode uplinks = catalogs.current().path("topology").path("uplinks");
        List<NetworkResource> rs = resources();
        Map<String, String> idByName = new HashMap<>();
        rs.forEach(r -> idByName.put(r.getName(), r.getId()));
        for (NetworkResource r : rs) {
            if (r.getUplinkId() == null) {
                JsonNode parent = uplinks.get(r.getName());
                String parentId = parent == null || parent.isNull() ? null : idByName.get(parent.asString());
                if (parentId != null && !parentId.equals(r.getId())) {
                    r.setUplinkId(parentId);
                }
            }
            if (r.getDiskCapacityGB() == null) {
                double[] vol = Topology.defaultVolumeFor(r.getType());
                if (vol != null) {
                    r.setDiskCapacityGB(vol[0]).setDiskSystemUsedGB(vol[1]);
                }
            }
        }
    }

    // ── infrastructure ──

    public void ensureInfrastructure() {
        ensureTopology();
        JsonNode c = catalogs.current();
        Map<String, List<InfraService>> services = servicesByResource();
        Map<String, List<InfraCertificate>> certs = new HashMap<>();
        for (InfraCertificate x : db.list("select c from InfraCertificate c where c.environmentId = :env", InfraCertificate.class)) {
            certs.computeIfAbsent(x.getResourceId(), k -> new ArrayList<>()).add(x);
        }
        Instant now = Instant.now();
        for (NetworkResource r : resources()) {
            for (JsonNode seed : c.path("infrastructure").path("services").path(r.getName())) {
                String name = seed.path("name").asString();
                if (services.getOrDefault(r.getId(), List.of()).stream().noneMatch(s -> s.getName().equals(name))) {
                    db.persist(new InfraService(Db.env(), Ids.newId()).setResourceId(r.getId()).setName(name).setDisplayName(seed.path("displayName").asString()));
                }
            }
            for (JsonNode cert : c.path("infrastructure").path("certificates")) {
                if (!cert.path("resource").asString().equals(r.getName())) continue;
                String name = cert.path("name").asString();
                if (certs.getOrDefault(r.getId(), List.of()).stream().noneMatch(x -> x.getName().equals(name))) {
                    db.persist(new InfraCertificate(Db.env(), Ids.newId()).setResourceId(r.getId()).setName(name).setSubject(cert.path("subject").asString())
                            .setIssuedAt(now.minus(DAY.multipliedBy(200))).setExpiresAt(now.plus(DAY.multipliedBy(165))));
                }
            }
        }
        Set<String> known = new HashSet<>(db.list("select p.partNumber from SparePart p where p.environmentId = :env", String.class));
        for (JsonNode p : c.path("hardware").path("spareParts")) {
            if (known.contains(p.path("partNumber").asString())) continue;
            db.persist(new SparePart(Db.env(), Ids.newId()).setPartNumber(p.path("partNumber").asString()).setDescription(p.path("description").asString())
                    .setKind(p.path("kind").asString()).setCompatibleModels(p.path("models").asString()).setSpec(p.path("spec").asString())
                    .setQuantity(p.path("quantity").asInt()).setLocation(p.path("location").asString())
                    .setCondition(p.hasNonNull("condition") ? p.path("condition").asString() : "New").setUnitCost(p.path("unitCost").asDouble()));
        }
        db.flush();
    }

    public OutageState outageState() {
        return outageState(Instant.now());
    }

    public OutageState outageState(Instant now) {
        db.flush();
        List<NetworkResource> rs = resources();
        Map<String, List<InfraService>> services = servicesByResource();
        Map<String, List<InfraCertificate>> certs = new HashMap<>();
        for (InfraCertificate x : db.list("select c from InfraCertificate c where c.environmentId = :env order by c.id", InfraCertificate.class)) {
            certs.computeIfAbsent(x.getResourceId(), k -> new ArrayList<>()).add(x);
        }
        Topology topo = loadTopology();
        Map<String, NetworkResource> byName = new HashMap<>();
        rs.forEach(r -> byName.putIfAbsent(r.getName(), r));
        java.util.function.BiPredicate<String, String> up = (name, service) -> {
            NetworkResource r = byName.get(name);
            if (r == null) return true;
            InfraService s = services.getOrDefault(r.getId(), List.of()).stream().filter(x -> x.getName().equals(service)).findFirst().orElse(null);
            return !"Offline".equals(r.getStatus()) && (s == null || healthy(s)) && topo.fromProbe(name).ok();
        };
        java.util.function.BiPredicate<String, String> certOk = (name, cert) -> {
            NetworkResource r = byName.get(name);
            InfraCertificate c = r == null ? null : certs.getOrDefault(r.getId(), List.of()).stream().filter(x -> x.getName().equals(cert)).findFirst().orElse(null);
            return c == null || c.getExpiresAt().isAfter(now);
        };
        Org o = org();
        return new OutageState(
                !up.test(o.srv("DNS01"), "DNS") && !up.test(o.srv("DNS02"), "DNS"),
                !up.test(o.srv("DHCP01"), "DHCPServer"),
                List.of(o.srv("FS01"), o.srv("FS02")).stream().filter(n -> !up.test(n, "LanmanServer")).toList(),
                !up.test("PRINTSRV01", "Spooler"),
                !up.test(o.srv("VPN-GW01"), "IKEEXT"),
                !certOk.test(o.srv("VPN-GW01"), "VPN gateway"),
                !up.test(o.srv("APP01"), "W3SVC"),
                !certOk.test(o.srv("APP01"), "Internal apps (HTTPS)"),
                !up.test(o.srv("APP02"), "WsusService"),
                !up.test(o.srv("APP02"), "IntuneConnector"),
                !up.test(o.srv("APP02"), "MSExchangeTransport") || !certOk.test(o.srv("APP02"), "Exchange hybrid transport"),
                !up.test(o.srv("DC01"), "Kdc") && !up.test(o.srv("DC02"), "Kdc"),
                List.of("HQ-FLOOR2-SW02", "NorthYard-SW01", "SouthDepot-SW01").stream().filter(n -> !up.test(n, "Uplink")).toList(),
                List.of("HQ-AP-1F-01", "HQ-AP-2F-01", "CustomerService-AP-01").stream().filter(n -> !up.test(n, "Radio")).toList());
    }

    private static final Map<Integer, String> PORT_SERVICE = Map.of(53, "DNS", 67, "DHCPServer", 88, "Kdc", 389, "NTDS", 445, "LanmanServer", 443, "W3SVC",
            500, "IKEEXT", 8530, "WsusService", 25, "MSExchangeTransport");

    /** Test-NetConnection -Port: null when the resource hosts nothing on that port. */
    public Boolean portListening(String resourceName, int port) {
        String name = PORT_SERVICE.get(port);
        if (name == null) return null;
        NetworkResource r = db.first("select r from NetworkResource r where r.environmentId = :env and r.name = :n", NetworkResource.class, "n", resourceName).orElse(null);
        if (r == null) return null;
        return db.first("select s from InfraService s where s.environmentId = :env and s.resourceId = :r and s.name = :n order by s.id", InfraService.class,
                "r", r.getId(), "n", name).map(s -> "Running".equals(s.getStatus())).orElse(null);
    }

    public void recordEvent(String resourceId, String level, String source, int eventId, String message, Instant timestamp) {
        db.persist(new InfraEvent(Db.env(), Ids.newId()).setResourceId(resourceId).setLevel(level).setSource(source).setEventId(eventId)
                .setMessage(message).setTimestamp(timestamp == null ? Instant.now() : timestamp));
    }

    /** Offline for single-purpose gear whose only job has stopped, Degraded for a server. */
    public void syncResourceStatus(String resourceId) {
        db.flush();
        NetworkResource r = db.require(NetworkResource.class, resourceId, "Network resource");
        List<InfraService> services = db.list("select s from InfraService s where s.environmentId = :env and s.resourceId = :r", InfraService.class, "r", resourceId);
        if (services.isEmpty()) return;
        boolean down = services.stream().anyMatch(s -> !"Running".equals(s.getStatus()));
        boolean network = List.of("SWITCH", "ACCESS_POINT").contains(r.getType());
        r.setStatus(!down ? "Online" : network ? "Offline" : "Degraded");
    }

    public ArrayNode listInfrastructure() {
        ensureInfrastructure();
        ArrayNode out = json.arrayNode();
        Map<String, List<InfraService>> services = servicesByResource();
        for (NetworkResource r : db.list("select r from NetworkResource r where r.environmentId = :env order by r.type, r.name, r.id", NetworkResource.class)) {
            ObjectNode n = json.row(r);
            n.set("services", json.array(services.getOrDefault(r.getId(), List.of()).stream().sorted(Comparator.comparing(InfraService::getName).thenComparing(InfraService::getId)).toList(), json::row));
            n.set("certificates", json.array(db.list("select c from InfraCertificate c where c.environmentId = :env and c.resourceId = :r order by c.name, c.id",
                    InfraCertificate.class, "r", r.getId()), json::row));
            n.set("events", json.array(db.top(25, "select e from InfraEvent e where e.environmentId = :env and e.resourceId = :r order by e.timestamp desc, e.id",
                    InfraEvent.class, "r", r.getId()), json::row));
            out.add(n);
        }
        return out;
    }

    public JsonNode fixes() {
        return catalogs.current().path("infrastructure").path("fixes");
    }

    public String setInfraServiceRunning(String serviceId, boolean running, SimActor actor) {
        InfraService svc = db.find(InfraService.class, serviceId);
        if (svc == null) throw ApiException.badRequest("not_found", "No InfraService found");
        NetworkResource resource = db.require(NetworkResource.class, svc.getResourceId(), "Network resource");
        String where = svc.getDisplayName() + " on " + resource.getName();
        if (!running) {
            svc.setStatus("Stopped").setFailsAt(null);
            recordEvent(svc.getResourceId(), "Warning", "Service Control Manager", 7036,
                    "The " + svc.getDisplayName() + " service entered the stopped state (stopped by " + actor.displayName() + ").", null);
            syncResourceStatus(svc.getResourceId());
            audit.log(actor, "INFRA_SERVICE_STOP", "NetworkResource", svc.getResourceId(), where + " stopped");
            return where + " stopped.";
        }
        String blocker = svc.getBlocker();
        svc.setStatus("Running").setFailsAt(blocker != null ? Instant.now().plusMillis(FLAP_MS) : null);
        recordEvent(svc.getResourceId(), "Information", "Service Control Manager", 7036, "The " + svc.getDisplayName() + " service entered the running state.", null);
        if (blocker != null) {
            recordEvent(svc.getResourceId(), "Warning", svc.getDisplayName(), 7031, svc.getDisplayName() + " started, but the underlying problem is still there: "
                    + blocker + " It's expected to stop again shortly.", null);
        }
        syncResourceStatus(svc.getResourceId());
        audit.log(actor, "INFRA_SERVICE_START", "NetworkResource", svc.getResourceId(), where + " started" + (blocker != null ? " (underlying problem not fixed)" : ""));
        return blocker != null ? where + " started, but the event log shows it won't stay up: " + blocker : where + " is running.";
    }

    public String applyInfraFix(String resourceId, String fixId, SimActor actor) {
        JsonNode fix = null;
        for (JsonNode f : fixes()) if (f.path("id").asString().equals(fixId)) fix = f;
        if (fix == null) throw ApiException.badRequest("validation", "Unknown maintenance action.");
        NetworkResource resource = db.find(NetworkResource.class, resourceId);
        if (resource == null) throw ApiException.badRequest("not_found", "No NetworkResource found");
        String label = fix.path("label").asString();
        List<InfraService> matching = db.list("select s from InfraService s where s.environmentId = :env and s.resourceId = :r and s.blockerFix = :f order by s.id",
                InfraService.class, "r", resourceId, "f", fixId);
        matching.forEach(s -> s.setBlocker(null).setBlockerFix(null).setFailsAt(null));
        if (!matching.isEmpty()) recordEvent(resourceId, "Information", "Maintenance", 1000, label + " completed by " + actor.displayName() + ".", null);
        audit.log(actor, "INFRA_MAINTENANCE", "NetworkResource", resourceId, resource.getName() + ": " + label + (matching.isEmpty() ? " (nothing to change)" : ""));
        if (matching.isEmpty()) return label + " ran on " + resource.getName() + " and found nothing to change.";
        List<String> stopped = matching.stream().filter(s -> !"Running".equals(s.getStatus())).map(InfraService::getDisplayName).toList();
        return label + " completed on " + resource.getName() + "." + (stopped.isEmpty() ? "" : " Now start " + String.join(", ", stopped) + ".");
    }

    public String renewCertificate(String certificateId, SimActor actor) {
        InfraCertificate cert = db.find(InfraCertificate.class, certificateId);
        if (cert == null) throw ApiException.badRequest("not_found", "No InfraCertificate found");
        NetworkResource resource = db.require(NetworkResource.class, cert.getResourceId(), "Network resource");
        Instant now = Instant.now();
        cert.setIssuedAt(now).setExpiresAt(now.plus(DAY.multipliedBy(365)));
        recordEvent(cert.getResourceId(), "Information", "CertificateServicesClient", 19, "Certificate " + cert.getSubject() + " renewed for 365 days by " + actor.displayName() + ".", null);
        audit.log(actor, "INFRA_CERT_RENEW", "NetworkResource", cert.getResourceId(), resource.getName() + ": " + cert.getName() + " renewed");
        return cert.getSubject() + " renewed on " + resource.getName() + ", valid for 365 days.";
    }

    /** Heartbeat: a service restarted without its real problem fixed falls over again. */
    public int syncInfrastructure(Instant now) {
        List<InfraService> due = db.list("select s from InfraService s where s.environmentId = :env and s.failsAt <= :now and s.blocker is not null order by s.id",
                InfraService.class, "now", now);
        for (InfraService s : due) {
            s.setStatus("Stopped").setFailsAt(null);
            recordEvent(s.getResourceId(), "Error", "Service Control Manager", 7034, "The " + s.getDisplayName() + " service terminated unexpectedly. " + s.getBlocker(), null);
            syncResourceStatus(s.getResourceId());
        }
        return due.size();
    }

    public int resetInfrastructure() {
        Instant now = Instant.now();
        List<InfraService> faulted = db.list("select s from InfraService s where s.environmentId = :env and (s.status <> 'Running' or s.blocker is not null) order by s.id", InfraService.class);
        faulted.forEach(s -> s.setStatus("Running").setBlocker(null).setBlockerFix(null).setFailsAt(null));
        db.list("select c from InfraCertificate c where c.environmentId = :env and c.expiresAt <= :now", InfraCertificate.class, "now", now)
                .forEach(c -> c.setIssuedAt(now).setExpiresAt(now.plus(DAY.multipliedBy(365))));
        List<NetworkResource> off = db.list("select r from NetworkResource r where r.environmentId = :env and r.status = 'Offline' order by r.id", NetworkResource.class);
        off.forEach(r -> r.setStatus("Online"));
        db.list("select r from NetworkResource r where r.environmentId = :env and r.dnsRecordIp is not null", NetworkResource.class).forEach(r -> r.setDnsRecordIp(null));
        for (NetworkResource r : db.list("select r from NetworkResource r where r.environmentId = :env and r.type = 'FILE_SERVER' and r.diskCapacityGB is not null", NetworkResource.class)) {
            double[] vol = Topology.defaultVolumeFor(r.getType());
            double cap = vol == null ? r.getDiskCapacityGB() : vol[0];
            double base = vol == null ? 40 : vol[1];
            double used = r.getDiskSystemUsedGB() == null ? 0 : r.getDiskSystemUsedGB();
            if (used > base) r.setDiskSystemUsedGB(base).setDiskCapacityGB(Math.max(r.getDiskCapacityGB() == null ? cap : r.getDiskCapacityGB(), cap));
        }
        Set<String> ids = new LinkedHashSet<>();
        faulted.forEach(f -> ids.add(f.getResourceId()));
        off.forEach(o -> ids.add(o.getId()));
        ids.forEach(this::syncResourceStatus);
        return faulted.size();
    }

    // ── networkService.ts ──

    public List<NetworkResource> listResources() {
        return db.list("select r from NetworkResource r where r.environmentId = :env order by r.type, r.name, r.id", NetworkResource.class);
    }

    public NetworkResource setNetworkResourceStatus(String id, String status, SimActor actor) {
        NetworkResource r = db.require(NetworkResource.class, id, "Network resource").setStatus(status);
        audit.log(actor, "NETWORK_RESOURCE_STATUS_CHANGE", "NetworkResource", id, r.getName() + " (" + r.getType() + ") set to " + status);
        return r;
    }

    public record Restored(String name, String from, String to) {
    }

    public Map<String, Object> restoreAll(SimActor actor) {
        List<NetworkResource> down = db.list("select r from NetworkResource r where r.environmentId = :env and r.status <> 'Online' order by r.name, r.id", NetworkResource.class);
        Map<String, List<InfraService>> services = servicesByResource();
        List<Restored> changed = new ArrayList<>();
        for (NetworkResource r : down) {
            List<InfraService> s = services.getOrDefault(r.getId(), List.of());
            String to = s.stream().noneMatch(x -> !"Running".equals(x.getStatus())) ? "Online"
                    : List.of("SWITCH", "ACCESS_POINT").contains(r.getType()) ? "Offline" : "Degraded";
            if (to.equals(r.getStatus())) continue;
            changed.add(new Restored(r.getName(), r.getStatus(), to));
            r.setStatus(to);
            // Back online: the entry a single Restore writes, so tickets it fixed credit whoever restored it. A resource
            // only moved Offline -> Degraded isn't fixed and gets none.
            if ("Online".equals(to)) {
                audit.log(actor, "NETWORK_RESOURCE_STATUS_CHANGE", "NetworkResource", r.getId(), r.getName() + " (" + r.getType() + ") set to Online (Restore all)");
            }
        }
        if (!changed.isEmpty()) {
            audit.log(actor, "NETWORK_RESOURCES_RESTORE_ALL", "NetworkResource", "*", "Restored " + changed.size() + " resource(s): "
                    + changed.stream().map(c -> c.name() + " " + c.from() + "→" + c.to()).collect(Collectors.joining(", ")));
        }
        Set<String> names = changed.stream().map(Restored::name).collect(Collectors.toSet());
        return Map.of("restored", changed, "stillDown", down.stream().map(NetworkResource::getName).filter(n -> !names.contains(n)).toList());
    }
}
