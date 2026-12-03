package io.mrta.simulator.incidents;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceIssue;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EventLogEntry;
import io.mrta.simulator.domain.model.InfraCertificate;
import io.mrta.simulator.domain.model.InfraService;
import io.mrta.simulator.domain.model.MajorIncident;
import io.mrta.simulator.domain.model.MajorIncidentAffected;
import io.mrta.simulator.domain.model.MajorIncidentUpdate;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.scenarios.BuiltScenario;
import io.mrta.simulator.scenarios.Rng;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.scenarios.ScenarioRejected;
import io.mrta.simulator.scenarios.ScenarioTicket;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.SystemOperators;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.function.DoubleSupplier;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;

/**
 * The generating half of majorIncidentService.ts: an outage (a real infrastructure fault from an incident template)
 * reported by several people at once ({@link #startMajorIncident}), the chance of one after each normal arrival
 * ({@link #maybeStartMajorIncident}), and more reports arriving while it's still down ({@link #lateReports}). Every
 * random choice comes from a seeded {@link Rng} consumed in legacy's order, so a seed replays the same incident.
 */
@Service
public class MajorIncidentGenerator {

    static final List<String> OPEN = List.of("INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING");
    private static final Map<String, Integer> SEVERITY_RANK = Map.of("SEV1", 1, "SEV2", 2, "SEV3", 3);
    /** A separate fault on a reporter's computer: stays open after the outage is fixed. */
    private static final List<String> INDEPENDENT_ISSUES = List.of("TEAMS_CACHE", "ONEDRIVE_SYNC", "SEARCH_INDEX", "DISK_FULL");

    private final Db db;
    private final DeviceOps ops;
    private final InfrastructureService infra;
    private final ScenarioEngine engine;
    private final ResolutionValidator validator;
    private final SystemOperators systemOperators;
    private final SimAuditService audit;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;

    public MajorIncidentGenerator(Db db, DeviceOps ops, InfrastructureService infra, ScenarioEngine engine, ResolutionValidator validator, SystemOperators systemOperators,
            SimAuditService audit, ObjectMapper mapper, PlatformTransactionManager txm) {
        this.db = db;
        this.ops = ops;
        this.infra = infra;
        this.engine = engine;
        this.validator = validator;
        this.systemOperators = systemOperators;
        this.audit = audit;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
    }

    // ── catalog ──

    /** INCIDENT_POLICY[difficulty], or null. */
    JsonNode policy(String difficulty) {
        JsonNode p = difficulty == null ? null : ops.cat().path("incidents").path("policy").get(difficulty);
        return p == null || p.isNull() ? null : p;
    }

    private List<JsonNode> templates() {
        List<JsonNode> out = new ArrayList<>();
        for (JsonNode t : ops.cat().path("incidents").path("templates")) out.add(t);
        return out;
    }

    JsonNode template(String id) {
        for (JsonNode t : templates()) if (t.path("id").asString().equals(id)) return t;
        return null;
    }

    private List<JsonNode> eligibleTemplates(String difficulty) {
        JsonNode p = policy(difficulty);
        int max = p.path("maxSeverity").asInt();
        boolean orgWide = p.path("orgWide").asBoolean();
        return templates().stream().filter(t -> SEVERITY_RANK.getOrDefault(t.path("severity").asString(), 0) >= max
                && (orgWide || !"ORG".equals(t.path("scope").path("kind").asString()) || "SEV3".equals(t.path("severity").asString()))).toList();
    }

    // ── people in scope ──

    /** employeeWhere(scope), ordered by id (legacy pool order). Call inside a transaction. */
    private List<Employee> employeesInScope(JsonNode scope) {
        String base = "from Employee e where e.environmentId = :env and e.employmentStatus = 'ACTIVE' and e.adEnabled = true";
        return switch (scope.path("kind").asString()) {
            case "SITE" -> db.list(base + " and e.officeLocation in :site order by e.id", Employee.class, "site", io.mrta.simulator.common.org.Org.siteAliases(scope.path("site").asString()));
            case "DEPARTMENT" -> {
                List<String> names = new ArrayList<>();
                scope.path("departments").forEach(d -> names.add(d.asString()));
                yield db.list(base + " and exists (select 1 from Department d where d.environmentId = :env and d.id = e.departmentId and d.name in :names) order by e.id",
                        Employee.class, "names", names);
            }
            case "VPN_USERS" -> db.list(base + " and exists (select 1 from GroupMembership m, SecurityGroup g where m.environmentId = :env and g.environmentId = :env"
                    + " and m.employeeId = e.id and g.id = m.groupId and g.name in ('VPN-Users', 'VPN-FieldTechs')) order by e.id", Employee.class);
            default -> db.list(base + " order by e.id", Employee.class);
        };
    }

    /** Recomputes the blast radius: people in scope, their computers, their departments. */
    private void recomputeImpact(MajorIncident inc, JsonNode scope) {
        List<Employee> employees = employeesInScope(scope);
        Set<String> departments = new TreeSet<>();
        int devices = 0;
        for (Employee e : employees) {
            if (e.getDepartmentId() != null)
                db.first("select d.name from Department d where d.environmentId = :env and d.id = :id", String.class, "id", e.getDepartmentId()).ifPresent(departments::add);
            devices += (int) db.count("select count(d) from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false", "e", e.getId());
        }
        ArrayNode deps = mapper.createArrayNode();
        departments.forEach(deps::add);
        inc.setAffectedEmployees(employees.size()).setAffectedDevices(devices).setDepartmentsJson(deps.toString());
    }

    // ── the fault ──

    private record RootPart(String resourceId, JsonNode part) {
    }

    private static String rootCheck(List<RootPart> parts) {
        return parts.stream().map(p -> p.part().has("service") ? "infra_service_running:" + p.resourceId() + ":" + p.part().path("service").asString()
                : "infra_cert_valid:" + p.resourceId() + ":" + p.part().path("certificate").asString()).collect(Collectors.joining("&&"));
    }

    /** Breaks the template's root resources; null if any isn't healthy enough to fail. Call inside a transaction. */
    private List<RootPart> applyRoot(JsonNode t, boolean useBlocker, Instant now) {
        List<RootPart> out = new ArrayList<>();
        for (JsonNode part : t.path("root")) {
            NetworkResource r = db.first("from NetworkResource r where r.environmentId = :env and r.name = :n", NetworkResource.class, "n", part.path("resource").asString())
                    .orElse(null);
            if (r == null) return null;
            if (part.has("service")) {
                InfraService svc = db.first("from InfraService s where s.environmentId = :env and s.resourceId = :r and s.name = :n order by s.id", InfraService.class, "r", r.getId(),
                        "n", part.path("service").asString()).orElse(null);
                if (svc == null || !"Running".equals(svc.getStatus()) || svc.getBlocker() != null) return null;
                JsonNode blocker = useBlocker && part.hasNonNull("blocker") ? part.get("blocker") : null;
                svc.setStatus("Stopped").setBlocker(blocker != null ? blocker.path("text").asString() : null).setBlockerFix(blocker != null ? blocker.path("fix").asString() : null)
                        .setFailsAt(null).setUpdatedAt(Instant.now());
                infra.recordEvent(r.getId(), "Error", "Service Control Manager", 7034,
                        "The " + svc.getDisplayName() + " service terminated unexpectedly." + (blocker != null ? " " + blocker.path("text").asString() : ""), now.minusSeconds(4 * 60));
                db.flush();
                infra.syncResourceStatus(r.getId());
            } else {
                InfraCertificate cert = db.first("from InfraCertificate c where c.environmentId = :env and c.resourceId = :r and c.name = :n order by c.id", InfraCertificate.class,
                        "r", r.getId(), "n", part.path("certificate").asString()).orElse(null);
                if (cert == null || !cert.getExpiresAt().isAfter(now)) return null;
                cert.setExpiresAt(now.minusSeconds(3600));
                infra.recordEvent(r.getId(), "Warning", "CertificateServicesClient", 64, "Certificate " + cert.getSubject() + " has expired.", now.minusSeconds(60 * 60));
            }
            out.add(new RootPart(r.getId(), part));
        }
        db.flush();
        return out;
    }

    private String nextNumber() {
        String last = db.first("select i.number from MajorIncident i where i.environmentId = :env order by i.number desc", String.class).orElse(null);
        return String.format("MI%07d", (last != null ? Integer.parseInt(last.substring(2)) : 1000) + 1);
    }

    // ── reports ──

    private static String text(JsonNode n) {
        return n == null || n.isNull() ? null : n.asString();
    }

    private static List<String> strings(JsonNode arr) {
        List<String> out = new ArrayList<>();
        arr.forEach(x -> out.add(x.asString()));
        return out;
    }

    private BuiltScenario scenarioTicketFor(JsonNode t, Employee e, Device device, String incidentNumber, Rng rng, String check, Map<String, String> extra) {
        LinkedHashMap<String, String> data = BuiltScenario.data("employeeId", e.getId(), "name", e.getDisplayName(), "first", e.getFirstName(), "username", e.getUsername(),
                "incidentNumber", incidentNumber);
        if (device != null) {
            data.put("deviceId", device.getId());
            data.put("host", device.getHostname());
        }
        data.putAll(extra);
        String severity = t.path("severity").asString();
        String shortDescription = rng.pick(strings(t.path("short")));
        String description = e.getDisplayName() + " (" + e.getUsername() + ", " + e.getOfficeLocation() + ") reports: " + rng.pick(strings(t.path("voice")));
        String voice = rng.pick(strings(t.path("voice")));
        String priority = "SEV1".equals(severity) ? "P1" : "SEV2".equals(severity) ? "P2" : "P3";
        String level = "SEV3".equals(severity) ? "Medium" : "High";
        return new BuiltScenario(data, new ScenarioTicket("INC", shortDescription, description, text(t.get("category")), text(t.get("subcategory")), priority, level, level,
                e.getId(), device != null ? device.getId() : null, null, "PHONE", voice, null, check));
    }

    /** addTickets: up to {@code count} new reporters from the incident's scope. Call inside a transaction. */
    private List<Ticket> addTickets(MajorIncident incident, JsonNode t, int count, Rng rng, SimActor actor, double independentChance, Instant now) {
        Set<String> excluded = engine.excludedRequesterIds(incident.getSessionId());
        Set<String> busy = engine.busyResourceIds();
        Set<String> taken = new HashSet<>(db.list("select t.requestingEmployeeId from Ticket t where t.environmentId = :env and t.majorIncidentId = :i", String.class, "i",
                incident.getId()));
        List<Employee> pool = employeesInScope(t.path("scope")).stream().filter(e -> !excluded.contains(e.getId()) && !busy.contains(e.getId()) && !taken.contains(e.getId()))
                .toList();
        List<Ticket> created = new ArrayList<>();
        List<Employee> chosen = rng.shuffle(pool);
        for (Employee e : chosen.subList(0, Math.min(count, chosen.size()))) {
            Device device = db.first("from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false and d.deviceType in ('WINDOWS_LAPTOP', 'WINDOWS_DESKTOP')"
                    + " order by d.hostname, d.id", Device.class, "e", e.getId()).orElse(null);
            String check = incident.getRootCheck();
            Map<String, String> extra = new LinkedHashMap<>();
            if (device != null && rng.next() < independentChance && !busy.contains(device.getId())) {
                String kind = rng.pick(INDEPENDENT_ISSUES);
                JsonNode def = ops.cat().path("deviceIssues").path("kinds").path(kind);
                db.persist(new DeviceIssue(Db.env(), Ids.newId()).setDeviceId(device.getId()).setKind(kind));
                db.persist(new EventLogEntry(Db.env(), Ids.newId()).setDeviceId(device.getId()).setTimestamp(now.minusSeconds(25 * 60)).setLevel(def.path("level").asString())
                        .setSource(def.path("source").asString()).setEventId(def.path("eventId").asInt()).setMessage(def.path("event").asString()));
                check += "&&issue_cleared:" + device.getId() + ":" + kind;
                extra.put("extraFix", def.path("symptom").asString() + ". In System Tools run \"" + opLabel(def.path("op").asString()) + "\".");
            }
            BuiltScenario built = scenarioTicketFor(t, e, device, incident.getNumber(), rng, check, extra);
            created.add(engine.writeScenarioTicket(built, t.path("id").asString(), t.path("identifiedTitle").asString(),
                    "SEV1".equals(t.path("severity").asString()) ? "ADVANCED" : "INTERMEDIATE", actor, incident.getSessionId(), incident.getId(), now));
            if (device != null) db.persist(new MajorIncidentAffected(Db.env(), Ids.newId()).setIncidentId(incident.getId()).setEmployeeId(e.getId()).setDeviceId(device.getId()));
        }
        db.flush();
        return created;
    }

    private String opLabel(String opId) {
        for (JsonNode o : ops.cat().path("deviceIssues").path("maintenanceOps")) if (o.path("id").asString().equals(opId)) return o.path("label").asString();
        return null;
    }

    // ── starting one ──

    /** StartIncidentOptions: null fields take legacy's defaults. */
    public record Options(String sessionId, SimActor actor, String templateId, Long seed, String difficulty, Integer ticketCount, Instant now, Boolean blocker,
            Double independentChance) {
    }

    /** Starts one incident. The fault, the incident and every ticket commit together or not at all. Null if none could start. */
    public MajorIncident startMajorIncident(Options opts) {
        tx.executeWithoutResult(s -> infra.ensureInfrastructure());
        Instant now = (opts.now() != null ? opts.now() : Instant.now()).truncatedTo(ChronoUnit.MILLIS);
        String difficulty = opts.difficulty() != null ? opts.difficulty() : "MEDIUM";
        JsonNode policy = policy(difficulty);
        Rng rng = new Rng(opts.seed() != null ? opts.seed() : (long) Math.floor(Math.random() * 2147483648.0));
        Boolean open = tx.execute(s -> db.count("select count(i) from MajorIncident i where i.environmentId = :env and i.status in :open", "open", OPEN) > 0);
        if (Boolean.TRUE.equals(open)) return null;
        List<JsonNode> candidates;
        if (opts.templateId() != null) {
            JsonNode t = template(opts.templateId());
            candidates = t == null ? List.of() : List.of(t);
        } else candidates = rng.shuffle(eligibleTemplates(difficulty));
        for (JsonNode t : candidates) {
            try {
                MajorIncident created = tx.execute(s -> {
                    boolean useBlocker = opts.blocker() != null ? opts.blocker() : rng.next() < policy.path("blockerChance").asDouble();
                    List<RootPart> root = applyRoot(t, useBlocker, now);
                    if (root == null) throw new ScenarioRejected(t.path("id").asString() + ": infrastructure isn't healthy enough to fail");
                    String check = rootCheck(root);
                    if (validator.validateResolution(check).ok()) throw new ScenarioRejected(t.path("id").asString() + ": fault did not take effect");
                    ArrayNode services = mapper.createArrayNode();
                    t.path("services").forEach(services::add);
                    MajorIncident incident = db.persist(new MajorIncident(Db.env(), Ids.newId()).setNumber(nextNumber()).setTitle(t.path("title").asString())
                            .setSeverity(t.path("severity").asString()).setStatus("INVESTIGATING").setScenarioId(t.path("id").asString()).setSessionId(opts.sessionId())
                            .setRootCheck(check).setRootCauseSummary(t.path("rootCause").asString()).setServicesJson(services.toString()).setStartedAt(now));
                    recomputeImpact(incident, t.path("scope"));
                    db.flush();
                    int lo = policy.path("tickets").path(0).asInt(), hi = policy.path("tickets").path(1).asInt();
                    int count = opts.ticketCount() != null ? opts.ticketCount() : lo + (int) Math.floor(rng.next() * (hi - lo + 1));
                    List<Ticket> tickets = addTickets(incident, t, count, rng, opts.actor(),
                            opts.independentChance() != null ? opts.independentChance() : policy.path("independentChance").asDouble(), now);
                    if (tickets.isEmpty()) throw new ScenarioRejected(t.path("id").asString() + ": nobody eligible to report it");
                    db.persist(new MajorIncidentUpdate(Db.env(), Ids.newId()).setIncidentId(incident.getId()).setKind("SYSTEM").setAuthorName("Service Desk")
                            .setBody("Correlated " + tickets.size() + " report(s) with similar symptoms into " + incident.getNumber() + ".").setCreatedAt(now));
                    audit.log(opts.actor(), "MAJOR_INCIDENT_START", "MajorIncident", incident.getId(), incident.getNumber() + " (" + t.path("id").asString() + ")");
                    db.flush();
                    return incident;
                });
                return created;
            } catch (ScenarioRejected rejected) {
                // the transaction rolled back: try the next template
            }
        }
        return null;
    }

    /** Called after each normal arrival: maybe an outage starts, within the session's budget. */
    public MajorIncident maybeStartMajorIncident(SimActor actor, DoubleSupplier rand) {
        SimulationSession session = tx.execute(s -> db.first("from SimulationSession s where s.environmentId = :env and s.status = 'ACTIVE' order by s.startedAt desc, s.id",
                SimulationSession.class).orElse(null));
        if (session == null) return null;
        JsonNode policy = policy(session.getDifficulty());
        if (policy == null || session.getGeneratedCount() < 3) return null;
        Long used = tx.execute(s -> db.count("select count(i) from MajorIncident i where i.environmentId = :env and i.sessionId = :s", "s", session.getId()));
        if (used >= policy.path("perSession").asInt() || rand.getAsDouble() >= policy.path("chance").asDouble()) return null;
        long seed = (long) Math.floor(rand.getAsDouble() * 2147483648.0);
        return startMajorIncident(new Options(session.getId(), actor, null, seed, session.getDifficulty(), null, null, null, null));
    }

    // ── more people notice ──

    /**
     * The late-arriving half of syncMajorIncidents: while an incident from a template is still down, another person in
     * scope reports it every 90 s, up to the difficulty's ticket limit. Each report commits on its own.
     */
    public int lateReports(Instant now) {
        List<MajorIncident> open = tx.execute(s -> db.list("from MajorIncident i where i.environmentId = :env and i.status in :open order by i.id", MajorIncident.class, "open", OPEN));
        int added = 0;
        for (MajorIncident inc : open) {
            JsonNode t = template(inc.getScenarioId());
            if (t == null || inc.getSessionId() == null || now.toEpochMilli() - inc.getStartedAt().toEpochMilli() <= 90_000) continue;
            String number;
            try {
                number = tx.execute(s -> {
                if (validator.validateResolution(inc.getRootCheck()).ok()) return null;
                SimulationSession session = db.find(SimulationSession.class, inc.getSessionId());
                JsonNode policy = session == null ? null : policy(session.getDifficulty());
                if (policy == null) return null;
                long tickets = db.count("select count(t) from Ticket t where t.environmentId = :env and t.majorIncidentId = :i", "i", inc.getId());
                Instant last = db.first("select u.createdAt from MajorIncidentUpdate u where u.environmentId = :env and u.incidentId = :i and u.kind = 'SYSTEM' order by u.createdAt desc, u.id desc",
                        Instant.class, "i", inc.getId()).orElse(null);
                if (tickets >= policy.path("tickets").path(1).asInt() || (last != null && now.toEpochMilli() - last.toEpochMilli() <= 90_000)) return null;
                Rng rng = new Rng(((long) inc.getNumber().length() * 7919 + tickets * 104729) & 0xffffffffL);
                MajorIncident fresh = db.find(MajorIncident.class, inc.getId());
                List<Ticket> created = addTickets(fresh, t, 1, rng, systemOperators.system(), 0, now);
                return created.isEmpty() ? null : created.get(0).getNumber();
                });
            } catch (ScenarioRejected rejected) {
                continue; // nobody could report it right now (legacy would abort the sweep here)
            }
            if (number != null) {
                added++;
                tx.executeWithoutResult(s -> db.persist(new MajorIncidentUpdate(Db.env(), Ids.newId()).setIncidentId(inc.getId()).setKind("SYSTEM").setAuthorName("Service Desk")
                        .setBody(number + " added: another report with the same symptoms.")));
            }
        }
        return added;
    }
}
