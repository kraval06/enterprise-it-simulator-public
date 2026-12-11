package io.mrta.simulator.sessions;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.devices.DriverCatalog;
import io.mrta.simulator.devices.HardwareService;
import io.mrta.simulator.devices.RegistryService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.AssetMaintenanceEvent;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.DevicePrinter;
import io.mrta.simulator.domain.model.GPOLink;
import io.mrta.simulator.domain.model.GroupMembership;
import io.mrta.simulator.domain.model.LicenseAssignment;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TrainingScenario;
import io.mrta.simulator.identity.LicenseService;
import io.mrta.simulator.infra.InfrastructureService;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.SystemOperators;
import io.mrta.simulator.tickets.TicketLifecycleService;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of simulationService.ts: the session lifecycle CREATED → ACTIVE ⇄ PAUSED → ENDED. Starting repairs the
 * environment to its baseline and archives (never deletes) leftover tickets; ending freezes the statistics.
 * Phases commit separately like the legacy statements, so scenario generation never waits on uncommitted repairs.
 */
@Service
public class SimulationService {

    public static final int DEFAULT_RESTART_TICKET_COUNT = 10;
    public static final int MIN_RESTART_TICKET_COUNT = 3;
    public static final int MAX_RESTART_TICKET_COUNT = 25;
    static final List<String> REPAIR_KEYS = List.of("accountsUnlocked", "accountsReenabled", "signInUnblocked", "devicesReconnected", "remoteDesktopRestored",
            "dnsCorrected", "domainRejoined", "intuneReenrolled", "encryptionRestored", "servicesRestarted", "localAccountsReenabled", "firewallRulesDisabled",
            "printersRestored", "assetsReturnedToService", "denyMembershipsRemoved");

    private final Db db;
    private final TransactionTemplate tx;
    private final SimulationLock lock;
    private final TicketGeneratorService generator;
    private final SessionStatsService stats;
    private final ShareRepairService shareRepairs;
    private final ResolutionValidator validator;
    private final InfrastructureService infra;
    private final HardwareService hardware;
    private final DeviceService devices;
    private final DeviceOps ops;
    private final LicenseService licenses;
    private final ScenarioEngine engine;
    private final SystemOperators system;
    private final TicketLifecycleService lifecycle;
    private final SimAuditService audit;
    private final Catalogs catalogs;
    private final ApiJson json;
    private final ObjectMapper mapper;

    public SimulationService(Db db, PlatformTransactionManager txm, SimulationLock lock, TicketGeneratorService generator, SessionStatsService stats,
            ShareRepairService shareRepairs, ResolutionValidator validator, InfrastructureService infra, HardwareService hardware, DeviceService devices, DeviceOps ops,
            LicenseService licenses, ScenarioEngine engine, SystemOperators system, TicketLifecycleService lifecycle, SimAuditService audit, Catalogs catalogs, ApiJson json,
            ObjectMapper mapper) {
        this.db = db;
        this.tx = new TransactionTemplate(txm);
        this.lock = lock;
        this.generator = generator;
        this.stats = stats;
        this.shareRepairs = shareRepairs;
        this.validator = validator;
        this.infra = infra;
        this.hardware = hardware;
        this.devices = devices;
        this.ops = ops;
        this.licenses = licenses;
        this.engine = engine;
        this.system = system;
        this.lifecycle = lifecycle;
        this.audit = audit;
        this.catalogs = catalogs;
        this.json = json;
        this.mapper = mapper;
    }

    private static ApiException conflict(String message) {
        return ApiException.status(409, message);
    }

    private static String iso(Instant i) {
        return i == null ? null : JsonConfig.JS_ISO.format(i);
    }

    /** Bulk JPQL update: flushes first and clears after, so no managed entity goes stale. */
    private int bulk(String jpql, Object... params) {
        db.flush();
        int n = db.update(jpql, params);
        db.em().clear();
        return n;
    }

    // ── reads ──

    public SimulationSession activeSession() {
        return db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.startedAt desc, s.id",
                SimulationSession.class).orElse(null);
    }

    public ObjectNode status() {
        return tx.execute(x -> {
            SimulationSession session = activeSession();
            Map<String, Workload.Settings> config = generator.workloadConfig();
            ObjectNode out = mapper.createObjectNode();
            out.set("session", session == null ? null : json.row(session));
            out.set("workload", session == null ? null : config.get(session.getDifficulty()).toJson());
            out.set("config", Workload.toJson(config));
            ObjectNode st = out.putObject("stats");
            String where = session == null ? " and 1 = 0" : " and t.sessionId = :s";
            Object[] p = session == null ? new Object[0] : new Object[] {"s", session.getId()};
            st.put("total", db.count("select count(t) from Ticket t where t.environmentId = :env" + where, p));
            Object[] p2 = session == null ? new Object[] {"st", Workload.ACTIONABLE_STATUSES} : new Object[] {"s", session.getId(), "st", Workload.ACTIONABLE_STATUSES};
            st.put("actionable", db.count("select count(t) from Ticket t where t.environmentId = :env" + where + " and t.archived = false and t.status in :st", p2));
            st.put("resolved", db.count("select count(t) from Ticket t where t.environmentId = :env" + where + " and t.status in ('RESOLVED', 'CLOSED')", p));
            return out;
        });
    }

    public ArrayNode listSessions() {
        return tx.execute(x -> {
            ArrayNode out = mapper.createArrayNode();
            for (SimulationSession s : db.top(50, "from SimulationSession s where s.environmentId = :env order by s.startedAt desc, s.id", SimulationSession.class)) {
                ObjectNode o = out.addObject();
                o.put("id", s.getId());
                o.put("code", s.getCode());
                o.put("status", s.getStatus());
                o.put("difficulty", s.getDifficulty());
                o.put("startedAt", iso(s.getStartedAt()));
                o.put("endedAt", iso(s.getEndedAt()));
                o.put("startedByName", s.getStartedByName());
                o.put("ticketCount", s.getTicketCount());
                JsonNode summary = s.getSummaryJson() == null ? null : mapper.readTree(s.getSummaryJson());
                o.set("score", value(summary, "performance", "score"));
                o.set("grade", value(summary, "performance", "grade"));
                o.set("resolved", value(summary, "productivity", "resolved"));
                JsonNode received = value(summary, "productivity", "received");
                if (received != null) o.set("received", received);
                else o.put("received", s.getTicketCount());
            }
            return out;
        });
    }

    private static JsonNode value(JsonNode root, String a, String b) {
        if (root == null) return null;
        JsonNode v = root.path(a).path(b);
        return v.isMissingNode() || v.isNull() ? null : v;
    }

    /** Statistics for any session: the frozen summary for ended sessions (with a live comparison list), live otherwise. */
    public ObjectNode results(String sessionId) {
        return tx.execute(x -> {
            SimulationSession session = db.find(SimulationSession.class, sessionId);
            if (session == null) throw ApiException.status(404, "Session not found");
            if ("ENDED".equals(session.getStatus()) && session.getSummaryJson() != null) {
                ObjectNode frozen = (ObjectNode) mapper.readTree(session.getSummaryJson());
                ObjectNode live = stats.computeSessionStats(sessionId, session.getEndedAt() != null ? session.getEndedAt() : Instant.now());
                ArrayNode previous = mapper.createArrayNode();
                for (JsonNode p : live.path("previous")) {
                    String endedAt = p.path("endedAt").isNull() ? null : p.path("endedAt").asString(null);
                    if (endedAt == null || session.getEndedAt() == null || Instant.parse(endedAt).isBefore(session.getEndedAt())) previous.add(p);
                }
                frozen.set("previous", previous);
                return frozen;
            }
            return stats.computeSessionStats(sessionId, Instant.now());
        });
    }

    /** Admin > Incoming Tickets: the generator row with its resolved workload, and the running session. */
    public ObjectNode generatorStatus() {
        return tx.execute(x -> {
            var state = generator.state();
            ObjectNode st = json.row(state);
            st.set("workload", Workload.toJson(Workload.resolve(state.getWorkloadConfigJson())));
            ObjectNode out = mapper.createObjectNode();
            out.set("state", st);
            SimulationSession session = activeSession();
            out.set("session", session == null ? null : json.row(session));
            return out;
        });
    }

    public ObjectNode ticketRow(String ticketId) {
        return tx.execute(x -> json.row(db.require(Ticket.class, ticketId, "Ticket")));
    }

    // ── start ──

    private record Failing(String kind, List<String> args, String affectedAssetId) {
    }

    /**
     * simulationService.auditRequesterConflicts (legacy ran it once at startup): an active scenario ticket raised by the
     * technician working its session, or by anyone signed in to the staff console, leaves the queue (archived, never
     * deleted) and its still-failing fault is repaired. Closed and resolved tickets and history are untouched. One
     * transaction per ticket.
     */
    public int auditRequesterConflicts(Instant at) {
        Instant now = at.truncatedTo(java.time.temporal.ChronoUnit.MILLIS);
        List<Ticket> active = tx.execute(s -> db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status not in ('CLOSED', 'RESOLVED')"
                + " and t.scenarioId is not null order by t.id", Ticket.class));
        int removed = 0;
        for (Ticket t : active) {
            Boolean conflict = tx.execute(s -> engine.excludedRequesterIds(t.getSessionId()).contains(t.getRequestingEmployeeId()));
            if (!Boolean.TRUE.equals(conflict)) continue;
            tx.executeWithoutResult(s -> {
                SimActor actor = system.system();
                Map<String, Integer> repaired = new LinkedHashMap<>();
                if (t.getResolutionCheck() != null && !t.getResolutionCheck().isEmpty())
                    for (var c : ResolutionValidator.splitCheck(t.getResolutionCheck()))
                        if (!validator.validateResolution(c.kind() + ":" + String.join(":", c.args())).ok())
                            repairDirectFault(new Failing(c.kind(), c.args(), t.getAffectedAssetId()), actor, repaired, now);
                db.update("update Ticket t set t.archived = true, t.archivedAt = :now, t.archiveReason = :why where t.environmentId = :env and t.id = :id", "now", now, "why",
                        "Requester is the technician working this session, so it was removed from the queue. The underlying fault was repaired.", "id", t.getId());
                db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(t.getId()).setActor("System").setAction("ARCHIVED")
                        .setDetails("Removed from the active queue: the requester is a technician."));
                db.flush();
            });
            removed++;
        }
        return removed;
    }

    /** Starts a new session (ending any running one first). */
    public ObjectNode startSession(SimActor actor, String difficulty, Long seed, Integer initialTickets) {
        if (!Workload.DIFFICULTIES.contains(difficulty)) throw conflict("Choose Easy, Medium, or Hard.");
        if (initialTickets != null && (initialTickets < 0 || initialTickets > MAX_RESTART_TICKET_COUNT)) {
            throw conflict("Initial tickets must be between 0 and " + MAX_RESTART_TICKET_COUNT + ".");
        }
        UUID env = Db.env();
        if (!lock.tryAcquire(env)) throw conflict("A simulation is already being started or ended — try again in a moment.");
        try {
            SimulationSession running = tx.execute(x -> activeSession());
            if (running != null) finalizeSession(running.getId(), actor, "superseded by a new session");
            return openSession(actor, difficulty, seed, initialTickets, running != null ? running.getCode() : null);
        } finally {
            lock.release(env);
        }
    }

    static String generateSessionCode(Instant now) {
        String date = DateTimeFormatter.ofPattern("yyyyMMdd").withZone(ZoneOffset.UTC).format(now);
        return "SIM-" + date + "-" + UUID.randomUUID().toString().replace("-", "").substring(0, 6).toUpperCase(Locale.ROOT);
    }

    private ObjectNode openSession(SimActor actor, String difficulty, Long seedOpt, Integer initialTickets, String previousCode) {
        tx.executeWithoutResult(x -> infra.ensureInfrastructure());
        // 1. Read phase: which per-ticket repairs are needed.
        List<Failing> failing = tx.execute(x -> {
            List<Failing> out = new ArrayList<>();
            for (Ticket t : db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED' order by t.createdAt, t.id", Ticket.class)) {
                if (t.getResolutionCheck() == null || t.getResolutionCheck().isEmpty()) continue;
                for (var c : ResolutionValidator.splitCheck(t.getResolutionCheck())) {
                    if (!validator.validateResolution(c.kind() + ":" + String.join(":", c.args())).ok()) out.add(new Failing(c.kind(), c.args(), t.getAffectedAssetId()));
                }
            }
            return out;
        });

        // 2. One transaction: archive leftovers, repair the environment, open the session.
        Instant now = Instant.now();
        long seed = seedOpt != null ? seedOpt : io.mrta.simulator.scenarios.Rng.randomSeed();
        Map<String, Integer> repaired = new LinkedHashMap<>();
        REPAIR_KEYS.forEach(k -> repaired.put(k, 0));
        int[] archivedCount = new int[1];
        SimulationSession session = tx.execute(x -> {
            archivedCount[0] = bulk("update Ticket t set t.archived = true, t.archivedAt = :now, t.archiveReason = :reason, t.autoCloseAt = null, t.updatedAt = :now"
                    + " where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED'", "now", now, "reason",
                    "Unresolved when a new session started (" + (previousCode != null ? "previous session " + previousCode : "pre-session ticket")
                            + "); its underlying fault was reset.");
            String live = " and d.retired = false";
            repaired.put("accountsUnlocked", bulk("update Employee e set e.adLockedOut = false, e.adBadPasswordCount = 0, e.updatedAt = :now where e.environmentId = :env"
                    + " and e.adLockedOut = true", "now", now));
            repaired.put("accountsReenabled", bulk("update Employee e set e.adEnabled = true, e.entraEnabled = true, e.entraSynced = true, e.entraLastSync = :now,"
                    + " e.updatedAt = :now where e.environmentId = :env and e.employmentStatus = 'ACTIVE' and (e.adEnabled = false or e.entraEnabled = false)", "now", now));
            repaired.put("devicesReconnected", bulk("update Device d set d.ethernetEnabled = true, d.wifiEnabled = true, d.onlineStatus = 'ONLINE', d.updatedAt = :now"
                    + " where d.environmentId = :env" + live + " and (d.ethernetEnabled = false or d.wifiEnabled = false or d.onlineStatus <> 'ONLINE')", "now", now));
            repaired.put("remoteDesktopRestored", bulk("update Device d set d.remoteDesktopEnabled = true, d.updatedAt = :now where d.environmentId = :env" + live
                    + " and d.remoteDesktopEnabled = false", "now", now));
            repaired.put("dnsCorrected", bulk("update Device d set d.dnsServers = :dns, d.updatedAt = :now where d.environmentId = :env" + live + " and d.dnsServers <> :dns",
                    "now", now, "dns", ResolutionValidator.CORPORATE_DNS));
            repaired.put("domainRejoined", bulk("update Device d set d.domainJoined = true, d.updatedAt = :now where d.environmentId = :env" + live
                    + " and d.domainJoined = false", "now", now));
            repaired.put("intuneReenrolled", bulk("update Device d set d.intuneEnrolled = true, d.updatedAt = :now where d.environmentId = :env" + live
                    + " and d.intuneEnrolled = false", "now", now));
            repaired.put("encryptionRestored", bulk("update Device d set d.encryptionEnabled = true, d.updatedAt = :now where d.environmentId = :env" + live
                    + " and d.encryptionEnabled = false", "now", now));
            String liveService = " and exists (select 1 from Device d where d.environmentId = v.environmentId and d.id = v.deviceId and d.retired = false)";
            repaired.put("servicesRestarted", bulk("update DeviceService v set v.status = 'Running', v.updatedAt = :now where v.environmentId = :env"
                    + " and v.status <> 'Running'" + liveService, "now", now));
            repaired.put("localAccountsReenabled", bulk("update LocalUser u set u.enabled = true, u.updatedAt = :now where u.environmentId = :env and u.username = 'localadmin'"
                    + " and u.enabled = false", "now", now));
            repaired.put("printersRestored", bulk("update Printer p set p.status = 'Online', p.spoolerRunning = true, p.queuedJobs = 0 where p.environmentId = :env"
                    + " and (p.status <> 'Online' or p.spoolerRunning = false)"));
            bulk("update Printer p set p.consumablesStatus = 'OK' where p.environmentId = :env and p.consumablesStatus = 'Needs Maintenance'");
            // Image baseline: every default service starts automatically; system files intact.
            bulk("update DeviceService v set v.startType = 'Automatic', v.updatedAt = :now where v.environmentId = :env and v.startType = 'Disabled'" + liveService, "now", now);
            bulk("update Device d set d.systemFilesCorrupt = false, d.componentStoreCorrupt = false, d.updatedAt = :now where d.environmentId = :env" + live
                    + " and (d.systemFilesCorrupt = true or d.componentStoreCorrupt = true)", "now", now);

            // Faults with no org-wide baseline invariant are repaired per failing check.
            for (Failing f : failing) repairDirectFault(f, actor, repaired, now);
            bulk("update Device d set d.ethernetCableConnected = true, d.updatedAt = :now where d.environmentId = :env" + live + " and d.ethernetCableConnected = false",
                    "now", now);
            bulk("update DeviceIssue i set i.clearedAt = :now, i.clearedBy = 'New session' where i.environmentId = :env and i.clearedAt is null", "now", now);
            bulk("update Printer p set p.consumablesStatus = 'OK' where p.environmentId = :env and p.consumablesStatus <> 'OK'");
            bulk("update DeviceDriver x set x.hardwareFailed = false, x.updatedAt = :now where x.environmentId = :env and x.hardwareFailed = true", "now", now);
            bulk("update DeviceDriver x set x.pendingVersion = null, x.updatedAt = :now where x.environmentId = :env and x.pendingVersion is not null", "now", now);
            hardware.resetFaultedComponents(null);
            bulk("update RepairWorkOrder o set o.status = 'CANCELLED', o.updatedAt = :now where o.environmentId = :env and o.status not in ('COMPLETED', 'CANCELLED')", "now", now);
            bulk("update PartReservation r set r.status = 'RELEASED' where r.environmentId = :env and r.status = 'RESERVED'");
            bulk("update SparePart p set p.reserved = 0 where p.environmentId = :env and p.reserved > 0");
            infra.resetInfrastructure();
            bulk("update MajorIncident i set i.status = 'CLOSED', i.closedAt = :now where i.environmentId = :env and i.status not in ('RESOLVED', 'CLOSED')", "now", now);
            // Last: drive maps applied while a now-repaired fault was in place are brought up to date.
            shareRepairs.refreshGpoDriveSnapshots(now);

            bulk("update TicketGeneratorState s set s.totalGenerated = 0, s.lastGeneratedAt = null, s.updatedAt = :now where s.environmentId = :env", "now", now);
            SimOperator op = db.find(SimOperator.class, actor.id());
            return db.persist(new SimulationSession(Db.env(), Ids.newId()).setCode(generateSessionCode(now)).setStatus("ACTIVE").setDifficulty(difficulty)
                    .setSeed((int) seed).setStartedAt(now).setStartedById(actor.id()).setStartedByName(actor.displayName())
                    .setTechnicianEmployeeId(op != null ? engine.employeeIdForOperator(op) : null).setActionsAssessedAt(now));
        });

        // 3. Post-commit: derived compliance, then the initial workload.
        int[] compliance = new int[2];
        tx.executeWithoutResult(x -> {
            for (String id : db.list("select d.id from Device d where d.environmentId = :env and d.retired = false and d.intuneEnrolled = true order by d.id", String.class)) {
                boolean ok = devices.evaluateDeviceCompliance(id).compliant();
                ops.device(id).setComplianceStatus(ok ? "COMPLIANT" : "NONCOMPLIANT").setUpdatedAt(Instant.now());
                compliance[ok ? 0 : 1]++;
            }
        });

        int initial = initialTickets != null ? initialTickets : (int) tx.execute(x -> generator.workloadConfig()).get(difficulty).initialTickets();
        SimActor sys = tx.execute(x -> system.system());
        List<Ticket> tickets = initial > 0 ? generator.generateTicketBatch(initial, sys) : List.of();

        // Training scenarios point at a ticket of the kind they practice; re-link them to the new batch.
        tx.executeWithoutResult(x -> {
            for (TrainingScenario s : db.list("from TrainingScenario s where s.environmentId = :env and s.relatedTicketId is not null order by s.id", TrainingScenario.class)) {
                Ticket old = db.find(Ticket.class, s.getRelatedTicketId());
                String kind = old == null || old.getResolutionCheck() == null ? null : old.getResolutionCheck().split(":", -1)[0];
                Ticket match = kind == null || kind.isEmpty() ? null
                        : tickets.stream().filter(t -> t.getResolutionCheck() != null && t.getResolutionCheck().startsWith(kind + ":")).findFirst().orElse(null);
                s.setRelatedTicketId(match != null ? match.getId() : null);
            }
            int repairedTotal = repaired.values().stream().mapToInt(Integer::intValue).sum();
            audit.log(actor, "SIMULATION_START", "SimulationSession", session.getId(), "Started " + session.getCode() + " (" + difficulty + ", seed " + seed + "): archived "
                    + archivedCount[0] + " unresolved ticket(s), repaired " + repairedTotal + " fault(s), generated " + tickets.size() + " ticket(s)");
        });

        ObjectNode out = mapper.createObjectNode();
        ObjectNode s = out.putObject("session");
        s.put("id", session.getId());
        s.put("code", session.getCode());
        s.put("startedAt", iso(session.getStartedAt()));
        s.put("difficulty", difficulty);
        s.put("seed", seed);
        out.put("previousSessionCode", previousCode);
        out.putObject("archived").put("tickets", archivedCount[0]);
        ObjectNode r = out.putObject("repaired");
        repaired.forEach(r::put);
        out.putObject("compliance").put("compliant", compliance[0]).put("noncompliant", compliance[1]);
        ObjectNode g = out.putObject("generated");
        g.put("count", tickets.size());
        ArrayNode numbers = g.putArray("numbers");
        tickets.forEach(t -> numbers.add(t.getNumber()));
        return out;
    }

    // ── per-ticket repairs ──

    private static String arg(List<String> args, int i) {
        return args.size() > i ? args.get(i) : null;
    }

    private void bump(Map<String, Integer> repaired, String key, int n) {
        repaired.merge(key, n, Integer::sum);
    }

    /** Faults usually cleared by the session's org-wide baseline, applied to one ticket's resources. */
    void repairDirectFault(Failing check, SimActor actor, Map<String, Integer> repaired, Instant now) {
        String a0 = arg(check.args(), 0);
        String a1 = arg(check.args(), 1);
        switch (check.kind()) {
            case "account_unlocked" -> bulk("update Employee e set e.adLockedOut = false, e.adBadPasswordCount = 0, e.adEnabled = true, e.entraEnabled = true,"
                    + " e.updatedAt = :now where e.environmentId = :env and e.id = :id", "now", now, "id", a0);
            case "password_reset" -> bulk("update Employee e set e.adPasswordLastSet = :now, e.updatedAt = :now where e.environmentId = :env and e.id = :id", "now", now, "id",
                    a0);
            case "device_online" -> bulk("update Device d set d.ethernetEnabled = true, d.wifiEnabled = true, d.ethernetCableConnected = true, d.onlineStatus = 'ONLINE',"
                    + " d.updatedAt = :now where d.environmentId = :env and d.id = :id", "now", now, "id", a0);
            case "dns_correct" -> bulk("update Device d set d.dnsServers = :dns, d.updatedAt = :now where d.environmentId = :env and d.id = :id", "now", now, "id", a0, "dns",
                    ResolutionValidator.CORPORATE_DNS);
            case "service_running" -> bulk("update DeviceService v set v.status = 'Running', v.updatedAt = :now where v.environmentId = :env and v.deviceId = :id"
                    + " and v.serviceName = :n", "now", now, "id", a0, "n", a1);
            case "service_not_disabled" -> bulk("update DeviceService v set v.startType = 'Automatic', v.updatedAt = :now where v.environmentId = :env and v.deviceId = :id"
                    + " and v.serviceName = :n", "now", now, "id", a0, "n", a1);
            case "printer_online" -> bulk("update Printer p set p.status = 'Online', p.spoolerRunning = true, p.queuedJobs = 0 where p.environmentId = :env and p.id = :id",
                    "id", a0);
            case "print_queue_clear" -> bulk("update Printer p set p.queuedJobs = 0 where p.environmentId = :env and p.id = :id", "id", a0);
            case "printer_consumables_ok" -> bulk("update Printer p set p.consumablesStatus = 'OK' where p.environmentId = :env and p.id = :id", "id", a0);
            case "issue_cleared" -> bulk("update DeviceIssue i set i.clearedAt = :now, i.clearedBy = 'Requester audit' where i.environmentId = :env and i.deviceId = :id"
                    + " and i.kind = :k and i.clearedAt is null", "now", now, "id", a0, "k", a1);
            case "cable_connected" -> bulk("update Device d set d.ethernetCableConnected = true, d.onlineStatus = 'ONLINE', d.updatedAt = :now where d.environmentId = :env"
                    + " and d.id = :id", "now", now, "id", a0);
            case "night_light_off" -> deviceFlag("nightLightEnabled = false", a0, now);
            case "updates_not_paused" -> deviceFlag("updatesPausedUntil = null", a0, now);
            case "intune_enrolled" -> deviceFlag("intuneEnrolled = true", a0, now);
            case "encryption_enabled" -> deviceFlag("encryptionEnabled = true", a0, now);
            case "remote_desktop_enabled" -> deviceFlag("remoteDesktopEnabled = true", a0, now);
            case "component_ok" -> {
                db.flush();
                hardware.resetFaultedComponents(a0);
                bulk("update DeviceDriver x set x.hardwareFailed = false, x.updatedAt = :now where x.environmentId = :env and x.deviceId = :id", "now", now, "id", a0);
            }
            default -> repairFailedCondition(check, actor, repaired, now);
        }
    }

    private void deviceFlag(String assignment, String id, Instant now) {
        bulk("update Device d set d." + assignment + ", d.updatedAt = :now where d.environmentId = :env and d.id = :id", "now", now, "id", id);
    }

    /** Puts right one fault that has no org-wide baseline, for a ticket being removed from play. */
    void repairFailedCondition(Failing check, SimActor actor, Map<String, Integer> repaired, Instant now) {
        List<String> args = check.args();
        String a0 = arg(args, 0);
        String a1 = arg(args, 1);
        switch (check.kind()) {
            case "firewall_rule_disabled" -> {
                String name = String.join(":", args.subList(Math.min(1, args.size()), args.size()));
                bump(repaired, "firewallRulesDisabled", bulk("update FirewallRule r set r.enabled = false, r.updatedAt = :now where r.environmentId = :env and r.deviceId = :d"
                        + " and r.name = :n and r.enabled = true", "now", now, "d", a0, "n", name));
            }
            case "driver_ok" -> {
                DeviceDriver driver = a0 == null ? null : db.find(DeviceDriver.class, a0);
                if (driver == null) return;
                JsonNode cat = DriverCatalog.device(catalogs.current(), driver.getInstanceId());
                if (cat != null) {
                    driver.setVersion(cat.path("baseline").asString()).setPreviousVersion(cat.path("baselinePrevious").isNull() || cat.path("baselinePrevious").isMissingNode()
                            ? null : cat.path("baselinePrevious").asString());
                }
                driver.setEnabled(true).setInstalled(true).setProblemCode(0).setPendingVersion(null).setHardwareFailed(false).setUpdatedAt(now);
            }
            case "usb_storage_enabled" -> bulk("delete from RegistryValue r where r.environmentId = :env and r.deviceId = :d and r.path = :p and r.name = 'Start'", "d", a0, "p",
                    RegistryService.USBSTOR_PATH);
            case "entra_device_enabled" -> deviceFlag("entraDeviceEnabled = true", a0, now);
            case "account_not_expired" -> bump(repaired, "accountsReenabled", bulk("update Employee e set e.adAccountExpires = null, e.updatedAt = :now where e.environmentId = :env"
                    + " and e.id = :id and e.adAccountExpires <= :now", "now", now, "id", a0));
            case "entra_signin_allowed" -> bump(repaired, "signInUnblocked", bulk("update Employee e set e.entraSignInBlocked = false, e.updatedAt = :now"
                    + " where e.environmentId = :env and e.id = :id and e.entraSignInBlocked = true", "now", now, "id", a0));
            case "share_access" -> {
                bump(repaired, "denyMembershipsRemoved", bulk("delete from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId in"
                        + " (select g.id from SecurityGroup g where g.environmentId = :env and g.name = :n)", "e", a0, "n",
                        catalogs.current().path("reference").path("denyGroup").asString()));
                shareRepairs.repairShareCondition(check.kind(), args);
            }
            case "asset_assigned" -> {
                Asset asset = check.affectedAssetId() != null ? db.first("from Asset a where a.environmentId = :env and a.id = :id and a.status = 'IN_REPAIR'", Asset.class,
                        "id", check.affectedAssetId()).orElse(null) : null;
                if (asset == null) {
                    asset = db.first("from Asset a where a.environmentId = :env and a.assignedEmployeeId = :e and a.status = 'IN_REPAIR' and a.category in ('LAPTOP', 'DESKTOP')"
                            + " order by a.id", Asset.class, "e", a0).orElse(null);
                }
                if (asset == null) return;
                asset.setStatus("IN_USE").setAssignedEmployeeId(a0).setNotes(null).setUpdatedAt(now);
                db.persist(new AssetMaintenanceEvent(Db.env(), Ids.newId()).setAssetId(asset.getId()).setEventType("Repair")
                        .setNotes("Returned to service at the start of a new simulation session.").setPerformedBy(actor.displayName()));
                bump(repaired, "assetsReturnedToService", 1);
            }
            case "password_not_expired" -> bulk("update Employee e set e.adPasswordLastSet = :now, e.updatedAt = :now where e.environmentId = :env and e.id = :id", "now", now,
                    "id", a0);
            case "employee_in_ou" -> bulk("update Employee e set e.organizationalUnitId = :ou, e.updatedAt = :now where e.environmentId = :env and e.id = :id", "now", now,
                    "id", a0, "ou", a1);
            case "group_member" -> {
                if (a1 != null && db.find(io.mrta.simulator.domain.model.SecurityGroup.class, a1) != null
                        && db.count("select count(m) from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", "e", a0, "g", a1) == 0) {
                    db.persist(new GroupMembership(Db.env(), Ids.newId()).setEmployeeId(a0).setGroupId(a1));
                }
            }
            case "not_group_member" -> bulk("delete from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", "e", a0, "g", a1);
            case "mfa_registered" -> bulk("update Employee e set e.entraMfaRegistered = true, e.updatedAt = :now where e.environmentId = :env and e.id = :id", "now", now, "id", a0);
            case "entra_synced" -> bulk("update Employee e set e.entraSynced = true, e.entraEnabled = true, e.entraLastSync = :now, e.updatedAt = :now where e.environmentId = :env"
                    + " and e.id = :id", "now", now, "id", a0);
            case "license_assigned" -> {
                if (a1 != null && db.find(io.mrta.simulator.domain.model.License.class, a1) != null) {
                    if (db.count("select count(a) from LicenseAssignment a where a.environmentId = :env and a.employeeId = :e and a.licenseId = :l", "e", a0, "l", a1) == 0) {
                        db.persist(new LicenseAssignment(Db.env(), Ids.newId()).setEmployeeId(a0).setLicenseId(a1));
                    }
                    db.flush();
                    licenses.ensureCapacity();
                    licenses.syncAssignedSeats(a1);
                }
            }
            case "password_policy_enforced" -> bulk("update Employee e set e.adPasswordNeverExpires = false, e.updatedAt = :now where e.environmentId = :env and e.id = :id",
                    "now", now, "id", a0);
            case "mailbox_has_space" -> bulk("update EmployeeMailbox m set m.usedGB = 20, m.updatedAt = :now where m.environmentId = :env and m.employeeId = :e", "now", now, "e",
                    a0);
            case "mailbox_no_forwarding" -> bulk("update EmployeeMailbox m set m.forwardingAddress = null, m.updatedAt = :now where m.environmentId = :env and m.employeeId = :e",
                    "now", now, "e", a0);
            case "display_resolution" -> bulk("update Device d set d.displayResolution = :r, d.updatedAt = :now where d.environmentId = :env and d.id = :id", "now", now, "id",
                    a0, "r", a1 == null ? null : a1.replace("_", " "));
            case "bluetooth_on" -> deviceFlag("bluetoothEnabled = true", a0, now);
            case "checked_in_since" -> bulk("update Device d set d.lastCheckIn = :now, d.updatedAt = :now where d.environmentId = :env and d.id = :id", "now", now, "id", a0);
            case "primary_user" -> bulk("update Device d set d.assignedEmployeeId = :e, d.updatedAt = :now where d.environmentId = :env and d.id = :id", "now", now, "id", a0, "e",
                    a1);
            case "ip_dhcp" -> {
                Device d = a0 == null ? null : db.find(Device.class, a0);
                if (d != null) {
                    String h = d.getHostname();
                    d.setStaticIp(false).setIpAddress("10.20." + ((h.length() * 7) % 200) + "." + ((h.charAt(h.length() - 1) % 200) + 20)).setUpdatedAt(now);
                }
            }
            case "proxy_disabled" -> bulk("delete from RegistryValue r where r.environmentId = :env and r.deviceId = :d and r.path = :p and r.name = 'ProxyEnable'", "d", a0, "p",
                    catalogs.current().path("deviceIssues").path("registryProxyPath").asString());
            case "gpo_linked" -> {
                if (db.count("select count(l) from GPOLink l where l.environmentId = :env and l.gpoId = :g and l.ouId = :o", "g", a0, "o", a1) == 0) {
                    db.persist(new GPOLink(Db.env(), Ids.newId()).setGpoId(a0).setOuId(a1));
                }
            }
            case "gpo_not_linked" -> bulk("delete from GPOLink l where l.environmentId = :env and l.gpoId = :g and l.ouId = :o", "g", a0, "o", a1);
            case "default_printer" -> {
                bulk("update DevicePrinter x set x.isDefault = false where x.environmentId = :env and x.deviceId = :d", "d", a0);
                bulk("update DevicePrinter x set x.isDefault = true where x.environmentId = :env and x.deviceId = :d and x.printerId = :p", "d", a0, "p", a1);
            }
            case "printer_connected" -> {
                if (db.count("select count(x) from DevicePrinter x where x.environmentId = :env and x.deviceId = :d and x.printerId = :p", "d", a0, "p", a1) == 0) {
                    db.persist(new DevicePrinter(Db.env(), Ids.newId()).setDeviceId(a0).setPrinterId(a1).setIsDefault(false));
                }
            }
            case "not_local_admin" -> bulk("update LocalUser u set u.isLocalAdmin = false, u.updatedAt = :now where u.environmentId = :env and u.deviceId = :d and u.username = :u",
                    "now", now, "d", a0, "u", a1);
            case "asset_holder" -> bulk("update Asset a set a.assignedEmployeeId = :e, a.updatedAt = :now where a.environmentId = :env and a.id = :id", "now", now, "id", a0, "e",
                    a1);
            default -> {
                // Shared drive faults (ACLs, nesting, drive maps, folders, adapters); requests never granted need nothing.
                db.flush();
                shareRepairs.repairShareCondition(check.kind(), args);
            }
        }
    }

    // ── end / pause / resume / restart ──

    /** Ends the session: stops arrivals, records endedAt, freezes the statistics. */
    private ObjectNode finalizeSession(String sessionId, SimActor actor, String reason) {
        lifecycle.runLifecycleSweep(Instant.now());
        Instant now = Instant.now();
        SimulationSession session = tx.execute(x -> {
            SimulationSession s = db.require(SimulationSession.class, sessionId, "Session");
            if ("ENDED".equals(s.getStatus())) throw conflict("Session " + s.getCode() + " has already ended.");
            long pausedMs = s.getPausedMs() + (s.getPausedAt() != null ? now.toEpochMilli() - s.getPausedAt().toEpochMilli() : 0);
            int n = bulk("update SimulationSession s set s.status = 'ENDED', s.endedAt = :now, s.nextArrivalAt = null, s.pausedAt = null, s.pausedMs = :p"
                    + " where s.environmentId = :env and s.id = :id and s.status <> 'ENDED'", "now", now, "p", (int) pausedMs, "id", sessionId);
            if (n == 0) throw conflict("Session " + s.getCode() + " has already ended.");
            return s;
        });
        // No employee replies after the session ends.
        tx.executeWithoutResult(x -> bulk("update EmployeeReply r set r.status = 'CANCELLED', r.pendingKey = null, r.cancelReason = :reason, r.updatedAt = :now"
                + " where r.environmentId = :env and r.status = 'PENDING' and r.ticketId in (select t.id from Ticket t where t.environmentId = :env and t.sessionId = :s)",
                "reason", "the simulation session has ended", "now", Instant.now(), "s", sessionId));
        return tx.execute(x -> {
            ObjectNode st = stats.computeSessionStats(sessionId, now);
            db.require(SimulationSession.class, sessionId, "Session").setSummaryJson(st.toString()).setTicketCount(st.path("productivity").path("received").asInt());
            JsonNode score = st.path("performance").path("score");
            audit.log(actor, "SIMULATION_END", "SimulationSession", sessionId, "Ended " + session.getCode() + (reason != null ? " (" + reason + ")" : "") + ": "
                    + st.path("productivity").path("resolved").asInt() + "/" + st.path("productivity").path("received").asInt() + " resolved, score "
                    + (score.isNull() || score.isMissingNode() ? "n/a" : score.asString()));
            return st;
        });
    }

    public ObjectNode endSession(SimActor actor) {
        UUID env = Db.env();
        if (!lock.tryAcquire(env)) throw conflict("A simulation is already being started or ended — try again in a moment.");
        try {
            SimulationSession session = tx.execute(x -> activeSession());
            if (session == null || "ENDED".equals(session.getStatus())) throw conflict("There is no running simulation session to end.");
            return finalizeSession(session.getId(), actor, null);
        } finally {
            lock.release(env);
        }
    }

    public ObjectNode pauseSession(SimActor actor) {
        return tx.execute(x -> {
            SimulationSession session = activeSession();
            if (session == null || !"ACTIVE".equals(session.getStatus())) throw conflict("There is no active session to pause.");
            int n = bulk("update SimulationSession s set s.status = 'PAUSED', s.pausedAt = :now where s.environmentId = :env and s.id = :id and s.status = 'ACTIVE'", "now",
                    Instant.now(), "id", session.getId());
            if (n == 0) throw conflict("The session is no longer active.");
            audit.log(actor, "SIMULATION_PAUSE", "SimulationSession", session.getId(), "Paused " + session.getCode());
            return json.row(db.require(SimulationSession.class, session.getId(), "Session"));
        });
    }

    public ObjectNode resumeSession(SimActor actor) {
        return tx.execute(x -> {
            SimulationSession session = activeSession();
            if (session == null || !"PAUSED".equals(session.getStatus()) || session.getPausedAt() == null) throw conflict("There is no paused session to resume.");
            Instant now = Instant.now();
            long pausedFor = now.toEpochMilli() - session.getPausedAt().toEpochMilli();
            Instant next = session.getNextArrivalAt() != null ? session.getNextArrivalAt().plusMillis(pausedFor) : null;
            int n = bulk("update SimulationSession s set s.status = 'ACTIVE', s.pausedAt = null, s.pausedMs = :p, s.nextArrivalAt = :next where s.environmentId = :env"
                    + " and s.id = :id and s.status = 'PAUSED'", "p", (int) (session.getPausedMs() + pausedFor), "next", next, "id", session.getId());
            if (n == 0) throw conflict("The session is no longer paused.");
            audit.log(actor, "SIMULATION_RESUME", "SimulationSession", session.getId(), "Resumed " + session.getCode() + " after " + Math.round(pausedFor / 1000.0) + "s");
            return json.row(db.require(SimulationSession.class, session.getId(), "Session"));
        });
    }

    /** Service Desk "Restart Simulation": end the running session (results are kept) and start a fresh one. */
    public ObjectNode restartSimulation(SimActor actor, Object ticketCountRaw, String difficulty) {
        if (!actor.isAdmin()) throw conflict("Only administrators can restart the simulation.");
        double raw = ticketCountRaw == null ? DEFAULT_RESTART_TICKET_COUNT : jsNumber(ticketCountRaw);
        double ticketCount = Double.isFinite(raw) ? Math.floor(raw + 0.5) : raw;
        if (!Double.isFinite(ticketCount) || ticketCount < MIN_RESTART_TICKET_COUNT || ticketCount > MAX_RESTART_TICKET_COUNT) {
            throw conflict("Ticket count must be between " + MIN_RESTART_TICKET_COUNT + " and " + MAX_RESTART_TICKET_COUNT + ".");
        }
        SimulationSession running = tx.execute(x -> activeSession());
        String d = difficulty != null ? difficulty : running != null ? running.getDifficulty() : "MEDIUM";
        ObjectNode summary = startSession(actor, d, null, (int) ticketCount);
        String previous = summary.path("previousSessionCode").isNull() ? "none" : summary.path("previousSessionCode").asString();
        tx.executeWithoutResult(x -> audit.log(actor, "SIMULATION_RESTART", "SimulationSession", summary.path("session").path("id").asString(),
                "Restarted: " + previous + " -> " + summary.path("session").path("code").asString()));
        return summary;
    }

    /** JS Number(x) for request values. */
    static double jsNumber(Object v) {
        if (v instanceof Number n) return n.doubleValue();
        if (v instanceof Boolean b) return b ? 1 : 0;
        if (v instanceof String s) {
            String t = s.trim();
            if (t.isEmpty()) return 0;
            try {
                return Double.parseDouble(t);
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
        }
        return Double.NaN;
    }
}
