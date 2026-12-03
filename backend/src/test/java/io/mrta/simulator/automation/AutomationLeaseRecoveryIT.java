package io.mrta.simulator.automation;

import static io.mrta.simulator.support.BaselineFixture.ADMIN;
import static io.mrta.simulator.support.BaselineFixture.ADMIN_PASSWORD;
import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Automated Support survives a worker that dies mid-step (backend crash, container killed): the run's lease
 * (lock_token, locked_until) keeps every other worker off it until it expires, then the step is picked up again, without
 * duplicate timeline events; a step that keeps dying ends the run after MAX_STEP_ATTEMPTS instead of looping forever.
 *
 * The runs are scheduled an hour ahead and the clock is passed in, so the real heartbeat (which uses the wall clock)
 * never touches them.
 */
class AutomationLeaseRecoveryIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @Autowired
    AutomationService automation;

    UUID env;
    Instant t0;

    @BeforeEach
    void setUp() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        ApiClient alice = new ApiClient(port);
        env = UUID.fromString(alice.register("lease-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test", "Alice", "correct horse battery"));
        assertThat(alice.simSignIn(env.toString(), ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        t0 = Instant.now().plus(1, ChronoUnit.HOURS).truncatedTo(ChronoUnit.MILLIS);
    }

    /** Inside this environment's scope; reads and writes in a transaction so row-level security sees the environment. */
    private <T> T inEnv(Supplier<T> work) {
        try (var scope = EnvironmentContext.enter(env)) {
            return work.get();
        }
    }

    private <T> T read(Supplier<T> query) {
        return inEnv(() -> tx.execute(s -> query.get()));
    }

    /** A ticket and a queued run with two "start" steps (the first assigns the ticket, the second confirms it). */
    private String queuedRun() {
        String emp = "lease-emp-" + UUID.randomUUID();
        String ticket = "lease-ticket-" + UUID.randomUUID();
        String run = "lease-run-" + UUID.randomUUID();
        inEnv(() -> tx.execute(s -> {
            jdbc.sql("""
                    INSERT INTO employee (environment_id, id, employee_number, first_name, last_name, display_name, job_title, email, username,
                                          office_location, phone_extension)
                    VALUES (?, ?, ?, 'Lena', 'Ease', 'Lena Ease', 'Analyst', ?, ?, 'HQ', '1000')""")
                    .params(env, emp, "E-" + emp.substring(10, 18), emp + "@example.test", emp.substring(0, 18)).update();
            jdbc.sql("""
                    INSERT INTO ticket (environment_id, id, number, short_description, description, category, requesting_employee_id, sla_deadline)
                    VALUES (?, ?, ?, 'Lease test', 'Lease test', 'Software', ?, now() + interval '1 day')""")
                    .params(env, ticket, "INC-L" + ticket.substring(13, 21), emp).update();
            return jdbc.sql("""
                    INSERT INTO automation_run (environment_id, id, ticket_id, workflow, plan_json, status, next_step_at, created_at, updated_at)
                    VALUES (?, ?, ?, 'test', '{"conditions":[],"steps":[{"type":"start"},{"type":"start"}]}', 'QUEUED', ?, ?, ?)""")
                    .params(env, run, ticket, Timestamp.from(t0), Timestamp.from(t0), Timestamp.from(t0)).update();
        }));
        return run;
    }

    private Map<String, Object> row(String run) {
        return read(() -> jdbc.sql("SELECT status, step_index, attempts, lock_token, failure_reason FROM automation_run WHERE id = ?").param(run)
                .query().singleRow());
    }

    /** What a worker does when it claims a step (AutomationService.advance), then dies before finishing it. */
    private void crashWhileHolding(String run, Instant claimedAt) {
        int n = inEnv(() -> tx.execute(s -> jdbc.sql("""
                UPDATE automation_run SET status = 'RUNNING', lock_token = 'crashed-worker', locked_until = ?, attempts = attempts + 1
                WHERE id = ?""").params(Timestamp.from(claimedAt.plusSeconds(60)), run).update()));
        assertThat(n).isEqualTo(1);
    }

    private int step(Instant now) {
        return inEnv(() -> automation.runAutomation(now));
    }

    @Test
    void aCrashedWorkersLeaseBlocksOthersUntilItExpiresThenTheStepRunsOnce() {
        String run = queuedRun();
        assertThat(step(t0)).isEqualTo(1);
        assertThat(row(run)).containsEntry("status", "RUNNING").containsEntry("step_index", 1).containsEntry("attempts", 0).containsEntry("lock_token", null);

        Instant claimed = t0.plusSeconds(5);
        crashWhileHolding(run, claimed);
        // While the dead worker's lease is valid, nobody else touches the run.
        assertThat(step(claimed.plusSeconds(30))).isZero();
        assertThat(row(run)).containsEntry("step_index", 1).containsEntry("lock_token", "crashed-worker");
        // Once it expires, the step is picked up again and completes.
        assertThat(step(claimed.plusSeconds(61))).isEqualTo(1);
        assertThat(row(run)).containsEntry("step_index", 2).containsEntry("attempts", 0).containsEntry("lock_token", null);

        // The re-run step didn't duplicate the ticket's timeline: every event key is unique, each step's events once.
        var keys = read(() -> jdbc.sql("SELECT dedupe_key FROM ticket_event WHERE dedupe_key LIKE ?").param("run:" + run + ":%").query(String.class).list());
        assertThat(keys).doesNotHaveDuplicates().anyMatch(k -> k.contains(":s0:")).anyMatch(k -> k.contains(":s1:"));
        String ticket = read(() -> jdbc.sql("SELECT ticket_id FROM automation_run WHERE id = ?").param(run).query(String.class).single());
        long assigned = read(() -> jdbc.sql("SELECT count(*) FROM ticket_activity WHERE ticket_id = ? AND action = 'ASSIGNED'").param(ticket).query(Long.class).single());
        assertThat(assigned).isEqualTo(1);
    }

    @Test
    void aStepThatKeepsDyingEndsTheRunInsteadOfLoopingForever() {
        String run = queuedRun();
        assertThat(step(t0)).isEqualTo(1);
        // Each attempt is claimed and then dies; the next worker comes after the lease expired.
        for (int i = 0; i < AutomationService.MAX_STEP_ATTEMPTS; i++) crashWhileHolding(run, t0.plusSeconds(61L * i + 5));
        Instant at = t0.plusSeconds(61L * AutomationService.MAX_STEP_ATTEMPTS + 5);
        assertThat(row(run)).containsEntry("attempts", AutomationService.MAX_STEP_ATTEMPTS);
        assertThat(step(at)).isEqualTo(1);
        var r = row(run);
        assertThat(r).containsEntry("status", "FAILED");
        assertThat((String) r.get("failure_reason")).contains("failed " + AutomationService.MAX_STEP_ATTEMPTS + " times");
    }
}
