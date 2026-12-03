package io.mrta.simulator.automation;

import io.mrta.simulator.automation.Playbooks.NothingToChange;
import io.mrta.simulator.automation.Playbooks.Playbook;
import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceToolsService;
import io.mrta.simulator.domain.model.AutomationRun;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimOperatorRepository;
import io.mrta.simulator.simidentity.SimRole;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.SystemOperators;
import io.mrta.simulator.tickets.TicketLifecycleService;
import io.mrta.simulator.tickets.TicketResolutionService;
import io.mrta.simulator.timeline.TicketEventService;
import io.mrta.simulator.timeline.TicketEventService.EventInput;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import java.util.stream.IntStream;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of automationService.ts: Automated Support, a server-side virtual technician for portal tickets.
 *
 * A run is a persisted plan (start → connect → inspect each condition → identify → fix each failing condition → verify).
 * {@link #runAutomation} (every second from the heartbeat) performs at most one step per run per tick: a conditional
 * update claims the step with a lock token; a crash leaves the lock to expire and the step is retried (every step is
 * idempotent: events have dedupe keys, fixes re-check their condition first); retries are bounded, then the run fails
 * to a human; before any change the run re-checks it still owns an open ticket; fixes go through {@link Playbooks} as
 * the Automated Support identity; the validator decides success and resolution goes through
 * {@link TicketLifecycleService#resolveAfterAutomation}.
 *
 * Transactions: each part of a step commits on its own (as legacy's separate writes do). A fix runs in its own
 * transaction, so a failed change leaves nothing half-applied, and the failure is then recorded separately.
 */
@Service
public class AutomationService {

    private static final Logger log = LoggerFactory.getLogger(AutomationService.class);

    public static final int MAX_STEP_ATTEMPTS = 3;
    private static final long LOCK_MS = 60_000;
    private static final long RETRY_MS = 5_000;
    private static final List<String> ACTIVE = AutomationStatusService.ACTIVE;
    private static final List<String> OPEN = List.of("NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL");
    private static final String NAME = SystemOperators.AUTOMATION_NAME;

    private final Db db;
    private final TicketEventService events;
    private final Playbooks playbooks;
    private final ResolutionValidator validator;
    private final TicketResolutionService resolution;
    private final TicketLifecycleService lifecycle;
    private final DeviceToolsService remote;
    private final SystemOperators systemOperators;
    private final SimOperatorRepository operators;
    private final SimAuditService audit;
    private final AutomationStatusService status;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;
    private final boolean enabled;
    private final long stepDelayMs;
    private final Map<UUID, ReentrantLock> chains = new ConcurrentHashMap<>();

    public AutomationService(Db db, TicketEventService events, Playbooks playbooks, ResolutionValidator validator, TicketResolutionService resolution,
            TicketLifecycleService lifecycle, DeviceToolsService remote, SystemOperators systemOperators, SimOperatorRepository operators, SimAuditService audit,
            AutomationStatusService status, ObjectMapper mapper, PlatformTransactionManager txm, @Value("${mrta.automation.enabled:true}") boolean enabled,
            @Value("${mrta.automation.step-ms:2500}") String stepMs) {
        this.db = db;
        this.events = events;
        this.playbooks = playbooks;
        this.validator = validator;
        this.resolution = resolution;
        this.lifecycle = lifecycle;
        this.remote = remote;
        this.systemOperators = systemOperators;
        this.operators = operators;
        this.audit = audit;
        this.status = status;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
        this.enabled = enabled;
        this.stepDelayMs = parseDelay(stepMs);
    }

    /** Legacy stepDelayMs(): a finite number ≥ 0, else 2.5 s. */
    static long parseDelay(String raw) {
        try {
            double v = raw == null || raw.isBlank() ? 0 : Double.parseDouble(raw.strip());
            return Double.isFinite(v) && v >= 0 ? (long) v : 2500;
        } catch (NumberFormatException e) {
            return 2500;
        }
    }

    public boolean automationEnabled() {
        return enabled;
    }

    // ── plan ──

    public record Condition(String kind, List<String> args) {
        String check() {
            return kind + ":" + String.join(":", args);
        }
    }

    public record Plan(List<Condition> conditions, List<ObjectNode> steps) {
    }

    public record Eligibility(boolean ok, String code, String reason, Plan plan, String workflow) {
        static Eligibility no(String code, String reason) {
            return new Eligibility(false, code, reason, null, null);
        }
    }

    /** Whether Automated Support may work this ticket, and the plan if so. Read-only; call inside a transaction. */
    public Eligibility automationEligibility(Ticket t) {
        if (!enabled) return Eligibility.no("DISABLED", "Automated Support is turned off (MRTA_AUTOMATION_ENABLED=false).");
        if (!"PORTAL".equals(t.getSource())) return Eligibility.no("NOT_PORTAL", "Only employee portal tickets are handled automatically.");
        if (t.getResolutionCheck() == null || t.getResolutionCheck().isEmpty()) return Eligibility.no("MANUAL", "Manual triage: no simulated fault or validator is attached.");
        if ("EXISTING_FAULT".equals(t.getIntakeMatch()))
            return Eligibility.no("LINKED", "Linked to a fault that is already on another open ticket; it resolves when that one is fixed.");
        if (t.isAutoResolveSuspended()) return Eligibility.no("SUSPENDED", "The requester reopened this ticket although the check passes.");
        List<Condition> conditions = ResolutionValidator.splitCheck(t.getResolutionCheck()).stream().map(p -> new Condition(p.kind(), p.args())).toList();
        Set<String> unsupported = new LinkedHashSet<>();
        for (Condition c : conditions) if (playbooks.playbookFor(c.kind()) == null) unsupported.add(c.kind());
        if (!unsupported.isEmpty()) return Eligibility.no("UNSUPPORTED", "No automated workflow for: " + String.join(", ", unsupported) + ".");
        for (Condition c : conditions) {
            String why = playbooks.playbookFor(c.kind()).authorize(c.args());
            if (why != null) return Eligibility.no("UNAUTHORIZED", "Not automated because " + why + ".");
        }
        // One automated repair per resource at a time.
        Set<String> mine = new HashSet<>(resolution.ticketResourceIds(t));
        List<AutomationRun> others = db.list("from AutomationRun r where r.environmentId = :env and r.status in :s and r.ticketId <> :t", AutomationRun.class, "s", ACTIVE, "t",
                t.getId());
        for (AutomationRun r : others) {
            Ticket other = db.find(Ticket.class, r.getTicketId());
            if (other != null && resolution.ticketResourceIds(other).stream().anyMatch(mine::contains))
                return Eligibility.no("BUSY", "Another automated repair is already working on the same computer or account.");
        }
        List<String> devices = new ArrayList<>();
        for (Condition c : conditions) {
            String d = playbooks.playbookFor(c.kind()).device(c.args());
            if (d != null && !devices.contains(d)) devices.add(d);
        }
        List<Integer> fixOrder = IntStream.range(0, conditions.size()).boxed().sorted((a, b) -> Playbooks.fixOrder(conditions.get(a).kind()) - Playbooks.fixOrder(conditions.get(b).kind()))
                .toList();
        List<ObjectNode> steps = new ArrayList<>();
        steps.add(step("start"));
        for (String d : devices) steps.add(step("connect").put("deviceId", d));
        for (int i = 0; i < conditions.size(); i++) steps.add(step("inspect").put("c", i));
        steps.add(step("identify"));
        for (int i : fixOrder) steps.add(step("fix").put("c", i));
        steps.add(step("verify"));
        String workflow = conditions.stream().map(c -> playbooks.topicOf(c.kind(), c.args())).distinct().collect(Collectors.joining(" / "));
        return new Eligibility(true, null, null, new Plan(conditions, steps), workflow);
    }

    private ObjectNode step(String type) {
        return mapper.createObjectNode().put("type", type);
    }

    private String planJson(Plan p) {
        ObjectNode o = mapper.createObjectNode();
        ArrayNode cs = o.putArray("conditions");
        for (Condition c : p.conditions()) {
            ObjectNode n = cs.addObject().put("kind", c.kind());
            ArrayNode args = n.putArray("args");
            c.args().forEach(args::add);
        }
        ArrayNode steps = o.putArray("steps");
        p.steps().forEach(steps::add);
        return o.toString();
    }

    private Plan parsePlan(String json) {
        JsonNode n = mapper.readTree(json);
        List<Condition> cs = new ArrayList<>();
        for (JsonNode c : n.path("conditions")) {
            List<String> args = new ArrayList<>();
            for (JsonNode a : c.path("args")) args.add(a.asString());
            cs.add(new Condition(c.path("kind").asString(), args));
        }
        List<ObjectNode> steps = new ArrayList<>();
        for (JsonNode s : n.path("steps")) steps.add((ObjectNode) s);
        return new Plan(cs, steps);
    }

    /**
     * Called after a portal ticket is created or an access request approved. Starts a run when the ticket qualifies;
     * otherwise records (once) why it waits for a technician. Never creates a second run for a ticket.
     */
    @Transactional
    public AutomationRun queueAutomation(String ticketId, Instant at) {
        Instant now = at.truncatedTo(ChronoUnit.MILLIS);
        Ticket t = db.require(Ticket.class, ticketId, "Ticket");
        AutomationRun existing = runFor(ticketId);
        if (existing != null) return existing;
        Eligibility e = automationEligibility(t);
        if (!e.ok()) {
            if (!"NOT_PORTAL".equals(e.code()))
                events.recordEvent(new EventInput(ticketId, now, "STATUS_CHANGED",
                        "LINKED".equals(e.code()) ? "IT is already working on this same problem. Your ticket will update automatically when it's fixed."
                                : "This issue needs a technician to review it. Your ticket is waiting in the Service Desk queue.",
                        "Not automated — " + e.reason(), "SYSTEM", "Service Desk", null, null, "INFO", null, null, "AUTOMATION", "noauto:" + ticketId));
            return null;
        }
        SimActor op = systemOperators.automation();
        AutomationRun run = db.persist(new AutomationRun(Db.env(), Ids.newId()).setTicketId(ticketId).setStatus("QUEUED").setWorkflow(e.workflow())
                .setPlanJson(planJson(e.plan())).setNextStepAt(now).setCreatedAt(now).setUpdatedAt(now));
        db.flush();
        events.recordEvent(new EventInput(ticketId, now, "STATUS_CHANGED",
                "Your issue matches a " + e.workflow() + " problem IT can troubleshoot automatically. " + NAME + " will start shortly.",
                "Automation queued: " + e.plan().steps().size() + " steps (" + e.plan().conditions().stream().map(Condition::kind).collect(Collectors.joining(", ")) + ")",
                "AUTOMATION", NAME, null, null, "INFO", null, null, "AUTOMATION", "run:" + run.getId() + ":queued"));
        audit.log(op, "AUTOMATION_QUEUED", "Ticket", ticketId, t.getNumber() + ": " + e.workflow() + " workflow queued");
        return run;
    }

    private AutomationRun runFor(String ticketId) {
        return db.first("from AutomationRun r where r.environmentId = :env and r.ticketId = :t", AutomationRun.class, "t", ticketId).orElse(null);
    }

    // ── executor ──

    /** Executes every due step (one per run) in the current environment. Serialized per environment; locks across processes. */
    public int runAutomation(Instant now) {
        ReentrantLock lock = chains.computeIfAbsent(Db.env(), k -> new ReentrantLock());
        lock.lock();
        try {
            List<AutomationRun> due = tx.execute(s -> db.top(10,
                    "from AutomationRun r where r.environmentId = :env and r.status in :s and r.nextStepAt <= :now and (r.lockedUntil is null or r.lockedUntil < :now) order by r.nextStepAt",
                    AutomationRun.class, "s", ACTIVE, "now", now));
            int n = 0;
            for (AutomationRun run : due) if (advance(run, now)) n++;
            return n;
        } finally {
            lock.unlock();
        }
    }

    private static class StopRun extends RuntimeException {
        StopRun() {
            super(null, null, false, false);
        }
    }

    private final class RunContext {
        final AutomationRun run;
        final String token;
        final Instant now;
        final SimActor op;
        final Plan plan;
        final ArrayNode findings;
        final ArrayNode actions;
        private int n = 0;

        RunContext(AutomationRun run, String token, Instant now, SimActor op) {
            this.run = run;
            this.token = token;
            this.now = now;
            this.op = op;
            this.plan = parsePlan(run.getPlanJson());
            this.findings = (ArrayNode) mapper.readTree(run.getFindingsJson());
            this.actions = (ArrayNode) mapper.readTree(run.getActionsJson());
        }

        /** An automation event for this step (idempotent across retries of the same step). */
        void event(String category, String description, String detail, String resource, String outcome, String diagnostic) {
            events.recordEvent(new EventInput(run.getTicketId(), now, category, description, detail, "AUTOMATION", NAME, null, resource, outcome, diagnostic, null, "AUTOMATION",
                    "run:" + run.getId() + ":s" + run.getStepIndex() + ":" + n++));
        }

        void event(String category, String description, String detail, String outcome) {
            event(category, description, detail, null, outcome, null);
        }

        boolean hasFinding(int condition) {
            for (JsonNode f : findings) if (f.path("condition").asInt() == condition) return true;
            return false;
        }

        void finding(int condition, String text, String internal) {
            findings.addObject().put("at", iso(now)).put("condition", condition).put("text", text).put("internal", internal);
        }

        void action(String text, boolean ok, String internal) {
            actions.addObject().put("at", iso(Instant.now())).put("text", text).put("ok", ok).put("internal", internal);
        }
    }

    private static String iso(Instant i) {
        return i == null ? null : JsonConfig.JS_ISO.format(i);
    }

    private <T> T inTx(Supplier<T> work) {
        return tx.execute(s -> work.get());
    }

    private void inTx(Runnable work) {
        tx.executeWithoutResult(s -> work.run());
    }

    private boolean advance(AutomationRun seen, Instant now) {
        String token = UUID.randomUUID().toString();
        int claimed = inTx(() -> db.update(
                "update AutomationRun r set r.lockToken = :tok, r.lockedUntil = :until, r.attempts = r.attempts + 1, r.status = 'RUNNING', r.startedAt = coalesce(r.startedAt, :now), r.updatedAt = :now "
                        + "where r.environmentId = :env and r.id = :id and r.stepIndex = :step and r.status in :s and (r.lockedUntil is null or r.lockedUntil < :now)",
                "tok", token, "until", now.plusMillis(LOCK_MS), "now", now, "id", seen.getId(), "step", seen.getStepIndex(), "s", ACTIVE));
        if (claimed == 0) return false; // another worker has it
        AutomationRun run = inTx(() -> db.find(AutomationRun.class, seen.getId()));
        SimActor op = inTx(systemOperators::automation);
        RunContext ctx = new RunContext(run, token, now, op);
        ObjectNode step = run.getStepIndex() < ctx.plan.steps().size() ? ctx.plan.steps().get(run.getStepIndex()) : null;
        if (step == null) {
            inTx(() -> failRun(ctx, "The workflow ran out of steps without verifying the fix."));
            return true;
        }
        if (run.getAttempts() > MAX_STEP_ATTEMPTS) {
            inTx(() -> failRun(ctx, "Step " + (run.getStepIndex() + 1) + " (" + step.path("type").asString() + ") failed " + MAX_STEP_ATTEMPTS + " times"
                    + (seen.getFailureReason() != null && !seen.getFailureReason().isEmpty() ? ": " + seen.getFailureReason() : "") + "."));
            return true;
        }
        try {
            if ("next".equals(executeStep(ctx, step))) {
                inTx(() -> db.update("update AutomationRun r set r.stepIndex = r.stepIndex + 1, r.attempts = 0, r.lockToken = null, r.lockedUntil = null, r.failureReason = null, "
                        + "r.nextStepAt = :next, r.findingsJson = :f, r.actionsJson = :a, r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.lockToken = :tok",
                        "next", now.plusMillis(stepDelayMs), "f", ctx.findings.toString(), "a", ctx.actions.toString(), "now", now, "id", run.getId(), "tok", token));
            }
        } catch (StopRun stop) {
            return true;
        } catch (RuntimeException err) {
            // Unexpected error: release the lock and retry later (bounded by MAX_STEP_ATTEMPTS).
            String message = err.getMessage() != null ? err.getMessage() : err.toString();
            log.warn("[automation] {} step {} failed: {}", run.getId(), run.getStepIndex(), message);
            inTx(() -> db.update("update AutomationRun r set r.lockToken = null, r.lockedUntil = null, r.failureReason = :m, r.nextStepAt = :next, r.findingsJson = :f, "
                    + "r.actionsJson = :a, r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.lockToken = :tok", "m", message, "next", now.plusMillis(RETRY_MS), "f",
                    ctx.findings.toString(), "a", ctx.actions.toString(), "now", now, "id", run.getId(), "tok", token));
        }
        return true;
    }

    /** Stops unless this run still owns an open ticket; ends the run accordingly (committed) if not. */
    private void assertStillOurs(RunContext ctx) {
        boolean ours = inTx(() -> {
            AutomationRun run = db.find(AutomationRun.class, ctx.run.getId());
            if (run == null || !"RUNNING".equals(run.getStatus()) || !ctx.token.equals(run.getLockToken())) return false;
            Ticket t = db.find(Ticket.class, ctx.run.getTicketId());
            if (t == null || t.isArchived() || !OPEN.contains(t.getStatus())) {
                endRun(ctx, "CANCELLED", "The ticket was resolved, closed or archived outside the automated workflow.", null, null);
                return false;
            }
            if (t.getAssignedTechnicianId() != null && !t.getAssignedTechnicianId().equals(ctx.op.id())) {
                String who = operators.findByEnvironmentIdAndId(Db.env(), t.getAssignedTechnicianId()).map(SimOperator::getDisplayName).orElse(null);
                endRun(ctx, "TAKEN_OVER", "Reassigned to " + who + ".", who, t.getAssignedTechnicianId());
                return false;
            }
            return true;
        });
        if (!ours) throw new StopRun();
    }

    private String executeStep(RunContext ctx, ObjectNode step) {
        String ticketId = ctx.run.getTicketId();
        switch (step.path("type").asString()) {
            case "start" -> {
                return inTx(() -> {
                    Ticket ticket = db.require(Ticket.class, ticketId, "Ticket");
                    if (ticket.getAssignedTechnicianId() != null && !ticket.getAssignedTechnicianId().equals(ctx.op.id())) {
                        String who = operators.findByEnvironmentIdAndId(Db.env(), ticket.getAssignedTechnicianId()).map(SimOperator::getDisplayName).orElse(null);
                        endRun(ctx, "TAKEN_OVER", "A technician (" + who + ") already had the ticket.", who, ticket.getAssignedTechnicianId());
                        return "done";
                    }
                    if (!OPEN.contains(ticket.getStatus()) || ticket.isArchived()) {
                        endRun(ctx, "CANCELLED", "The ticket was no longer open.", null, null);
                        return "done";
                    }
                    int count = db.update("update Ticket t set t.assignedTechnicianId = :op, t.status = 'IN_PROGRESS', t.updatedAt = :at where t.environmentId = :env and t.id = :id "
                            + "and (t.assignedTechnicianId is null or t.assignedTechnicianId = :op) and t.status in :open", "op", ctx.op.id(), "at", Instant.now(), "id", ticketId, "open", OPEN);
                    if (count == 0) throw new IllegalStateException("The ticket changed before Automated Support could pick it up.");
                    if (!ctx.op.id().equals(ticket.getAssignedTechnicianId())) {
                        activity(ticketId, NAME, "ASSIGNED", "Assigned to " + NAME + " (automated workflow)", ctx.now);
                        activity(ticketId, NAME, "STATUS_CHANGED", "Status -> IN_PROGRESS", ctx.now);
                    }
                    audit.log(ctx.op, "AUTOMATION_STARTED", "Ticket", ticketId, ticket.getNumber() + ": " + ctx.run.getWorkflow() + " workflow started");
                    ctx.event("TICKET_ASSIGNED", NAME + " picked up your ticket.", null, "INFO");
                    ctx.event("INVESTIGATION_STARTED", NAME + " has started investigating your " + ctx.run.getWorkflow() + " issue.", null, "IN_PROGRESS");
                    return "next";
                });
            }
            case "connect" -> {
                assertStillOurs(ctx);
                String deviceId = step.path("deviceId").asString();
                return inTx(() -> {
                    var r = remote.connectRemoteSession(deviceId, ctx.op, "rdp");
                    if (!r.ok() && r.outOfBandAvailable()) r = remote.connectRemoteSession(deviceId, ctx.op, "oob");
                    String host = r.hostname() != null ? r.hostname() : "your computer";
                    if (!r.ok()) {
                        ctx.event("DIAGNOSTIC_PERFORMED", NAME + " couldn't connect to your computer (" + host + ").", r.message(), host, "FAILED", null);
                        failRun(ctx, "Couldn't reach " + host + ": " + r.message());
                        return "done";
                    }
                    boolean oob = "oob".equals(r.mode());
                    ctx.finding(-1, oob ? "Connected to " + host + " through the out-of-band console (Remote Desktop unavailable)." : "Connected to " + host + " remotely.", r.message());
                    ctx.event("DIAGNOSTIC_PERFORMED",
                            oob ? "Your computer (" + host + ") isn't reachable over the network, so " + NAME + " connected through its out-of-band management console."
                                    : "Connected to your computer (" + host + ") remotely.",
                            r.mode() + " session: " + r.message(), host, "SUCCESS", null);
                    return "next";
                });
            }
            case "inspect" -> {
                assertStillOurs(ctx);
                Condition c = ctx.plan.conditions().get(step.path("c").asInt());
                return inTx(() -> {
                    var ins = playbooks.playbookFor(c.kind()).inspect(c.args());
                    ctx.event("DIAGNOSTIC_PERFORMED", ins.employee(), ins.internal(), ins.resource(), "INFO", ins.diagnostic());
                    return "next";
                });
            }
            case "identify" -> {
                assertStillOurs(ctx);
                return inTx(() -> {
                    int failing = 0;
                    for (int i = 0; i < ctx.plan.conditions().size(); i++) {
                        Condition c = ctx.plan.conditions().get(i);
                        var v = validator.validateResolution(c.check());
                        if (v.ok()) continue;
                        failing++;
                        String text = playbooks.playbookFor(c.kind()).issue(c.args());
                        if (!ctx.hasFinding(i)) ctx.finding(i, text, v.reason());
                        ctx.event("ISSUE_IDENTIFIED", text, v.reason(), "INFO");
                    }
                    if (failing == 0) ctx.event("DIAGNOSTIC_PERFORMED", "No fault is present any more — the problem appears to have been fixed already.", null, "INFO");
                    return "next";
                });
            }
            case "fix" -> {
                Condition c = ctx.plan.conditions().get(step.path("c").asInt());
                if (Boolean.TRUE.equals(inTx(() -> validator.validateResolution(c.check()).ok()))) return "next"; // nothing to do (or fixed meanwhile)
                assertStillOurs(ctx);
                Playbook pb = playbooks.playbookFor(c.kind());
                inTx(() -> ctx.event("CORRECTIVE_ACTION_STARTED", pb.fixing(c.args()), null, "IN_PROGRESS"));
                int mark = ctx.n;
                try {
                    return inTx(() -> {
                        String done = pb.fix(c.args(), ctx.op);
                        ctx.action(done, true, c.kind());
                        ctx.event("CORRECTIVE_ACTION_COMPLETED", done, null, "SUCCESS");
                        return "next";
                    });
                } catch (StopRun stop) {
                    throw stop;
                } catch (RuntimeException err) {
                    String message = err.getMessage() != null ? err.getMessage() : err.toString();
                    ctx.n = mark;
                    if (ctx.actions.size() > 0 && ctx.actions.get(ctx.actions.size() - 1).path("ok").asBoolean() && c.kind().equals(ctx.actions.get(ctx.actions.size() - 1).path("internal").asString()))
                        ctx.actions.remove(ctx.actions.size() - 1); // the rolled-back success entry
                    ctx.action("Attempted " + c.kind(), false, message);
                    inTx(() -> {
                        ctx.event("CORRECTIVE_ACTION_COMPLETED",
                                err instanceof NothingToChange ? "The usual fix doesn't apply here — the cause is something else." : "The change couldn't be completed.", message, "FAILED");
                        failRun(ctx, c.kind() + ": " + message);
                    });
                    return "done";
                }
            }
            case "verify" -> {
                assertStillOurs(ctx);
                return verify(ctx);
            }
            default -> throw new IllegalStateException("Unknown step " + step);
        }
    }

    private String verify(RunContext ctx) {
        String ticketId = ctx.run.getTicketId();
        var v = inTx(() -> {
            Ticket ticket = db.require(Ticket.class, ticketId, "Ticket");
            List<String> labels = ctx.plan.conditions().stream().map(c -> playbooks.playbookFor(c.kind()).verify()).distinct().toList();
            ctx.event("VERIFICATION_STARTED", "Running a final check: " + String.join("; ", labels).toLowerCase(java.util.Locale.ROOT) + ".", null, "IN_PROGRESS");
            var result = validator.validateResolution(ticket.getResolutionCheck());
            if (!result.ok()) {
                ctx.event("VERIFICATION_FAILED", "The final check didn't pass — the problem isn't fully fixed yet.", result.reason(), "FAILED");
                failRun(ctx, "Verification failed: " + result.reason());
                return null;
            }
            List<String> reasons = result.conditions().stream().map(ResolutionValidator.ConditionResult::reason).toList();
            ctx.event("VERIFICATION_PASSED", "The final check passed — the problem is fixed.", String.join(" ", reasons), "SUCCESS");
            return automationNotes(ctx, ticket, reasons);
        });
        if (v == null) return "done";
        boolean resolved = lifecycle.resolveAfterAutomation(ticketId, v, ctx.now);
        inTx(() -> {
            Ticket after = db.require(Ticket.class, ticketId, "Ticket");
            if (!resolved && !List.of("RESOLVED", "CLOSED").contains(after.getStatus())) {
                failRun(ctx, "The ticket changed while it was being resolved.");
                return;
            }
            db.update("update AutomationRun r set r.status = 'SUCCEEDED', r.finishedAt = :now, r.lockToken = null, r.lockedUntil = null, r.stepIndex = r.stepIndex + 1, "
                    + "r.findingsJson = :f, r.actionsJson = :a, r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.lockToken = :tok", "now", ctx.now, "f",
                    ctx.findings.toString(), "a", ctx.actions.toString(), "id", ctx.run.getId(), "tok", ctx.token);
            audit.log(ctx.op, "AUTOMATION_SUCCEEDED", "Ticket", ticketId, after.getNumber() + ": verified and resolved");
        });
        return "done";
    }

    /** Factual notes: what was found, what was done (and by whom), the validator's result. */
    private String automationNotes(RunContext ctx, Ticket ticket, List<String> satisfied) {
        Employee requester = ticket.getRequestingEmployeeId() == null ? null : db.find(Employee.class, ticket.getRequestingEmployeeId());
        Device device = ticket.getAffectedDeviceId() == null ? null : db.find(Device.class, ticket.getAffectedDeviceId());
        Instant since = ctx.run.getStartedAt() != null ? ctx.run.getStartedAt() : ctx.run.getCreatedAt();
        var others = resolution.correctiveActionsFor(ticket, since, ctx.now).stream().filter(a -> !NAME.equals(a.actorName())).toList();
        List<JsonNode> done = new ArrayList<>();
        for (JsonNode a : ctx.actions) if (a.path("ok").asBoolean()) done.add(a);
        List<String> issues = new ArrayList<>();
        for (JsonNode f : ctx.findings) if (f.path("condition").asInt() >= 0) issues.add(f.path("text").asString());
        String actions = done.isEmpty() ? "none by " + NAME + "."
                : done.stream().map(a -> a.path("text").asString() + " (" + time(a.path("at").asString()) + " UTC)").collect(Collectors.joining(" "));
        if (!others.isEmpty()) actions += " Also recorded on this ticket's resources: "
                + others.stream().map(a -> a.actorName() + " — " + a.action().replace("_", " ").toLowerCase(java.util.Locale.ROOT) + " (" + time(iso(a.at())) + " UTC)")
                        .collect(Collectors.joining("; "))
                + ".";
        return String.join("\n",
                "Investigated: " + ctx.run.getWorkflow() + " issue reported by " + (requester != null ? requester.getDisplayName() : "the requester")
                        + (device != null ? " on " + device.getHostname() : "") + ".",
                "Found: " + (issues.isEmpty() ? "no fault was present when checked." : String.join(" ", issues)),
                "Action taken: " + actions,
                "Verification: automated validation passed at " + time(iso(ctx.now)) + " UTC — " + String.join(" ", satisfied),
                "Resolved by: " + NAME + " (automated workflow; no technician performed these steps) at " + iso(ctx.now) + ".");
    }

    private static String time(String iso) {
        return iso.substring(11, 19);
    }

    private static String handoff(JsonNode findings, JsonNode actions) {
        List<String> f = new ArrayList<>();
        for (JsonNode x : findings) f.add("• " + x.path("text").asString() + (has(x, "internal") ? " [" + x.path("internal").asString() + "]" : ""));
        List<String> a = new ArrayList<>();
        for (JsonNode x : actions)
            a.add("• " + (x.path("ok").asBoolean() ? "" : "FAILED: ") + x.path("text").asString() + (has(x, "internal") ? " [" + x.path("internal").asString() + "]" : ""));
        return "Findings:\n" + (f.isEmpty() ? "• (none recorded)" : String.join("\n", f)) + "\nActions:\n" + (a.isEmpty() ? "• (no changes made)" : String.join("\n", a));
    }

    private static boolean has(JsonNode x, String key) {
        JsonNode v = x.get(key);
        return v != null && !v.isNull() && !(v.isString() && v.asString().isEmpty());
    }

    private void activity(String ticketId, String actor, String action, String details, Instant at) {
        db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(ticketId).setActor(actor).setAction(action).setDetails(details).setTimestamp(at));
    }

    private void comment(String ticketId, String body, Instant at) {
        db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(ticketId).setAuthorType("SYSTEM").setAuthorName(NAME).setVisibility("INTERNAL").setBody(body)
                .setCreatedAt(at));
    }

    /** Ends a run without success and hands the ticket to the Unassigned queue. Call inside a transaction. */
    private void failRun(RunContext ctx, String reason) {
        int count = db.update("update AutomationRun r set r.status = 'FAILED', r.failureReason = :reason, r.finishedAt = :now, r.lockToken = null, r.lockedUntil = null, "
                + "r.findingsJson = :f, r.actionsJson = :a, r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.status in :s", "reason", reason, "now", ctx.now, "f",
                ctx.findings.toString(), "a", ctx.actions.toString(), "id", ctx.run.getId(), "s", ACTIVE);
        if (count == 0) return;
        Ticket t = db.require(Ticket.class, ctx.run.getTicketId(), "Ticket");
        int returned = db.update("update Ticket t set t.assignedTechnicianId = null, t.status = 'NEW', t.updatedAt = :at where t.environmentId = :env and t.id = :id "
                + "and t.assignedTechnicianId = :op and t.status in :open", "at", Instant.now(), "id", t.getId(), "op", ctx.op.id(), "open", OPEN);
        if (returned > 0) activity(t.getId(), NAME, "ASSIGNED", "Unassigned — returned to the queue for a technician", ctx.now);
        comment(t.getId(), NAME + " stopped without resolving this ticket: " + reason + "\nThe ticket is back in the Unassigned queue for a technician.\n" + handoff(ctx.findings, ctx.actions),
                ctx.now);
        ctx.event("AUTOMATION_STOPPED", NAME + " couldn't fix this automatically, so your ticket has been passed to the Service Desk team. A technician will review it.", reason,
                "FAILED");
        audit.log(ctx.op, "AUTOMATION_FAILED", "Ticket", t.getId(), t.getNumber() + ": " + reason, false, null);
    }

    /** Ends a run because a person has the ticket (TAKEN_OVER) or it closed elsewhere (CANCELLED). Call inside a transaction. */
    private void endRun(RunContext ctx, String status, String reason, String byName, String byId) {
        int count = db.update("update AutomationRun r set r.status = :st, r.failureReason = :reason, r.takenOverById = :byId, r.takenOverByName = :byName, r.finishedAt = :now, "
                + "r.lockToken = null, r.lockedUntil = null, r.findingsJson = :f, r.actionsJson = :a, r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.status in :s",
                "st", status, "reason", reason, "byId", byId, "byName", byName, "now", ctx.now, "f", ctx.findings.toString(), "a", ctx.actions.toString(), "id", ctx.run.getId(), "s",
                ACTIVE);
        if (count == 0) return;
        ctx.event("AUTOMATION_STOPPED", "TAKEN_OVER".equals(status) ? (byName != null ? byName : "A technician") + " is now handling your ticket instead of " + NAME + "."
                : NAME + " stopped because your ticket was already updated by the Service Desk.", reason, "INFO");
    }

    // ── take-over ──

    private boolean isSystem(SimActor actor) {
        return operators.findByEnvironmentIdAndId(Db.env(), actor.id()).map(SimOperator::isSystem).orElse(false);
    }

    /**
     * A technician takes the ticket over from Automated Support: the run stops at once (an in-flight step re-checks
     * ownership before changing anything), the ticket is assigned to {@code assignTo}, and the findings are handed over
     * as a work note. {@code alreadyAssigned}: called from assignTicket, which did the assignment itself. Call inside a
     * transaction; throws {@link ApiException} (403/409) as legacy's AutomationError.
     */
    public AutomationRun takeOverAutomation(String ticketId, SimActor actor, SimActor assignTo, boolean alreadyAssigned, boolean returnedToQueue) {
        if (actor.role() == SimRole.EMPLOYEE || isSystem(actor)) throw ApiException.status(403, "Only a technician or administrator can take over a ticket.");
        SimActor assignee = assignTo != null ? assignTo : actor;
        AutomationRun run = runFor(ticketId);
        if (run == null || !ACTIVE.contains(run.getStatus())) throw ApiException.status(409, "Automated Support isn't working on this ticket.");
        Instant now = Instant.now().truncatedTo(ChronoUnit.MILLIS);
        int count = db.update("update AutomationRun r set r.status = 'TAKEN_OVER', r.takenOverById = :byId, r.takenOverByName = :byName, r.failureReason = :reason, "
                + "r.finishedAt = :now, r.lockToken = null, r.lockedUntil = null, r.updatedAt = :now where r.environmentId = :env and r.id = :id and r.status in :s", "byId",
                assignee.id(), "byName", assignee.displayName(), "reason", "Taken over by " + assignee.displayName(), "now", now, "id", run.getId(), "s", ACTIVE);
        if (count == 0) throw ApiException.status(409, "Automated Support finished with this ticket a moment ago — refresh.");
        int stepIndex = run.getStepIndex();
        String findings = run.getFindingsJson(), actions = run.getActionsJson();
        db.em().refresh(run); // the bulk update bypassed the persistence context: later reads in this transaction must see it
        Ticket ticket = db.require(Ticket.class, ticketId, "Ticket");
        if (!alreadyAssigned) {
            ticket.setAssignedTechnicianId(assignee.id()).setStatus(OPEN.contains(ticket.getStatus()) ? "IN_PROGRESS" : ticket.getStatus()).setUpdatedAt(now);
            activity(ticketId, actor.displayName(), "ASSIGNED", "Assigned to " + assignee.displayName(), now);
        }
        comment(ticketId, assignee.displayName() + " took over from " + NAME + " at step " + (stepIndex + 1) + ". Nothing further will be changed automatically.\n"
                + handoff(mapper.readTree(findings), mapper.readTree(actions)), now);
        db.flush();
        events.recordEvent(new EventInput(ticketId, now, "AUTOMATION_STOPPED",
                returnedToQueue ? NAME + " stopped: your ticket was moved to the Service Desk queue for a technician."
                        : assignee.displayName() + " took over your ticket from " + NAME + " and will continue troubleshooting.",
                "Takeover by " + actor.displayName(), "TECHNICIAN", actor.displayName(), null, null, "INFO", null, null, "AUTOMATION", "run:" + run.getId() + ":takeover"));
        audit.log(actor, "AUTOMATION_TAKEN_OVER", "Ticket", ticketId, ticket.getNumber() + ": taken over from " + NAME + " by " + assignee.displayName());
        return run;
    }

    /** From assignTicket: a person assigning (or unassigning) a ticket Automated Support is working is a takeover. Never throws. */
    public void takeOverOnAssign(String ticketId, SimActor actor, SimActor assignee, boolean returnedToQueue) {
        AutomationRun run = runFor(ticketId);
        if (run == null || !ACTIVE.contains(run.getStatus()) || actor.role() == SimRole.EMPLOYEE || isSystem(actor)) return;
        try {
            takeOverAutomation(ticketId, actor, assignee, true, returnedToQueue);
        } catch (ApiException e) {
            // legacy: .catch(() => undefined)
        }
    }

    /** POST /tickets/{id}/automation {action: "take-over"}. */
    public ObjectNode takeOver(String ticketId, SimActor actor) {
        return inTx(() -> {
            takeOverAutomation(ticketId, actor, null, false, false);
            return status.automationStatus(ticketId);
        });
    }

    public ObjectNode statusOf(String ticketId) {
        return inTx(() -> status.automationStatus(ticketId));
    }
}
