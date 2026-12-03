package io.mrta.simulator.jobs;

import io.mrta.simulator.automation.AutomationService;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.conversations.ConversationService;
import io.mrta.simulator.environments.EnvironmentStatus;
import io.mrta.simulator.environments.TrainingEnvironmentRepository;
import java.time.Instant;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;

/**
 * The background heartbeat (legacy ticketGeneratorScheduler.ts + the 1-second reply timer), run per READY environment,
 * each inside its own environment scope so row-level security applies. Disabled with mrta.heartbeat.enabled=false.
 */
@Configuration
@EnableScheduling
@ConditionalOnProperty(name = "mrta.heartbeat.enabled", havingValue = "true", matchIfMissing = true)
public class Heartbeat {

    private static final Logger log = LoggerFactory.getLogger(Heartbeat.class);

    private final TrainingEnvironmentRepository environments;
    private final ConversationService conversations;
    private final AutomationService automation;
    private final io.mrta.simulator.tickets.TicketLifecycleService lifecycle;
    private final io.mrta.simulator.timeline.TicketEventService timeline;
    private final io.mrta.simulator.mistakes.MistakeService mistakes;
    private final io.mrta.simulator.sessions.TicketGeneratorService generator;
    private final io.mrta.simulator.incidents.MajorIncidentGenerator incidents;
    private final io.mrta.simulator.shares.AccessRequestService requests;
    private final io.mrta.simulator.monitoring.MonitoringService monitoring;
    private final io.mrta.simulator.tickets.SystemOperators systemOperators;
    private final org.springframework.transaction.support.TransactionTemplate tx;
    private final io.mrta.simulator.sessions.SimulationService simulation;
    private final java.util.Set<java.util.UUID> requesterAudited = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private final java.util.Set<String> inFlight = java.util.concurrent.ConcurrentHashMap.newKeySet();
    /** How long after a trainee's last request an environment stops being simulated (resumes on the next request). */
    private final java.time.Duration idleAfter;
    /** One pool per job, so the 1-second jobs never queue behind a round of 5-second work. */
    private final java.util.Map<String, java.util.concurrent.ExecutorService> workers;

    private static java.util.concurrent.ExecutorService pool(String name, int size) {
        java.util.concurrent.atomic.AtomicInteger n = new java.util.concurrent.atomic.AtomicInteger();
        return java.util.concurrent.Executors.newFixedThreadPool(size, r -> {
            Thread t = new Thread(r, name + "-" + n.incrementAndGet());
            t.setDaemon(true);
            return t;
        });
    }

    Heartbeat(TrainingEnvironmentRepository environments, ConversationService conversations, AutomationService automation,
            io.mrta.simulator.tickets.TicketLifecycleService lifecycle, io.mrta.simulator.timeline.TicketEventService timeline,
            io.mrta.simulator.mistakes.MistakeService mistakes, io.mrta.simulator.sessions.TicketGeneratorService generator,
            io.mrta.simulator.incidents.MajorIncidentGenerator incidents, io.mrta.simulator.shares.AccessRequestService requests,
            io.mrta.simulator.monitoring.MonitoringService monitoring, io.mrta.simulator.tickets.SystemOperators systemOperators,
            org.springframework.transaction.PlatformTransactionManager txm, io.mrta.simulator.sessions.SimulationService simulation,
            @org.springframework.beans.factory.annotation.Value("${mrta.heartbeat.workers:4}") int workerCount,
            @org.springframework.beans.factory.annotation.Value("${mrta.heartbeat.idle-after:PT30M}") java.time.Duration idleAfter) {
        this.idleAfter = idleAfter;
        this.simulation = simulation;
        this.workers = java.util.Map.of("heartbeat", pool("heartbeat", workerCount), "automation", pool("automation", 2), "replies", pool("replies", 1));
        this.mistakes = mistakes;
        this.generator = generator;
        this.incidents = incidents;
        this.requests = requests;
        this.monitoring = monitoring;
        this.systemOperators = systemOperators;
        this.tx = new org.springframework.transaction.support.TransactionTemplate(txm);
        this.lifecycle = lifecycle;
        this.timeline = timeline;
        this.environments = environments;
        this.conversations = conversations;
        this.automation = automation;
    }

    /**
     * Legacy's 1-second automation timer: Automated Support's due steps (one per run; a lifecycle sweep after any), then
     * the Live Technician Activity projection so portal timelines follow real changes closely.
     */
    @Scheduled(fixedDelay = 1000, initialDelay = 5000)
    void automationSteps() {
        dispatch("automation", env -> {
            if (automation.runAutomation(Instant.now()) > 0) lifecycle.runLifecycleSweep(Instant.now());
            timeline.projectTicketEvents();
        });
    }

    /**
     * Legacy's 5-second heartbeat, per environment: new admin actions assessed for mistakes, the lifecycle sweep, the
     * session's arrival schedule (an outage may start after a normal arrival, within the session's budget), temporary
     * share access that has ended, and a Network Monitoring poll. Each step fails on its own.
     */
    @Scheduled(fixedDelay = 5000, initialDelay = 5000)
    void heartbeat() {
        dispatch("heartbeat", env -> {
            // Legacy's startup requester audit, once per environment per process.
            if (requesterAudited.add(env)) step(env, "requester audit", () -> {
                int removed = simulation.auditRequesterConflicts(Instant.now());
                if (removed > 0) log.info("[startup] Requester audit for {}: removed {} active ticket(s) raised by a technician from the queue.", env, removed);
            });
            step(env, "admin actions", () -> mistakes.processAdminActions(Instant.now()));
            step(env, "lifecycle sweep", () -> lifecycle.runLifecycleSweep(Instant.now()));
            step(env, "arrivals", () -> {
                if ("generated".equals(generator.processArrivals(Instant.now())))
                    incidents.maybeStartMajorIncident(tx.execute(s -> systemOperators.system()), Math::random);
            });
            step(env, "access expiry", () -> requests.expireTemporaryAccess(Instant.now()));
            step(env, "monitoring poll", () -> monitoring.pollMonitoring(Instant.now(), false));
        });
    }

    /**
     * Runs one job for every READY environment on the worker pool (that job's own pool) and returns at once. The scheduler runs every
     * fixed-delay task on one thread, so a job that worked through the environments itself would hold up the 1-second
     * jobs (automation steps, replies) behind a slow sweep; here each (job, environment) runs on its own, and is skipped
     * while its previous tick is still working. Platform threads: each job's pool bounds how many environments it works at
     * once. (Serialized sections use ReentrantLock, never synchronized, which pins a virtual thread's carrier on Java 21:
     * see ArchitectureTest.)
     */
    private void dispatch(String job, java.util.function.Consumer<java.util.UUID> work) {
        Instant now = Instant.now();
        for (var env : environments.findByStatus(EnvironmentStatus.READY)) {
            if (!live(env, now, idleAfter)) continue;
            String key = job + ":" + env.getId();
            if (!inFlight.add(key)) continue;
            try {
                workers.get(job).execute(() -> {
                    try (var scope = EnvironmentContext.enter(env.getId())) {
                        work.accept(env.getId());
                    } catch (RuntimeException e) {
                        log.error("[heartbeat] {} failed for {}", job, env.getId(), e);
                    } finally {
                        inFlight.remove(key);
                    }
                });
            } catch (java.util.concurrent.RejectedExecutionException e) {
                inFlight.remove(key);
            }
        }
    }

    /**
     * Whether the simulation runs for this environment now. Templates never do (they are only cloned). Others run while
     * someone has used them within {@code idleAfter}: an idle environment is like the legacy server being switched off,
     * and picks up where it was on the trainee's next request (EnvironmentScopeInterceptor records activity).
     */
    static boolean live(io.mrta.simulator.environments.TrainingEnvironment env, Instant now, java.time.Duration idleAfter) {
        if (env.getKind() == io.mrta.simulator.environments.EnvironmentKind.TEMPLATE) return false;
        Instant last = env.getLastActivityAt();
        return last != null && !last.isBefore(now.minus(idleAfter));
    }

    @jakarta.annotation.PreDestroy
    void stop() {
        workers.values().forEach(java.util.concurrent.ExecutorService::shutdownNow);
    }

    private static void step(java.util.UUID env, String what, Runnable work) {
        try {
            work.run();
        } catch (RuntimeException e) {
            log.error("[heartbeat] {} failed for {}", what, env, e);
        }
    }

    /** Requester replies that are due (legacy: a 1 s timer plus the heartbeat). */
    @Scheduled(fixedDelay = 1000, initialDelay = 5000)
    void employeeReplies() {
        dispatch("replies", env -> conversations.processEmployeeReplies(Instant.now(), Math::random));
    }
}
