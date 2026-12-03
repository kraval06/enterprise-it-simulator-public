package io.mrta.simulator.monitoring;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.MajorIncident;
import io.mrta.simulator.domain.model.MonitorAlert;
import io.mrta.simulator.domain.model.MonitorDevice;
import io.mrta.simulator.domain.model.MonitorSensor;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.incidents.MajorIncidentService;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.infra.InfrastructureService.OutageState;
import io.mrta.simulator.infra.Topology;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.shares.FileServerService;
import io.mrta.simulator.shares.FileServerService.VolumeUsage;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.SystemOperators;
import io.mrta.simulator.tickets.TicketService;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of monitoringService.ts: a PRTG-style monitor over the simulated infrastructure.
 *
 * <p>Every sensor reading is computed from live simulation state on each poll (resource and service status, topology
 * reachability, DNS records, DHCP scope use, printer status, file server volume use, recent file-access failures).
 * Magnitudes (CPU %, ping ms, traffic) are a deterministic function of that state plus small time-based variation, so
 * a graph moves with the simulation and never shows a fault that isn't there or hides one that is. Nothing here
 * changes infrastructure: acknowledging an alert or pausing a sensor never fixes anything.
 *
 * <p>Not transactional itself: each step runs in its own transaction, as the legacy code wrote row by row. Polls are
 * serialized per environment (legacy: one promise chain per process).
 */
@Service
public class MonitoringService {

    public static final long SAMPLE_MS = 60_000;
    public static final long RETENTION_MS = 6 * 3600_000L;
    private static final long ACCESS_LOG_RETENTION_MS = 30 * 86_400_000L;
    private static final long POLL_MIN_MS = 4_000;
    private static final int DHCP_SCOPE_SIZE = 1000;
    private static final int CORRELATION_MIN_REPORTERS = 2;
    private static final List<String> OPEN_TICKET = List.of("NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED", "PENDING_USER", "PENDING_VENDOR");
    private static final List<String> OPEN_INCIDENT = List.of("INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING");
    private static final List<String> GROUP_ORDER = List.of("Network Infrastructure", "Servers", "Printers", "Workstations");
    private static final Map<String, Integer> STATUS_RANK = Map.of("DOWN", 0, "WARNING", 1, "UNKNOWN", 2, "PAUSED", 3, "UP", 4);
    private static final Map<String, Double> PER_CLIENT = Map.of("FILE_SERVER", 0.12, "DOMAIN_CONTROLLER", 0.07, "DNS_SERVER", 0.05, "DHCP_SERVER", 0.02, "PRINT_SERVER", 0.04,
            "APP_SERVER", 0.09);

    /** Default thresholds (value units). Null = status comes from state, not a number. */
    record Threshold(Double warn, Double crit, String unit, String label) {
    }

    static final Map<String, Threshold> DEFAULT_THRESHOLDS = new LinkedHashMap<>();
    static {
        DEFAULT_THRESHOLDS.put("PING", new Threshold(100.0, 500.0, "ms", "Ping"));
        DEFAULT_THRESHOLDS.put("CPU", new Threshold(80.0, 95.0, "%", "CPU Load"));
        DEFAULT_THRESHOLDS.put("MEMORY", new Threshold(85.0, 95.0, "%", "Memory"));
        DEFAULT_THRESHOLDS.put("DISK", new Threshold(85.0, 95.0, "%", "Disk Space"));
        DEFAULT_THRESHOLDS.put("NIC", new Threshold(70.0, 90.0, "%", "Traffic"));
        DEFAULT_THRESHOLDS.put("DNS", new Threshold(200.0, null, "ms", "DNS Resolution"));
        DEFAULT_THRESHOLDS.put("DHCP", new Threshold(80.0, 95.0, "%", "DHCP Scope"));
        DEFAULT_THRESHOLDS.put("SERVICE", new Threshold(null, null, "", "Windows Service"));
        DEFAULT_THRESHOLDS.put("PRINTER", new Threshold(null, null, "", "Printer Status"));
        DEFAULT_THRESHOLDS.put("SMB", new Threshold(null, null, "", "SMB (File Sharing)"));
        DEFAULT_THRESHOLDS.put("SHARES", new Threshold(null, null, "shares", "Shared Folders"));
        DEFAULT_THRESHOLDS.put("DNS_RECORD", new Threshold(null, null, "", "DNS Record"));
    }

    /** Value-based sensors whose thresholds can be configured. */
    static final List<String> THRESHOLD_TYPES = List.of("PING", "CPU", "MEMORY", "DISK", "NIC", "DNS", "DHCP");

    private final Db db;
    private final TransactionTemplate tx;
    private final InfrastructureService infra;
    private final FileServerService files;
    private final MajorIncidentService incidents;
    private final ResolutionValidator validator;
    private final TicketService tickets;
    private final ScenarioEngine engine;
    private final SystemOperators systemOperators;
    private final SimAuditService audit;
    private final ObjectMapper mapper;

    /** Per environment: poll serialization, last poll and last prune (legacy globalThis state). */
    private static final class PollState {
        /** A ReentrantLock, not synchronized: on Java 21 a virtual thread that blocks inside synchronized (here: waiting for a
         * transaction slot, then JDBC) pins its carrier, and a few pinned waiters stall every request (ConcurrentTraineesIT). */
        final ReentrantLock lock = new ReentrantLock();
        Long last;
        Long pruned;
    }

    private final Map<UUID, PollState> pollState = new ConcurrentHashMap<>();

    public MonitoringService(Db db, PlatformTransactionManager txm, InfrastructureService infra, FileServerService files, MajorIncidentService incidents,
            ResolutionValidator validator, TicketService tickets, ScenarioEngine engine, SystemOperators systemOperators, SimAuditService audit, ObjectMapper mapper) {
        this.db = db;
        this.tx = new TransactionTemplate(txm);
        this.infra = infra;
        this.files = files;
        this.incidents = incidents;
        this.validator = validator;
        this.tickets = tickets;
        this.engine = engine;
        this.systemOperators = systemOperators;
        this.audit = audit;
        this.mapper = mapper;
    }

    private <T> T inTx(Supplier<T> work) {
        return tx.execute(s -> work.get());
    }

    private void inTx(Runnable work) {
        tx.executeWithoutResult(s -> work.run());
    }

    // ── deterministic variation ──

    /** FNV-1a over UTF-16 code units, as a fraction 0..1 (legacy hash, Math.imul semantics). */
    static double hash(String s) {
        int h = (int) 2166136261L;
        for (int i = 0; i < s.length(); i++) h = (h ^ s.charAt(i)) * 16777619;
        return (h & 0xffffffffL) / 4294967296.0;
    }

    /** Smoothly varying 0..1 per key over time (minute buckets, interpolated). */
    static double wave(String key, long t) {
        double m = t / 60_000.0;
        double fl = Math.floor(m);
        double a = hash(key + ":" + LegacyFormat.jsNumber(fl));
        double b = hash(key + ":" + LegacyFormat.jsNumber(fl + 1));
        return a + (b - a) * (m - fl);
    }

    static double round(double v, int d) {
        double p = Math.pow(10, d);
        return Math.floor(v * p + 0.5) / p;
    }

    static double round(double v) {
        return round(v, 1);
    }

    static double clamp(double v) {
        return Math.max(0, Math.min(100, v));
    }

    private static String n(double v) {
        return LegacyFormat.jsNumber(v);
    }

    // ── discovery ──

    record SensorSeed(String type, String name, String target) {

        SensorSeed(String type, String name) {
            this(type, name, null);
        }
    }

    private List<InfraService> servicesOf(String resourceId) {
        return db.list("from InfraService s where s.environmentId = :env and s.resourceId = :r order by s.id", InfraService.class, "r", resourceId);
    }

    static List<SensorSeed> resourceSensors(NetworkResource r, List<InfraService> services) {
        List<SensorSeed> out = new ArrayList<>(List.of(new SensorSeed("PING", "Ping")));
        if (Topology.NETWORK_TYPES.contains(r.getType())) {
            if (!"ACCESS_POINT".equals(r.getType())) out.add(new SensorSeed("NIC", "SWITCH".equals(r.getType()) ? "Uplink Traffic" : "WAN Traffic"));
            for (InfraService s : services) if (!"Uplink".equals(s.getName())) out.add(new SensorSeed("SERVICE", s.getDisplayName(), s.getName()));
            return out;
        }
        out.add(new SensorSeed("CPU", "CPU Load"));
        out.add(new SensorSeed("MEMORY", "Memory"));
        if (r.getDiskCapacityGB() != null && r.getDiskCapacityGB() != 0) out.add(new SensorSeed("DISK", "Disk Free: D:"));
        for (InfraService s : services) {
            if ("DNS_SERVER".equals(r.getType()) && "DNS".equals(s.getName())) {
                out.add(new SensorSeed("DNS", "DNS Resolution", "DNS"));
                out.add(new SensorSeed("SERVICE", s.getDisplayName(), s.getName()));
            } else if ("DHCP_SERVER".equals(r.getType()) && "DHCPServer".equals(s.getName())) {
                out.add(new SensorSeed("DHCP", "DHCP Scope 10.20.0.0/22", "DHCPServer"));
                out.add(new SensorSeed("SERVICE", s.getDisplayName(), s.getName()));
            } else if ("FILE_SERVER".equals(r.getType()) && "LanmanServer".equals(s.getName())) out.add(new SensorSeed("SMB", "SMB Service", "LanmanServer"));
            else out.add(new SensorSeed("SERVICE", s.getDisplayName(), s.getName()));
        }
        if ("FILE_SERVER".equals(r.getType())) {
            out.add(new SensorSeed("SHARES", "Shared Folders"));
            out.add(new SensorSeed("DNS_RECORD", "DNS Record (A)"));
        }
        return out;
    }

    private void addSensors(String monitorDeviceId, List<SensorSeed> seeds) {
        List<MonitorSensor> existing = db.list("from MonitorSensor s where s.environmentId = :env and s.monitorDeviceId = :d order by s.id", MonitorSensor.class, "d",
                monitorDeviceId);
        for (SensorSeed s : seeds) {
            String target = s.target() != null ? s.target() : "";
            if (existing.stream().anyMatch(e -> e.getType().equals(s.type()) && Objects.equals(e.getTarget(), target))) continue;
            Threshold d = DEFAULT_THRESHOLDS.get(s.type());
            existing.add(db.persist(new MonitorSensor(Db.env(), Ids.newId()).setMonitorDeviceId(monitorDeviceId).setType(s.type()).setName(s.name()).setTarget(target)
                    .setUnit(d.unit()).setWarnThreshold(d.warn()).setCritThreshold(d.crit())));
        }
    }

    /** The sensors a target supports (what "Add sensor" can offer). */
    public List<SensorSeed> supportedSensors(String kind, String targetId) {
        if ("RESOURCE".equals(kind)) {
            NetworkResource r = db.find(NetworkResource.class, targetId);
            return r != null ? resourceSensors(r, servicesOf(r.getId())) : List.of();
        }
        if ("PRINTER".equals(kind)) return List.of(new SensorSeed("PING", "Ping"), new SensorSeed("PRINTER", "Printer Status"));
        if ("DEVICE".equals(kind)) return List.of(new SensorSeed("PING", "Ping"), new SensorSeed("DISK", "Disk Free: C:"));
        return List.of();
    }

    public ArrayNode supportedSensorsJson(String kind, String targetId) {
        return inTx(() -> {
            ArrayNode out = mapper.createArrayNode();
            for (SensorSeed s : supportedSensors(kind, targetId)) {
                ObjectNode o = out.addObject().put("type", s.type()).put("name", s.name());
                if (s.target() != null) o.put("target", s.target());
            }
            return out;
        });
    }

    private MonitorDevice findDevice(String kind, String targetId) {
        return db.first("from MonitorDevice d where d.environmentId = :env and d.kind = :k and d.targetId = :t", MonitorDevice.class, "k", kind, "t", targetId).orElse(null);
    }

    private String deviceSite(Device d) {
        Employee e = d.getAssignedEmployeeId() != null ? db.find(Employee.class, d.getAssignedEmployeeId()) : null;
        return Topology.siteNameFor(d.getHostname(), e != null && e.getOfficeLocation() != null ? e.getOfficeLocation() : "");
    }

    /**
     * First run (an empty monitor) discovers everything; later runs only add sensors for services that appeared on
     * already-monitored resources. {@code discoverAll} ("Auto-discover") adds anything not yet monitored. Call inside a
     * transaction.
     */
    int ensureMonitoring(boolean discoverAll) {
        boolean all = db.count("select count(d) from MonitorDevice d where d.environmentId = :env") == 0 || discoverAll;
        int added = 0;
        for (NetworkResource r : sortedBy(db.list("from NetworkResource r where r.environmentId = :env order by r.id", NetworkResource.class), NetworkResource::getName)) {
            MonitorDevice md = findDevice("RESOURCE", r.getId());
            if (md == null && !all) continue;
            if (md == null) {
                md = db.persist(new MonitorDevice(Db.env(), Ids.newId()).setKind("RESOURCE").setTargetId(r.getId()).setName(r.getName())
                        .setGroupName(Topology.NETWORK_TYPES.contains(r.getType()) ? "Network Infrastructure" : "Servers").setSite(Topology.siteNameFor(r.getName(), null)));
                added++;
            }
            addSensors(md.getId(), resourceSensors(r, servicesOf(r.getId())));
        }
        if (all) {
            for (Printer p : sortedBy(db.list("from Printer p where p.environmentId = :env order by p.id", Printer.class), Printer::getName)) {
                if (findDevice("PRINTER", p.getId()) != null) continue;
                MonitorDevice md = db.persist(new MonitorDevice(Db.env(), Ids.newId()).setKind("PRINTER").setTargetId(p.getId()).setName(p.getName()).setGroupName("Printers")
                        .setSite(Topology.siteNameFor(p.getName(), p.getLocation())));
                addSensors(md.getId(), supportedSensors("PRINTER", p.getId()));
                added++;
            }
            for (Device d : sortedBy(workstations(), Device::getHostname)) {
                if (findDevice("DEVICE", d.getId()) != null) continue;
                MonitorDevice md = db.persist(new MonitorDevice(Db.env(), Ids.newId()).setKind("DEVICE").setTargetId(d.getId()).setName(d.getHostname())
                        .setGroupName("Workstations").setSite(deviceSite(d)));
                addSensors(md.getId(), List.of(new SensorSeed("PING", "Ping")));
                added++;
            }
        }
        db.flush();
        return added;
    }

    private List<Device> workstations() {
        return db.list("from Device d where d.environmentId = :env and d.retired = false and d.deviceType in ('WINDOWS_LAPTOP', 'WINDOWS_DESKTOP') order by d.id", Device.class);
    }

    /** Prisma orderBy on SQLite text: binary order, stable over the id order. */
    private static <T> List<T> sortedBy(List<T> rows, java.util.function.Function<T, String> key) {
        List<T> out = new ArrayList<>(rows);
        out.sort(Comparator.comparing(key, Comparator.nullsFirst(Comparator.naturalOrder())));
        return out;
    }

    // ── evaluation ──

    /** A device with its assigned employee's office location (null when unassigned). */
    record Workstation(Device device, String location, boolean hasEmployee) {
    }

    record ShareRow(String id, String name, String server, boolean enabled) {
    }

    record World(Instant now, long t, Topology topo, OutageState outages, Map<String, NetworkResource> resources, Map<String, List<InfraService>> services,
            Map<String, Printer> printers, Map<String, Workstation> devices, List<String> onlineClients, Map<String, VolumeUsage> volumes, List<ShareRow> shares,
            Map<String, Integer> accessFailures, int dhcpLeases) {
    }

    private World loadWorld(Instant now) {
        Topology topo = infra.loadTopology();
        OutageState outages = infra.outageState(now);
        Map<String, NetworkResource> resources = new LinkedHashMap<>();
        for (NetworkResource r : db.list("from NetworkResource r where r.environmentId = :env order by r.id", NetworkResource.class)) resources.put(r.getId(), r);
        Map<String, List<InfraService>> services = new HashMap<>();
        for (InfraService s : db.list("from InfraService s where s.environmentId = :env order by s.id", InfraService.class))
            services.computeIfAbsent(s.getResourceId(), k -> new ArrayList<>()).add(s);
        Map<String, Printer> printers = new LinkedHashMap<>();
        for (Printer p : db.list("from Printer p where p.environmentId = :env order by p.id", Printer.class)) printers.put(p.getId(), p);
        Map<String, String> locations = new HashMap<>();
        for (Object[] row : db.list("select e.id, e.officeLocation from Employee e where e.environmentId = :env", Object[].class)) locations.put((String) row[0], (String) row[1]);
        Map<String, Workstation> devices = new LinkedHashMap<>();
        for (Device d : db.list("from Device d where d.environmentId = :env and d.retired = false order by d.id", Device.class)) {
            boolean has = d.getAssignedEmployeeId() != null && locations.containsKey(d.getAssignedEmployeeId());
            devices.put(d.getId(), new Workstation(d, has ? locations.get(d.getAssignedEmployeeId()) : null, has));
        }
        List<ShareRow> shares = db.list("from FileShare s where s.environmentId = :env order by s.id", FileShare.class).stream()
                .map(s -> new ShareRow(s.getId(), s.getName(), s.getServer(), s.isEnabled())).toList();
        Map<String, VolumeUsage> volumes = new HashMap<>();
        for (NetworkResource r : resources.values()) if ("FILE_SERVER".equals(r.getType())) volumes.put(r.getName(), files.volumeUsage(r.getName()));
        Instant since = now.minusMillis(15 * 60_000);
        Map<String, Integer> accessFailures = new HashMap<>();
        for (Object[] f : db.list("select l.shareId, count(l) from ShareAccessLog l where l.environmentId = :env and l.at >= :since and l.result in ('DENIED', 'FAILED')"
                + " group by l.shareId", Object[].class, "since", since)) {
            String server = shares.stream().filter(s -> s.id().equals(f[0])).map(ShareRow::server).findFirst().orElse(null);
            if (server != null) accessFailures.merge(server, ((Number) f[1]).intValue(), Integer::sum);
        }
        List<Workstation> win = devices.values().stream()
                .filter(w -> "WINDOWS_LAPTOP".equals(w.device().getDeviceType()) || "WINDOWS_DESKTOP".equals(w.device().getDeviceType())).toList();
        List<String> online = win.stream().filter(w -> "ONLINE".equals(w.device().getOnlineStatus())).map(Workstation::location).toList();
        int leases = (int) win.stream().filter(w -> !w.device().isStaticIp() && w.device().getIpAddress() != null && !w.device().getIpAddress().isEmpty()).count();
        return new World(now, now.toEpochMilli(), topo, outages, resources, services, printers, devices, online, volumes, shares, accessFailures, leases);
    }

    record Reading(String status, Double value, Double value2, String message) {
    }

    private static boolean healthyService(InfraService s) {
        return s != null && "Running".equals(s.getStatus()) && (s.getBlocker() == null || s.getBlocker().isEmpty());
    }

    private static boolean has(String s) {
        return s != null && !s.isEmpty();
    }

    private static String thresholdStatus(MonitorSensor sensor, double value) {
        if (sensor.getCritThreshold() != null && value >= sensor.getCritThreshold()) return "DOWN";
        if (sensor.getWarnThreshold() != null && value >= sensor.getWarnThreshold()) return "WARNING";
        return "UP";
    }

    /** Clients whose traffic crosses this resource on the way to the data center. */
    private static int clientsThrough(World w, String name) {
        Set<String> below = new HashSet<>();
        Topology.Node node = w.topo().byName().get(name);
        if (node == null) return 0;
        Deque<String> stack = new ArrayDeque<>(List.of(node.id()));
        while (!stack.isEmpty()) {
            String id = stack.pop();
            Topology.Node nd = w.topo().byId().get(id);
            if (nd == null || below.contains(nd.name())) continue;
            below.add(nd.name());
            for (Topology.Node c : w.topo().children(id)) stack.push(c.id());
        }
        return (int) w.onlineClients().stream().filter(loc -> below.contains(Topology.siteSwitchFor(loc))).count();
    }

    record Load(int clients, double cpu, double mem, boolean thrashing) {
    }

    private static Load serverLoad(World w, NetworkResource r, List<InfraService> services) {
        Topology.PathResult reach = w.topo().fromProbe(r.getName());
        int clients = reach.ok() ? (int) w.onlineClients().stream().filter(loc -> w.topo().fromSite(loc, r.getName()).ok()).count() : 0;
        boolean thrashing = services.stream().anyMatch(s -> "Running".equals(s.getStatus()) && has(s.getBlocker()));
        boolean allStopped = !services.isEmpty() && services.stream().allMatch(s -> !"Running".equals(s.getStatus()));
        double base = 6 + hash(r.getId() + ":cpu") * 14;
        double cpu = base + clients * PER_CLIENT.getOrDefault(r.getType(), 0.05) + wave(r.getId() + ":cpu", w.t()) * 6;
        if (thrashing) cpu += 45;
        if (allStopped) cpu *= 0.45;
        double mem = 36 + hash(r.getId() + ":mem") * 20 + clients * 0.05 + wave(r.getId() + ":mem", w.t()) * 3;
        if (thrashing) mem += 24;
        return new Load(clients, round(clamp(cpu)), round(clamp(mem)), thrashing);
    }

    private Reading evaluateResource(MonitorSensor sensor, NetworkResource r, World w) {
        List<InfraService> services = w.services().getOrDefault(r.getId(), List.of());
        Topology.PathResult reach = w.topo().fromProbe(r.getName());
        boolean offline = "Offline".equals(r.getStatus());
        boolean unreachable = offline || !reach.ok();
        String why = offline ? r.getName() + " is offline (no response)." : (reach.reason() != null ? reach.reason() : "No route: " + reach.brokenAt() + " is down.");
        InfraService svc = has(sensor.getTarget()) ? services.stream().filter(s -> s.getName().equals(sensor.getTarget())).findFirst().orElse(null) : null;
        switch (sensor.getType()) {
            case "PING": {
                if (unreachable) return new Reading("DOWN", null, 100.0, "Request timed out. " + why);
                double load = Topology.NETWORK_TYPES.contains(r.getType()) ? 10 : serverLoad(w, r, services).cpu();
                // A stopped service marks the server Degraded but doesn't touch its network path.
                boolean degraded = "Degraded".equals(r.getStatus()) && services.stream().allMatch(x -> "Running".equals(x.getStatus()));
                double ms = round(0.3 + reach.hops() * 0.45 + (load / 100) * 1.4 + wave(r.getId() + ":ping", w.t()) * 0.7 + (degraded ? 18 : 0), 2);
                double loss = degraded ? 4 : 0;
                String st = thresholdStatus(sensor, ms);
                return new Reading("UP".equals(st) && loss != 0 ? "WARNING" : st, ms, loss,
                        n(ms) + " ms, " + n(loss) + "% packet loss" + (degraded ? " (" + r.getName() + " is degraded)" : ""));
            }
            case "CPU":
            case "MEMORY": {
                if (unreachable) return new Reading("DOWN", null, null, "No data: " + why);
                Load l = serverLoad(w, r, services);
                boolean cpu = "CPU".equals(sensor.getType());
                double v = cpu ? l.cpu() : l.mem();
                String st = thresholdStatus(sensor, v);
                int totalGB = "FILE_SERVER".equals(r.getType()) ? 32 : 16;
                return new Reading(st, v, cpu ? null : round(totalGB * (1 - v / 100), 2),
                        cpu ? n(v) + "% average load across cores" + (l.thrashing() ? " — a service is crash-looping" : "")
                                : n(v) + "% used (" + n(round(totalGB * (1 - v / 100), 1)) + " GB available of " + totalGB + " GB)");
            }
            case "DISK": {
                if (unreachable) return new Reading("DOWN", null, null, "No data: " + why);
                InfraService logFull = services.stream().filter(s -> "clear-log-volume".equals(s.getBlockerFix()) && has(s.getBlocker())).findFirst().orElse(null);
                if (logFull != null) return new Reading("DOWN", 99.6, 0.2, "Log volume full: " + logFull.getBlocker());
                VolumeUsage v = w.volumes().get(r.getName());
                double cap = r.getDiskCapacityGB() != null ? r.getDiskCapacityGB() : 0;
                double used = v != null ? v.usedGB() : (r.getDiskSystemUsedGB() != null ? r.getDiskSystemUsedGB() : 0);
                double pct = cap != 0 ? round((used / cap) * 100) : 0;
                double free = round(Math.max(0, cap - used), 2);
                return new Reading(thresholdStatus(sensor, pct), pct, free, n(pct) + "% used, " + n(free) + " GB free of " + n(cap) + " GB");
            }
            case "NIC": {
                if (offline) return new Reading("DOWN", null, null, "Interface down: " + r.getName() + " is offline.");
                InfraService uplink = services.stream().filter(s -> "Uplink".equals(s.getName())).findFirst().orElse(null);
                if (uplink != null && !healthyService(uplink))
                    return new Reading("DOWN", 0.0, (double) (1200 + Math.round(wave(r.getId() + ":err", w.t()) * 300)), uplink.getDisplayName() + " is down (link errors, no traffic).");
                if (!reach.ok()) return new Reading("DOWN", null, null, "No data: " + why);
                double clients = clientsThrough(w, r.getName()) + ("ROUTER".equals(r.getType()) ? w.onlineClients().size() * 0.3 : 0);
                double pct = round(clamp(2 + clients * 0.35 + wave(r.getId() + ":nic", w.t()) * 6));
                return new Reading(thresholdStatus(sensor, pct), pct, 0.0, n(pct) + "% of 1 Gbit/s (" + n(round(pct * 10, 0)) + " Mbit/s), 0 errors");
            }
            case "DNS": {
                if (unreachable) return new Reading("DOWN", null, null, "Resolution failed: " + why);
                if (!healthyService(svc))
                    return new Reading("DOWN", null, null, "Resolution failed: " + (svc != null ? svc.getDisplayName() : "DNS Server") + " "
                            + (svc != null && "Running".equals(svc.getStatus()) ? "won't stay up (" + svc.getBlocker() + ")" : "is stopped") + ".");
                double ms = round(1.5 + wave(r.getId() + ":dns", w.t()) * 3, 2);
                return new Reading(thresholdStatus(sensor, ms), ms, null, "Resolved the domain controllers' SRV records in " + n(ms) + " ms");
            }
            case "DHCP": {
                if (unreachable) return new Reading("DOWN", null, null, "No response: " + why);
                if (!healthyService(svc))
                    return new Reading("DOWN", null, null, "DHCP Server service "
                            + (svc != null && "Running".equals(svc.getStatus()) ? "is failing: " + svc.getBlocker() : "is stopped") + "; no leases are being offered.");
                double pct = round(((double) w.dhcpLeases() / DHCP_SCOPE_SIZE) * 100);
                int free = DHCP_SCOPE_SIZE - w.dhcpLeases();
                return new Reading(thresholdStatus(sensor, pct), pct, (double) free, w.dhcpLeases() + " of " + DHCP_SCOPE_SIZE + " addresses leased (" + free + " available)");
            }
            case "SERVICE":
            case "SMB": {
                if (unreachable) return new Reading("DOWN", null, null, "Can't query the service: " + why);
                if (svc == null) return new Reading("UNKNOWN", null, null, sensor.getTarget() + " isn't installed on " + r.getName() + ".");
                if (!"Running".equals(svc.getStatus())) return new Reading("DOWN", 0.0, null, svc.getDisplayName() + " is stopped.");
                if (has(svc.getBlocker())) return new Reading("WARNING", 1.0, null, svc.getDisplayName() + " is running but failing: " + svc.getBlocker());
                return new Reading("UP", 1.0, null, svc.getDisplayName() + " is running.");
            }
            case "SHARES": {
                List<ShareRow> mine = w.shares().stream().filter(s -> s.server().equals(r.getName())).toList();
                int errors = w.accessFailures().getOrDefault(r.getName(), 0);
                InfraService smb = services.stream().filter(s -> "LanmanServer".equals(s.getName())).findFirst().orElse(null);
                if (unreachable || !healthyService(smb))
                    return new Reading("DOWN", 0.0, (double) errors, "0 of " + mine.size() + " shares available: " + (unreachable ? why : "the Server (SMB) service isn't running."));
                List<ShareRow> off = mine.stream().filter(s -> !s.enabled()).toList();
                VolumeUsage vol = w.volumes().get(r.getName());
                boolean full = vol != null && vol.freeGB() != null && vol.freeGB() < 0.5;
                String status = full ? "DOWN" : !off.isEmpty() ? "WARNING" : "UP";
                int available = mine.size() - off.size();
                return new Reading(status, (double) available, (double) errors, available + " of " + mine.size() + " shares available"
                        + (off.isEmpty() ? "" : " (disabled: " + off.stream().map(ShareRow::name).collect(Collectors.joining(", ")) + ")")
                        + (full ? "; volume D: is full — writes fail" : "") + "; " + errors + " failed or denied access attempt(s) in the last 15 minutes");
            }
            case "DNS_RECORD": {
                if (w.outages().dnsDown()) return new Reading("DOWN", null, null, "No DNS server answered for " + r.getName() + ".");
                if (has(r.getDnsRecordIp()) && !r.getDnsRecordIp().equals(r.getIpAddress()))
                    return new Reading("DOWN", null, null, r.getName() + " resolves to " + r.getDnsRecordIp() + ", but the server is at " + r.getIpAddress() + " (stale A record).");
                return new Reading("UP", null, null, r.getName() + " resolves to " + r.getIpAddress() + ".");
            }
            default:
                return new Reading("UNKNOWN", null, null, sensor.getType() + " sensors aren't supported on " + r.getName() + ".");
        }
    }

    private static String reachReason(Topology.PathResult reach) {
        return reach.reason() != null ? reach.reason() : reach.brokenAt() + " is down";
    }

    private static Reading evaluatePrinter(MonitorSensor sensor, Printer p, World w) {
        Topology.PathResult reach = w.topo().fromProbe(Topology.siteSwitchFor(p.getLocation()));
        boolean offline = "Offline".equals(p.getStatus());
        double queued = p.getQueuedJobs();
        if ("PING".equals(sensor.getType())) {
            if (!reach.ok()) return new Reading("DOWN", null, 100.0, "Request timed out: " + reachReason(reach) + ".");
            if (offline) return new Reading("DOWN", null, 100.0, "Request timed out: " + p.getName() + " (" + p.getIpAddress() + ") is offline.");
            double ms = round(0.8 + reach.hops() * 0.5 + wave(p.getId() + ":ping", w.t()), 2);
            return new Reading(thresholdStatus(sensor, ms), ms, 0.0, n(ms) + " ms, 0% packet loss");
        }
        if ("PRINTER".equals(sensor.getType())) {
            if (!reach.ok() || offline) return new Reading("DOWN", 0.0, queued, p.getName() + " isn't responding (SNMP).");
            if (!p.isSpoolerRunning()) return new Reading("DOWN", 0.0, queued, "Print queue stopped; " + p.getQueuedJobs() + " job(s) waiting.");
            if ("Error".equals(p.getStatus())) return new Reading("DOWN", 0.0, queued, "Printer error. " + p.getQueuedJobs() + " job(s) waiting.");
            if ("Out of Paper".equals(p.getConsumablesStatus())) return new Reading("WARNING", 1.0, queued, "Paper: tray empty. " + p.getQueuedJobs() + " job(s) waiting.");
            if ("Low Toner".equals(p.getConsumablesStatus()) || "Low Toner".equals(p.getStatus())) return new Reading("WARNING", 1.0, queued, "Toner low (replace soon). Paper OK.");
            if ("Needs Maintenance".equals(p.getConsumablesStatus())) return new Reading("WARNING", 1.0, queued, "Maintenance kit required.");
            return new Reading("UP", 1.0, queued, "Ready. Paper OK, toner OK, " + p.getQueuedJobs() + " job(s) queued.");
        }
        return new Reading("UNKNOWN", null, null, "Not supported for printers.");
    }

    private static Reading evaluateDevice(MonitorSensor sensor, Workstation ws, World w) {
        Device d = ws.device();
        Topology.PathResult reach = w.topo().fromProbe(Topology.siteSwitchFor(ws.location()));
        if ("PING".equals(sensor.getType())) {
            if (!"ONLINE".equals(d.getOnlineStatus()))
                return new Reading("DOWN", null, 100.0, "Request timed out: " + d.getHostname() + " is " + d.getOnlineStatus().toLowerCase(java.util.Locale.ROOT) + ".");
            if (!reach.ok()) return new Reading("DOWN", null, 100.0, "Request timed out: " + reachReason(reach) + ".");
            double ms = round(0.9 + reach.hops() * 0.5 + wave(d.getId() + ":ping", w.t()) * 1.5, 2);
            return new Reading(thresholdStatus(sensor, ms), ms, 0.0, n(ms) + " ms, 0% packet loss");
        }
        if ("DISK".equals(sensor.getType())) {
            if (!"ONLINE".equals(d.getOnlineStatus()) || !reach.ok()) return new Reading("DOWN", null, null, "No data: " + d.getHostname() + " isn't reachable.");
            double cap = d.getStorageGB() - 0.85;
            // Same model as Disk Management (workstationService.listVolumes).
            double used = Math.min(cap - 1, 38 + (hash(d.getId()) * 1e9 % Math.max(1, Math.round(d.getStorageGB() * 0.35))));
            double pct = round((used / cap) * 100);
            return new Reading(thresholdStatus(sensor, pct), pct, round(cap - used, 1), n(pct) + "% used on C:");
        }
        return new Reading("UNKNOWN", null, null, "Not supported for workstations.");
    }

    Reading evaluateSensor(MonitorSensor sensor, MonitorDevice md, World w) {
        if (md.isPaused() || sensor.isPaused())
            return new Reading("PAUSED", null, null, md.isPaused() ? "Paused (device)" + (has(md.getPausedReason()) ? ": " + md.getPausedReason() : "") : "Paused by an administrator");
        if ("RESOURCE".equals(md.getKind())) {
            NetworkResource r = w.resources().get(md.getTargetId());
            return r != null ? evaluateResource(sensor, r, w) : new Reading("UNKNOWN", null, null, "The monitored resource no longer exists.");
        }
        if ("PRINTER".equals(md.getKind())) {
            Printer p = w.printers().get(md.getTargetId());
            return p != null ? evaluatePrinter(sensor, p, w) : new Reading("UNKNOWN", null, null, "The monitored printer no longer exists.");
        }
        Workstation d = w.devices().get(md.getTargetId());
        return d != null ? evaluateDevice(sensor, d, w) : new Reading("UNKNOWN", null, null, "The monitored computer is retired or no longer exists.");
    }

    // ── polling ──

    public record PollResult(int checked, int changed) {
    }

    /** One poll of every sensor in the current environment. Serialized; {@code force} skips the minimum interval. */
    public PollResult pollMonitoring(Instant at, boolean force) {
        Instant now = at.truncatedTo(ChronoUnit.MILLIS);
        PollState state = pollState.computeIfAbsent(Db.env(), k -> new PollState());
        state.lock.lock();
        try {
            if (!force && state.last != null && now.toEpochMilli() - state.last < POLL_MIN_MS) return new PollResult(0, 0);
            state.last = now.toEpochMilli();
            PollResult result = inTx(() -> poll(now));
            boolean prune = state.pruned == null || now.toEpochMilli() - state.pruned > SAMPLE_MS;
            if (prune) {
                state.pruned = now.toEpochMilli();
                inTx(() -> {
                    db.update("delete from SensorSample s where s.environmentId = :env and s.at < :t", "t", now.minusMillis(RETENTION_MS));
                    db.update("delete from ShareAccessLog l where l.environmentId = :env and l.at < :t", "t", now.minusMillis(ACCESS_LOG_RETENTION_MS));
                    db.update("delete from MonitorAlert a where a.environmentId = :env and a.status = 'RECOVERED' and a.recoveredAt < :t", "t", now.minusMillis(7 * 86_400_000L));
                });
            }
            correlateAlerts(now);
            return result;
        } finally {
            state.lock.unlock();
        }
    }

    private PollResult poll(Instant now) {
        if (db.count("select count(d) from MonitorDevice d where d.environmentId = :env") == 0) ensureMonitoring(false);
        List<MonitorDevice> devices = db.list("from MonitorDevice d where d.environmentId = :env order by d.id", MonitorDevice.class);
        Map<String, List<MonitorSensor>> sensors = new HashMap<>();
        // Legacy `include: { sensors: true }` reads through the (monitorDeviceId, type, target) unique index.
        for (MonitorSensor s : db.list("from MonitorSensor s where s.environmentId = :env order by s.id", MonitorSensor.class))
            sensors.computeIfAbsent(s.getMonitorDeviceId(), k -> new ArrayList<>()).add(s);
        sensors.values().forEach(l -> l.sort(Comparator.comparing(MonitorSensor::getType).thenComparing(MonitorSensor::getTarget)));
        World w = loadWorld(now);
        int changed = 0;
        int checked = 0;
        for (MonitorDevice md : devices) {
            for (MonitorSensor s : sensors.getOrDefault(md.getId(), List.of())) {
                checked++;
                Reading r = evaluateSensor(s, md, w);
                boolean statusChanged = !r.status().equals(s.getStatus());
                boolean due = s.getLastSampleAt() == null || now.toEpochMilli() - s.getLastSampleAt().toEpochMilli() >= SAMPLE_MS;
                if (statusChanged) changed++;
                if (statusChanged || due || !Objects.equals(r.message(), s.getMessage())) {
                    s.setStatus(r.status()).setLastValue(r.value()).setLastValue2(r.value2()).setMessage(r.message()).setLastCheckAt(now);
                    if ("UP".equals(r.status())) s.setLastUpAt(now);
                    else if ("DOWN".equals(r.status())) s.setLastDownAt(now);
                    if (statusChanged) s.setStatusSince(now);
                    if (due || statusChanged) s.setLastSampleAt(now);
                }
                if ((due || statusChanged) && !"PAUSED".equals(r.status()))
                    db.em().createNativeQuery("INSERT INTO sensor_sample (environment_id, sensor_id, at, value, value2, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                            .setParameter(1, Db.env()).setParameter(2, s.getId()).setParameter(3, now).setParameter(4, r.value()).setParameter(5, r.value2())
                            .setParameter(6, r.status()).executeUpdate();
                if (!"PAUSED".equals(r.status()) && !"UNKNOWN".equals(r.status())) reconcileAlert(s, md, r, now);
            }
        }
        db.flush();
        return new PollResult(checked, changed);
    }

    private void reconcileAlert(MonitorSensor s, MonitorDevice md, Reading r, Instant now) {
        MonitorAlert active = db.first("from MonitorAlert a where a.environmentId = :env and a.sensorId = :s and a.status = 'ACTIVE' order by a.id", MonitorAlert.class, "s",
                s.getId()).orElse(null);
        if ("UP".equals(r.status())) {
            if (active != null)
                active.setStatus("RECOVERED").setRecoveredAt(now).setLastValue(r.value())
                        .setDiagnostic(((active.getDiagnostic() != null ? active.getDiagnostic() : "") + "\nRecovered: " + r.message()).strip());
            return;
        }
        // Workstations going offline are routine: a warning, not a critical alarm.
        String severity = "DOWN".equals(r.status()) && !"DEVICE".equals(md.getKind()) ? "CRITICAL" : "WARNING";
        String message = s.getName() + " on " + md.getName() + ": " + ("DOWN".equals(r.status()) ? "Down" : "Warning");
        if (active == null) {
            db.persist(new MonitorAlert(Db.env(), Ids.newId()).setSensorId(s.getId()).setDeviceName(md.getName()).setSensorName(s.getName()).setTargetKind(md.getKind())
                    .setTargetId(md.getTargetId()).setSeverity(severity).setMessage(message).setDiagnostic(r.message()).setLastValue(r.value()).setStartedAt(now));
            db.flush();
        } else if (!severity.equals(active.getSeverity()) || !Objects.equals(active.getDiagnostic(), r.message())) {
            active.setSeverity("CRITICAL".equals(severity) || "CRITICAL".equals(active.getSeverity()) ? "CRITICAL" : "WARNING").setMessage(message).setDiagnostic(r.message())
                    .setLastValue(r.value());
        }
    }

    // ── correlation with tickets and major incidents ──

    record DependentTicket(String id, String number, String status, String shortDescription, String requestingEmployeeId, String majorIncidentId) {
    }

    /** Open tickets whose fix depends on this resource (directly, or through a share it hosts). Call inside a transaction. */
    List<DependentTicket> ticketsDependingOn(String resourceId) {
        NetworkResource r = db.find(NetworkResource.class, resourceId);
        if (r == null) return List.of();
        Topology topo = infra.loadTopology();
        // Everything behind this device on the network.
        Set<String> behind = new LinkedHashSet<>(List.of(r.getId()));
        Deque<String> stack = new ArrayDeque<>(List.of(r.getId()));
        while (!stack.isEmpty())
            for (Topology.Node c : topo.children(stack.pop()))
                if (behind.add(c.id())) stack.push(c.id());
        List<String> names = behind.stream().map(id -> topo.byId().get(id)).filter(Objects::nonNull).map(Topology.Node::name).toList();
        List<String> keys = new ArrayList<>(behind);
        if (!names.isEmpty())
            keys.addAll(db.list("select s.id from FileShare s where s.environmentId = :env and s.server in :n order by s.id", String.class, "n", names));
        return db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status in :st and t.resolutionCheck is not null order by t.id", Ticket.class,
                "st", OPEN_TICKET).stream().filter(t -> keys.stream().anyMatch(k -> t.getResolutionCheck().contains(k)))
                .map(t -> new DependentTicket(t.getId(), t.getNumber(), t.getStatus(), t.getShortDescription(), t.getRequestingEmployeeId(), t.getMajorIncidentId())).toList();
    }

    record Root(NetworkResource resource, String check, String what) {
    }

    /** What actually has to be fixed for a down resource: the first failed device on its path, or its stopped services. */
    Root rootFor(String resourceId) {
        NetworkResource r = db.find(NetworkResource.class, resourceId);
        if (r == null) return null;
        Topology.PathResult path = infra.loadTopology().fromProbe(r.getName());
        NetworkResource culprit = !path.ok() && has(path.brokenAt()) && !path.brokenAt().equals(r.getName())
                ? db.first("from NetworkResource x where x.environmentId = :env and x.name = :n", NetworkResource.class, "n", path.brokenAt()).orElse(null)
                : r;
        if (culprit == null) return null;
        if ("Offline".equals(culprit.getStatus())) return new Root(culprit, "network_resource_online:" + culprit.getId(), culprit.getName() + " is offline");
        List<InfraService> bad = servicesOf(culprit.getId()).stream().filter(s -> !"Running".equals(s.getStatus()) || has(s.getBlocker())).toList();
        if (bad.isEmpty()) return null;
        return new Root(culprit, bad.stream().map(s -> "infra_service_running:" + culprit.getId() + ":" + s.getName()).collect(Collectors.joining("&&")),
                bad.stream().map(InfraService::getDisplayName).collect(Collectors.joining(", ")) + " on " + culprit.getName() + " "
                        + (bad.stream().anyMatch(s -> !"Running".equals(s.getStatus())) ? "stopped" : "failing"));
    }

    private void correlateAlerts(Instant now) {
        List<String> resourceIds = inTx(() -> db.list("select a.targetId from MonitorAlert a where a.environmentId = :env and a.status = 'ACTIVE' and a.severity = 'CRITICAL'"
                + " and a.targetKind = 'RESOURCE' order by a.id", String.class).stream().distinct().toList());
        for (String resourceId : resourceIds) {
            record Plan(Root root, List<DependentTicket> tickets) {
            }
            Plan plan = inTx(() -> {
                Root root = rootFor(resourceId);
                if (root == null) return null;
                MajorIncident open = db.first("from MajorIncident i where i.environmentId = :env and i.status in :st and (locate(lower(:a), lower(i.rootCheck)) > 0"
                        + " or locate(lower(:b), lower(i.rootCheck)) > 0) order by i.id", MajorIncident.class, "st", OPEN_INCIDENT, "a", root.resource().getId(), "b", resourceId)
                        .orElse(null);
                if (open != null)
                    db.update("update MonitorAlert a set a.majorIncidentId = :i where a.environmentId = :env and a.targetId = :t and a.status = 'ACTIVE' and a.majorIncidentId is null",
                            "i", open.getId(), "t", resourceId);
                List<DependentTicket> tickets = ticketsDependingOn(root.resource().getId()).stream().filter(t -> t.majorIncidentId() == null).toList();
                long reporters = tickets.stream().map(DependentTicket::requestingEmployeeId).distinct().count();
                // Fewer reports than an outage needs are only linked to an incident about the cause itself (the one
                // createMonitoringIncident links to). `open` can be about the alerting device while the cause is upstream.
                boolean aboutCause = open != null && open.getRootCheck().toLowerCase(java.util.Locale.ROOT).contains(root.resource().getId().toLowerCase(java.util.Locale.ROOT))
                        || db.first("select i.id from MajorIncident i where i.environmentId = :env and i.status in :st and locate(lower(:a), lower(i.rootCheck)) > 0",
                                String.class, "st", OPEN_INCIDENT, "a", root.resource().getId()).isPresent();
                if (reporters < CORRELATION_MIN_REPORTERS && !aboutCause) return null;
                if (tickets.isEmpty()) return null;
                return new Plan(root, tickets);
            });
            if (plan == null) continue;
            NetworkResource res = plan.root().resource();
            boolean fileServer = "FILE_SERVER".equals(res.getType());
            MajorIncident inc = incidents.createMonitoringIncident(res.getId(), plan.root().check(),
                    "Multiple reports: " + (fileServer ? "shared drives unavailable" : "services unavailable") + " (" + res.getName() + ")",
                    plan.root().what() + ", so everything that depends on it is unavailable.",
                    List.of(fileServer ? "File shares" : res.getType().replace("_", " ").toLowerCase(java.util.Locale.ROOT)),
                    plan.tickets().stream().map(DependentTicket::id).toList(), systemOperators.system(), now);
            if (inc != null)
                inTx(() -> {
                    db.update("update MonitorAlert a set a.majorIncidentId = :i where a.environmentId = :env and a.targetId in :t and a.status = 'ACTIVE'", "i", inc.getId(), "t",
                            List.of(resourceId, res.getId()));
                });
        }
    }

    // ── read models ──

    private static String worst(List<String> statuses) {
        String w = "UP";
        for (String s : statuses) if (STATUS_RANK.getOrDefault(s, 99) < STATUS_RANK.getOrDefault(w, 99)) w = s;
        return w;
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    ObjectNode shapeSensor(MonitorSensor s) {
        ObjectNode o = mapper.createObjectNode();
        o.put("id", s.getId()).put("type", s.getType()).put("name", s.getName()).put("target", s.getTarget()).put("unit", s.getUnit()).put("status", s.getStatus());
        o.put("lastValue", s.getLastValue()).put("lastValue2", s.getLastValue2()).put("message", s.getMessage()).put("warnThreshold", s.getWarnThreshold())
                .put("critThreshold", s.getCritThreshold()).put("paused", s.isPaused());
        o.put("lastCheckAt", iso(s.getLastCheckAt())).put("lastUpAt", iso(s.getLastUpAt())).put("lastDownAt", iso(s.getLastDownAt())).put("statusSince", iso(s.getStatusSince()));
        o.put("configurable", THRESHOLD_TYPES.contains(s.getType()));
        return o;
    }

    ObjectNode shapeAlert(MonitorAlert a) {
        ObjectNode o = mapper.createObjectNode();
        o.put("id", a.getId()).put("sensorId", a.getSensorId()).put("deviceName", a.getDeviceName()).put("sensorName", a.getSensorName()).put("targetKind", a.getTargetKind())
                .put("targetId", a.getTargetId()).put("severity", a.getSeverity()).put("status", a.getStatus()).put("message", a.getMessage()).put("diagnostic", a.getDiagnostic())
                .put("lastValue", a.getLastValue()).put("startedAt", iso(a.getStartedAt())).put("recoveredAt", iso(a.getRecoveredAt()))
                .put("acknowledgedAt", iso(a.getAcknowledgedAt())).put("acknowledgedByName", a.getAcknowledgedByName()).put("ackNote", a.getAckNote())
                .put("majorIncidentId", a.getMajorIncidentId()).put("ticketId", a.getTicketId());
        return o;
    }

    private static double round1(double v) {
        return Math.floor(v * 10 + 0.5) / 10;
    }

    public ObjectNode monitoringDashboard() {
        Instant now = Instant.now().truncatedTo(ChronoUnit.MILLIS);
        pollMonitoring(now, false);
        return inTx(() -> {
            List<MonitorDevice> devices = new ArrayList<>(db.list("from MonitorDevice d where d.environmentId = :env order by d.id", MonitorDevice.class));
            devices.sort(Comparator.comparing(MonitorDevice::getGroupName).thenComparing(MonitorDevice::getName));
            Map<String, List<MonitorSensor>> byDevice = new HashMap<>();
            List<MonitorSensor> all = new ArrayList<>(db.list("from MonitorSensor s where s.environmentId = :env order by s.id", MonitorSensor.class));
            all.sort(Comparator.comparing(MonitorSensor::getType).thenComparing(MonitorSensor::getName));
            for (MonitorSensor s : all) byDevice.computeIfAbsent(s.getMonitorDeviceId(), k -> new ArrayList<>()).add(s);
            List<MonitorSensor> sensors = devices.stream().flatMap(d -> byDevice.getOrDefault(d.getId(), List.of()).stream()).toList();
            java.util.function.ToLongFunction<String> count = st -> sensors.stream().filter(s -> s.getStatus().equals(st)).count();
            List<MonitorAlert> alerts = new ArrayList<>(db.list("from MonitorAlert a where a.environmentId = :env and a.status = 'ACTIVE' order by a.id", MonitorAlert.class));
            alerts.sort(Comparator.comparing(MonitorAlert::getSeverity).thenComparing(MonitorAlert::getStartedAt, Comparator.reverseOrder()));
            List<MonitorAlert> recent = db.top(10, "from MonitorAlert a where a.environmentId = :env and a.status = 'RECOVERED' order by a.recoveredAt desc, a.id", MonitorAlert.class);
            Instant since = now.minusMillis(RETENTION_MS);
            long total = db.count("select count(s) from SensorSample s where s.environmentId = :env and s.at >= :since", "since", since);
            long down = db.count("select count(s) from SensorSample s where s.environmentId = :env and s.at >= :since and s.status = 'DOWN'", "since", since);
            List<String> pingIds = sensors.stream().filter(s -> "PING".equals(s.getType())).map(MonitorSensor::getId).toList();

            ObjectNode out = mapper.createObjectNode();
            out.put("polledAt", iso(now));
            ObjectNode totals = out.putObject("totals");
            totals.put("devices", devices.size()).put("sensors", sensors.size()).put("up", count.applyAsLong("UP")).put("down", count.applyAsLong("DOWN"))
                    .put("warning", count.applyAsLong("WARNING")).put("paused", count.applyAsLong("PAUSED")).put("unknown", count.applyAsLong("UNKNOWN"));
            out.put("health", sensors.isEmpty() ? 100 : round1((double) count.applyAsLong("UP") / Math.max(1, sensors.size() - count.applyAsLong("PAUSED")) * 100));
            if (total == 0) out.putNull("availability");
            else out.put("availability", Math.floor(((double) (total - down) / total) * 10000 + 0.5) / 100);
            ObjectNode al = out.putObject("alerts");
            al.put("active", alerts.size()).put("unacknowledged", alerts.stream().filter(a -> a.getAcknowledgedAt() == null).count());
            ArrayNode list = al.putArray("list");
            alerts.forEach(a -> list.add(shapeAlert(a)));
            ArrayNode recentOut = out.putArray("recentOutages");
            recent.forEach(a -> recentOut.add(shapeAlert(a)));
            out.set("availabilityHistory", availabilityBuckets(pingIds, since, now));

            // site → group → devices, in device order
            Map<String, Map<String, List<MonitorDevice>>> groups = new LinkedHashMap<>();
            for (MonitorDevice d : devices) groups.computeIfAbsent(d.getSite(), k -> new LinkedHashMap<>()).computeIfAbsent(d.getGroupName(), k -> new ArrayList<>()).add(d);
            java.util.function.Function<MonitorDevice, String> deviceStatus = d -> d.isPaused() ? "PAUSED"
                    : worst(byDevice.getOrDefault(d.getId(), List.of()).stream().map(MonitorSensor::getStatus).toList());
            List<String> sites = new ArrayList<>(groups.keySet());
            sites.sort((a, b) -> "Headquarters".equals(a) ? -1 : "Headquarters".equals(b) ? 1 : a.compareTo(b));
            ArrayNode tree = out.putArray("tree");
            for (String site : sites) {
                ObjectNode so = tree.addObject();
                so.put("site", site);
                ArrayNode gs = so.putArray("groups");
                List<String> names = new ArrayList<>(groups.get(site).keySet());
                names.sort(Comparator.comparingInt(GROUP_ORDER::indexOf));
                for (String name : names) {
                    List<MonitorDevice> ds = groups.get(site).get(name);
                    ObjectNode go = gs.addObject();
                    go.put("name", name).put("status", worst(ds.stream().map(deviceStatus).toList()));
                    ArrayNode dl = go.putArray("devices");
                    for (MonitorDevice d : ds) {
                        List<MonitorSensor> ss = byDevice.getOrDefault(d.getId(), List.of());
                        ObjectNode o = dl.addObject();
                        o.put("id", d.getId()).put("name", d.getName()).put("kind", d.getKind()).put("targetId", d.getTargetId()).put("groupName", d.getGroupName())
                                .put("site", d.getSite()).put("paused", d.isPaused()).put("status", deviceStatus.apply(d));
                        o.putObject("counts").put("up", ss.stream().filter(s -> "UP".equals(s.getStatus())).count())
                                .put("down", ss.stream().filter(s -> "DOWN".equals(s.getStatus())).count())
                                .put("warning", ss.stream().filter(s -> "WARNING".equals(s.getStatus())).count())
                                .put("other", ss.stream().filter(s -> "PAUSED".equals(s.getStatus()) || "UNKNOWN".equals(s.getStatus())).count());
                        ArrayNode sl = o.putArray("sensors");
                        ss.forEach(s -> sl.add(shapeSensor(s)));
                    }
                }
            }
            return out;
        });
    }

    private ArrayNode availabilityBuckets(List<String> sensorIds, Instant since, Instant now) {
        ArrayNode out = mapper.createArrayNode();
        if (sensorIds.isEmpty()) return out;
        List<Object[]> rows = db.list("select s.at, s.status from SensorSample s where s.environmentId = :env and s.sensorId in :ids and s.at >= :since", Object[].class, "ids",
                sensorIds, "since", since);
        long size = 10 * 60_000L;
        for (long t = Math.floorDiv(since.toEpochMilli(), size) * size; t <= now.toEpochMilli(); t += size) {
            long from = t;
            List<Object[]> in = rows.stream().filter(r -> ((Instant) r[0]).toEpochMilli() >= from && ((Instant) r[0]).toEpochMilli() < from + size).toList();
            ObjectNode b = out.addObject().put("at", iso(Instant.ofEpochMilli(t)));
            if (in.isEmpty()) b.putNull("availability");
            else b.put("availability", round1((double) in.stream().filter(r -> !"DOWN".equals(r[1])).count() / in.size() * 100));
        }
        return out;
    }

    public ObjectNode sensorDetail(String sensorId, long rangeMs) {
        Instant now = Instant.now();
        return inTx(() -> {
            MonitorSensor s = db.find(MonitorSensor.class, sensorId);
            if (s == null) throw ApiException.status(404, "No MonitorSensor found");
            MonitorDevice md = db.require(MonitorDevice.class, s.getMonitorDeviceId(), "MonitorDevice");
            List<Object[]> samples = db.list("select s.at, s.value, s.value2, s.status from SensorSample s where s.environmentId = :env and s.sensorId = :id and s.at >= :since"
                    + " order by s.at, s.id", Object[].class, "id", sensorId, "since", now.minusMillis(rangeMs));
            List<MonitorAlert> alerts = db.top(20, "from MonitorAlert a where a.environmentId = :env and a.sensorId = :id order by a.startedAt desc, a.id", MonitorAlert.class,
                    "id", sensorId);
            Instant lastFailed = db.first("select s.at from SensorSample s where s.environmentId = :env and s.sensorId = :id and s.status = 'DOWN' order by s.at desc, s.id",
                    Instant.class, "id", sensorId).orElse(null);
            ObjectNode out = mapper.createObjectNode();
            out.set("sensor", shapeSensor(s));
            out.putObject("device").put("id", md.getId()).put("name", md.getName()).put("kind", md.getKind()).put("targetId", md.getTargetId())
                    .put("groupName", md.getGroupName()).put("site", md.getSite()).put("paused", md.isPaused());
            out.put("lastFailedCheck", iso(s.getLastDownAt() != null ? s.getLastDownAt() : lastFailed));
            ArrayNode sl = out.putArray("samples");
            for (Object[] x : samples) {
                ObjectNode o = sl.addObject().put("at", iso((Instant) x[0]));
                o.put("value", (Double) x[1]).put("value2", (Double) x[2]).put("status", (String) x[3]);
            }
            ArrayNode ev = out.putArray("events");
            alerts.forEach(a -> ev.add(shapeAlert(a)));
            ObjectNode related = relatedWork(md.getKind(), md.getTargetId());
            out.setAll(related);
            return out;
        });
    }

    /** Tickets and incidents tied to a monitored target. Call inside a transaction. */
    ObjectNode relatedWork(String kind, String targetId) {
        List<DependentTicket> ts = "RESOURCE".equals(kind) ? ticketsDependingOn(targetId)
                : db.top(20, "from Ticket t where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED' and (t.affectedDeviceId = :id"
                        + " or locate(lower(:id), lower(t.resolutionCheck)) > 0) order by t.id", Ticket.class, "id", targetId).stream()
                        .map(t -> new DependentTicket(t.getId(), t.getNumber(), t.getStatus(), t.getShortDescription(), t.getRequestingEmployeeId(), t.getMajorIncidentId()))
                        .toList();
        List<String> incidentIds = ts.stream().map(DependentTicket::majorIncidentId).filter(Objects::nonNull).distinct().toList();
        List<MajorIncident> incs = db.top(10, "from MajorIncident i where i.environmentId = :env and (locate(lower(:id), lower(i.rootCheck)) > 0"
                + (incidentIds.isEmpty() ? "" : " or i.id in :ids") + ") order by i.startedAt desc, i.id", MajorIncident.class,
                incidentIds.isEmpty() ? new Object[] {"id", targetId} : new Object[] {"id", targetId, "ids", incidentIds});
        ObjectNode out = mapper.createObjectNode();
        ArrayNode tl = out.putArray("tickets");
        for (DependentTicket t : ts)
            tl.addObject().put("id", t.id()).put("number", t.number()).put("status", t.status()).put("shortDescription", t.shortDescription())
                    .put("majorIncidentId", t.majorIncidentId());
        ArrayNode il = out.putArray("incidents");
        for (MajorIncident i : incs)
            il.addObject().put("id", i.getId()).put("number", i.getNumber()).put("title", i.getTitle()).put("status", i.getStatus()).put("severity", i.getSeverity())
                    .put("startedAt", iso(i.getStartedAt()));
        return out;
    }

    /** Topology for the map: nodes (network gear, servers, printers grouped by switch) and links with status. */
    public ObjectNode topologyView() {
        Instant now = Instant.now().truncatedTo(ChronoUnit.MILLIS);
        pollMonitoring(now, false);
        return inTx(() -> {
            Topology topo = infra.loadTopology();
            List<MonitorDevice> monitored = db.list("from MonitorDevice d where d.environmentId = :env order by d.id", MonitorDevice.class);
            Map<String, List<String>> statuses = new HashMap<>();
            for (MonitorSensor s : db.list("from MonitorSensor s where s.environmentId = :env order by s.id", MonitorSensor.class))
                statuses.computeIfAbsent(s.getMonitorDeviceId(), k -> new ArrayList<>()).add(s.getStatus());
            java.util.function.BiFunction<String, String, MonitorDevice> find = (kind, id) -> monitored.stream()
                    .filter(d -> d.getKind().equals(kind) && d.getTargetId().equals(id)).findFirst().orElse(null);
            java.util.function.BiFunction<String, String, String> statusOf = (kind, id) -> {
                MonitorDevice m = find.apply(kind, id);
                return m == null ? "UNKNOWN" : m.isPaused() ? "PAUSED" : worst(statuses.getOrDefault(m.getId(), List.of()));
            };
            List<NetworkResource> resources = sortedBy(db.list("from NetworkResource r where r.environmentId = :env order by r.id", NetworkResource.class), NetworkResource::getName);
            List<Printer> printers = sortedBy(db.list("from Printer p where p.environmentId = :env order by p.id", Printer.class), Printer::getName);
            List<ObjectNode> nodes = new ArrayList<>();
            for (NetworkResource r : resources) {
                MonitorDevice m = find.apply("RESOURCE", r.getId());
                nodes.add(mapper.createObjectNode().put("id", r.getId()).put("kind", "RESOURCE").put("name", r.getName()).put("type", r.getType()).put("ip", r.getIpAddress())
                        .put("parentId", r.getUplinkId()).put("status", statusOf.apply("RESOURCE", r.getId())).put("reachable", topo.fromProbe(r.getName()).ok())
                        .put("monitorId", m != null ? m.getId() : null));
            }
            for (Printer p : printers) {
                Topology.Node sw = topo.byName().get(Topology.siteSwitchFor(p.getLocation()));
                MonitorDevice m = find.apply("PRINTER", p.getId());
                nodes.add(mapper.createObjectNode().put("id", p.getId()).put("kind", "PRINTER").put("name", p.getName()).put("type", "PRINTER").put("ip", p.getIpAddress())
                        .put("parentId", sw != null ? sw.id() : null).put("status", statusOf.apply("PRINTER", p.getId()))
                        .put("reachable", sw != null && topo.fromProbe(sw.name()).ok() && !"Offline".equals(p.getStatus())).put("monitorId", m != null ? m.getId() : null));
            }
            // Workstations are summarized per access switch rather than drawn one by one.
            Map<String, String> locations = new HashMap<>();
            for (Object[] row : db.list("select e.id, e.officeLocation from Employee e where e.environmentId = :env", Object[].class)) locations.put((String) row[0], (String) row[1]);
            Map<String, int[]> endpoints = new LinkedHashMap<>();
            for (Device d : workstations()) {
                String sw = Topology.siteSwitchFor(d.getAssignedEmployeeId() != null ? locations.get(d.getAssignedEmployeeId()) : null);
                int[] e = endpoints.computeIfAbsent(sw, k -> new int[3]);
                e[0]++;
                if ("ONLINE".equals(d.getOnlineStatus())) {
                    e[1]++;
                    if (topo.fromProbe(sw).ok()) e[2]++;
                }
            }
            for (Map.Entry<String, int[]> en : endpoints.entrySet()) {
                Topology.Node swNode = topo.byName().get(en.getKey());
                int[] e = en.getValue();
                if (swNode != null)
                    nodes.add(mapper.createObjectNode().put("id", "endpoints:" + swNode.id()).put("kind", "ENDPOINTS").put("name", e[0] + " workstations").put("type", "WORKSTATIONS")
                            .put("ip", "").put("parentId", swNode.id()).put("status", e[2] == e[1] ? (e[1] > 0 ? "UP" : "UNKNOWN") : "DOWN").put("reachable", e[2] > 0)
                            .putNull("monitorId"));
            }
            Map<String, ObjectNode> byId = new LinkedHashMap<>();
            for (ObjectNode nd : nodes) byId.putIfAbsent(nd.path("id").asString(), nd);
            ObjectNode out = mapper.createObjectNode();
            out.put("probe", Topology.PROBE);
            ArrayNode nl = out.putArray("nodes");
            nodes.forEach(nl::add);
            ArrayNode links = out.putArray("links");
            for (ObjectNode nd : nodes) {
                String parentId = nd.path("parentId").isString() ? nd.path("parentId").asString() : null;
                if (parentId == null || parentId.isEmpty() || !byId.containsKey(parentId)) continue;
                ObjectNode parent = byId.get(parentId);
                Topology.Node pNode = topo.byId().get(parent.path("id").asString());
                Topology.Node cNode = topo.byId().get(nd.path("id").asString());
                boolean up = (pNode == null || (pNode.up() && topo.fromProbe(pNode.name()).ok())) && (cNode != null ? cNode.up() : nd.path("reachable").asBoolean());
                links.addObject().put("from", parent.path("id").asString()).put("to", nd.path("id").asString()).put("up", up);
            }
            ObjectNode eps = out.putObject("endpoints");
            endpoints.forEach((k, e) -> eps.putObject(k).put("total", e[0]).put("online", e[1]).put("reachable", e[2]));
            return out;
        });
    }

    // ── administration ──

    public void acknowledgeAlert(String alertId, String note, SimActor actor) {
        inTx(() -> {
            MonitorAlert a = db.find(MonitorAlert.class, alertId);
            if (a == null) throw ApiException.status(404, "Alert not found.");
            if (!"ACTIVE".equals(a.getStatus())) throw ApiException.status(400, "Only active alerts can be acknowledged.");
            if (a.getAcknowledgedAt() != null) throw ApiException.status(409, "Already acknowledged by " + a.getAcknowledgedByName() + ".");
            String n = note != null ? note.strip() : "";
            // Acknowledging records ownership only; the sensor keeps checking the real state.
            a.setAcknowledgedAt(Instant.now()).setAcknowledgedByName(actor.displayName()).setAckNote(n.isEmpty() ? null : n);
            audit.log(actor, "MONITOR_ALERT_ACK", "MonitorAlert", alertId, a.getDeviceName() + " / " + a.getSensorName() + (n.isEmpty() ? "" : ": " + n));
        });
    }

    private static String num(Double v) {
        return v == null ? "none" : LegacyFormat.jsNumber(v);
    }

    /** Thresholds; NaN stands for a value that isn't a number (legacy Number(x) → NaN). */
    public void setSensorThresholds(String sensorId, Double warn, Double crit, SimActor actor) {
        inTx(() -> {
            MonitorSensor s = db.find(MonitorSensor.class, sensorId);
            if (s == null) throw ApiException.status(404, "Sensor not found.");
            MonitorDevice md = db.require(MonitorDevice.class, s.getMonitorDeviceId(), "MonitorDevice");
            if (!THRESHOLD_TYPES.contains(s.getType())) {
                Threshold d = DEFAULT_THRESHOLDS.get(s.getType());
                throw ApiException.status(400, (d != null ? d.label() : s.getType()) + " sensors report state, not a value; there are no thresholds to set.");
            }
            for (Double v : new Double[] {warn, crit})
                if (v != null && (!Double.isFinite(v) || v < 0 || ("%".equals(s.getUnit()) && v > 100)))
                    throw ApiException.status(400, "Thresholds must be " + ("%".equals(s.getUnit()) ? "between 0 and 100" : "positive numbers") + ".");
            if (warn != null && crit != null && warn >= crit) throw ApiException.status(400, "The warning threshold must be below the critical threshold.");
            String was = num(s.getWarnThreshold()) + "/" + num(s.getCritThreshold());
            s.setWarnThreshold(warn).setCritThreshold(crit);
            audit.log(actor, "MONITOR_THRESHOLDS", "MonitorSensor", sensorId, md.getName() + " / " + s.getName() + ": warning " + num(warn) + ", critical " + num(crit) + " (was " + was + ")");
        });
        pollMonitoring(Instant.now(), true);
    }

    public void setPaused(String sensorId, String deviceId, boolean paused, String reason, SimActor actor) {
        inTx(() -> {
            if (has(sensorId)) {
                MonitorSensor s = db.find(MonitorSensor.class, sensorId);
                if (s == null) throw ApiException.status(404, "Sensor not found.");
                MonitorDevice md = db.require(MonitorDevice.class, s.getMonitorDeviceId(), "MonitorDevice");
                s.setPaused(paused);
                audit.log(actor, paused ? "MONITOR_PAUSE" : "MONITOR_RESUME", "MonitorSensor", s.getId(), md.getName() + " / " + s.getName() + (has(reason) ? ": " + reason : ""));
            } else if (has(deviceId)) {
                MonitorDevice d = db.find(MonitorDevice.class, deviceId);
                if (d == null) throw ApiException.status(404, "Monitored device not found.");
                String r = reason != null ? reason.strip() : "";
                d.setPaused(paused).setPausedReason(paused && !r.isEmpty() ? r : null);
                audit.log(actor, paused ? "MONITOR_PAUSE" : "MONITOR_RESUME", "MonitorDevice", d.getId(), d.getName() + (has(reason) ? ": " + reason : ""));
            }
        });
        pollMonitoring(Instant.now(), true);
    }

    /** Targets not yet monitored (for "Add device"). */
    public ArrayNode unmonitoredTargets() {
        return inTx(() -> {
            Set<String> have = db.list("from MonitorDevice d where d.environmentId = :env", MonitorDevice.class).stream().map(d -> d.getKind() + "|" + d.getTargetId())
                    .collect(Collectors.toSet());
            ArrayNode out = mapper.createArrayNode();
            for (NetworkResource r : sortedBy(db.list("from NetworkResource r where r.environmentId = :env order by r.id", NetworkResource.class), NetworkResource::getName))
                if (!have.contains("RESOURCE|" + r.getId()))
                    out.addObject().put("kind", "RESOURCE").put("id", r.getId()).put("name", r.getName()).put("detail", r.getType().replace("_", " ").toLowerCase(java.util.Locale.ROOT));
            for (Printer p : sortedBy(db.list("from Printer p where p.environmentId = :env order by p.id", Printer.class), Printer::getName))
                if (!have.contains("PRINTER|" + p.getId())) out.addObject().put("kind", "PRINTER").put("id", p.getId()).put("name", p.getName()).put("detail", p.getLocation());
            for (Device d : sortedBy(workstations(), Device::getHostname))
                if (!have.contains("DEVICE|" + d.getId()))
                    out.addObject().put("kind", "DEVICE").put("id", d.getId()).put("name", d.getHostname()).put("detail",
                            "WINDOWS_DESKTOP".equals(d.getDeviceType()) ? "desktop" : "laptop");
            return out;
        });
    }

    public MonitorDevice addMonitoredDevice(String kind, String targetId, SimActor actor) {
        MonitorDevice md = inTx(() -> {
            if (!List.of("RESOURCE", "PRINTER", "DEVICE").contains(kind)) throw ApiException.status(400, "Choose a server, network device, printer or workstation.");
            if (findDevice(kind, targetId) != null) throw ApiException.status(409, "That device is already monitored.");
            String name;
            String groupName;
            String site;
            if ("RESOURCE".equals(kind)) {
                NetworkResource r = db.find(NetworkResource.class, targetId);
                if (r == null) throw ApiException.status(404, "Resource not found.");
                name = r.getName();
                groupName = Topology.NETWORK_TYPES.contains(r.getType()) ? "Network Infrastructure" : "Servers";
                site = Topology.siteNameFor(r.getName(), null);
            } else if ("PRINTER".equals(kind)) {
                Printer p = db.find(Printer.class, targetId);
                if (p == null) throw ApiException.status(404, "Printer not found.");
                name = p.getName();
                groupName = "Printers";
                site = Topology.siteNameFor(p.getName(), p.getLocation());
            } else {
                Device d = db.find(Device.class, targetId);
                if (d == null || d.isRetired()) throw ApiException.status(404, "Computer not found.");
                name = d.getHostname();
                groupName = "Workstations";
                site = deviceSite(d);
            }
            MonitorDevice created = db.persist(new MonitorDevice(Db.env(), Ids.newId()).setKind(kind).setTargetId(targetId).setName(name).setGroupName(groupName).setSite(site));
            List<SensorSeed> seeds = supportedSensors(kind, targetId);
            addSensors(created.getId(), "DEVICE".equals(kind) ? seeds.stream().filter(s -> "PING".equals(s.type())).toList() : seeds);
            audit.log(actor, "MONITOR_DEVICE_ADD", "MonitorDevice", created.getId(), name + " (" + groupName + ") with " + seeds.size() + " sensor(s)");
            return created;
        });
        pollMonitoring(Instant.now(), true);
        return md;
    }

    public void addSensor(String monitorDeviceId, String type, String target, SimActor actor) {
        inTx(() -> {
            MonitorDevice md = db.find(MonitorDevice.class, monitorDeviceId);
            if (md == null) throw ApiException.status(404, "Monitored device not found.");
            String t = target != null ? target : "";
            SensorSeed seed = supportedSensors(md.getKind(), md.getTargetId()).stream()
                    .filter(s -> s.type().equals(type) && (s.target() != null ? s.target() : "").equals(t)).findFirst().orElse(null);
            if (seed == null) throw ApiException.status(400, "A " + type + " sensor isn't supported on " + md.getName() + ".");
            if (db.count("select count(s) from MonitorSensor s where s.environmentId = :env and s.monitorDeviceId = :d and s.type = :ty and s.target = :t", "d", md.getId(), "ty",
                    type, "t", t) > 0)
                throw ApiException.status(409, md.getName() + " already has that sensor.");
            addSensors(md.getId(), List.of(seed));
            audit.log(actor, "MONITOR_SENSOR_ADD", "MonitorDevice", md.getId(), md.getName() + ": " + seed.name());
        });
        pollMonitoring(Instant.now(), true);
    }

    public void removeSensor(String sensorId, SimActor actor) {
        inTx(() -> {
            MonitorSensor s = db.find(MonitorSensor.class, sensorId);
            if (s == null) throw ApiException.status(404, "Sensor not found.");
            MonitorDevice md = db.require(MonitorDevice.class, s.getMonitorDeviceId(), "MonitorDevice");
            // Samples go with the sensor (legacy onDelete: Cascade); alerts keep their history.
            db.update("delete from SensorSample x where x.environmentId = :env and x.sensorId = :s", "s", s.getId());
            db.remove(s);
            audit.log(actor, "MONITOR_SENSOR_REMOVE", "MonitorDevice", s.getMonitorDeviceId(), md.getName() + ": " + s.getName() + " (monitoring only; nothing on the device changed)");
        });
    }

    /** Stops monitoring a device. The server/printer/computer itself is untouched; alert history is kept. */
    public void removeMonitoredDevice(String id, SimActor actor) {
        inTx(() -> {
            MonitorDevice d = db.find(MonitorDevice.class, id);
            if (d == null) throw ApiException.status(404, "Monitored device not found.");
            List<String> sensorIds = db.list("select s.id from MonitorSensor s where s.environmentId = :env and s.monitorDeviceId = :d", String.class, "d", id);
            if (!sensorIds.isEmpty()) {
                db.update("delete from SensorSample x where x.environmentId = :env and x.sensorId in :s", "s", sensorIds);
                db.update("delete from MonitorSensor x where x.environmentId = :env and x.id in :s", "s", sensorIds);
            }
            db.remove(d);
            audit.log(actor, "MONITOR_DEVICE_REMOVE", "MonitorDevice", id, d.getName() + ": monitoring removed (the "
                    + ("RESOURCE".equals(d.getKind()) ? "resource" : d.getKind().toLowerCase(java.util.Locale.ROOT)) + " itself is unchanged)");
        });
    }

    /** Opens an incident ticket from an alert, raised by the technician (their own employee record). */
    public Ticket ticketFromAlert(String alertId, SimActor actor) {
        return inTx(() -> {
            MonitorAlert a = db.find(MonitorAlert.class, alertId);
            if (a == null) throw ApiException.status(404, "Alert not found.");
            if (a.getTicketId() != null) {
                Ticket t = db.find(Ticket.class, a.getTicketId());
                throw ApiException.status(409, (t != null ? t.getNumber() : "A ticket") + " already tracks this alert.");
            }
            SimOperator op = db.find(SimOperator.class, actor.id());
            String me = op != null ? engine.employeeIdForOperator(op) : null;
            if (me == null) throw ApiException.status(400, "Your login has no employee record to raise the ticket as.");
            String check;
            String device = null;
            if ("RESOURCE".equals(a.getTargetKind())) {
                Root root = rootFor(a.getTargetId());
                check = root != null ? root.check() : null;
            } else if ("PRINTER".equals(a.getTargetKind())) check = "printer_online:" + a.getTargetId();
            else {
                check = "device_online:" + a.getTargetId();
                device = a.getTargetId();
            }
            if (check == null || validator.validateResolution(check).ok())
                throw ApiException.status(400, "The condition behind this alert has already cleared; there's nothing to raise.");
            SimulationSession session = db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.id", SimulationSession.class)
                    .orElse(null);
            boolean critical = "CRITICAL".equals(a.getSeverity());
            Ticket t = tickets.createTicket(new TicketService.NewTicket("INC", "Monitoring alert: " + a.getSensorName() + " on " + a.getDeviceName(),
                    "Raised from Network Monitoring.\n\n" + a.getMessage() + "\n" + (a.getDiagnostic() != null ? a.getDiagnostic() : "") + "\nAlert started " + iso(a.getStartedAt()) + ".",
                    "PRINTER".equals(a.getTargetKind()) ? "Printing" : "Network", "Monitoring Alert", critical ? "P2" : "P3", "Medium", critical ? "High" : "Medium", me, device, null,
                    null, check, critical ? 8 : 24, "MONITORING_ALERT", session != null ? session.getId() : null), actor);
            a.setTicketId(t.getId());
            return t;
        });
    }

    public ArrayNode listAlerts(String status) {
        return inTx(() -> {
            ArrayNode out = mapper.createArrayNode();
            List<MonitorAlert> rows = status == null ? db.top(200, "from MonitorAlert a where a.environmentId = :env order by a.startedAt desc, a.id", MonitorAlert.class)
                    : db.top(200, "from MonitorAlert a where a.environmentId = :env and a.status = :s order by a.startedAt desc, a.id", MonitorAlert.class, "s", status);
            rows.forEach(a -> out.add(shapeAlert(a)));
            return out;
        });
    }

    /** Admin "Auto-discover": adds anything not yet monitored, then polls. */
    public int discover() {
        int added = inTx(() -> ensureMonitoring(true));
        pollMonitoring(Instant.now(), true);
        return added;
    }
}
