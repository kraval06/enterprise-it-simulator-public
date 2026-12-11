package io.mrta.simulator.sessions;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assumptions.assumeThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.legacy.BaselineTemplateService;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperatorRepository;
import io.mrta.simulator.support.PostgresIntegrationTest;
import io.mrta.simulator.tickets.SystemOperators;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * A session reset repairs a fault and must not leave it alive in a Group Policy drive-map snapshot recorded while the
 * fault was in place. Mirrors the legacy test in tests/zz-gpo-snapshot-reset.test.ts.
 */
class GpoSnapshotResetIT extends PostgresIntegrationTest {

    static final Path BASELINE = Path.of("target/legacy-baseline.db");

    @Autowired
    BaselineTemplateService templates;

    @Autowired
    PlatformAccountRepository accounts;

    @Autowired
    SimOperatorRepository operators;

    @Autowired
    SimulationService simulation;

    @Autowired
    DriveMapService drives;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    UUID env;

    private <T> T inEnv(Supplier<T> work) {
        try (var scope = EnvironmentContext.enter(env)) {
            return work.get();
        }
    }

    private <T> T read(Supplier<T> query) {
        return inEnv(() -> tx.execute(s -> query.get()));
    }

    private int write(String sql, Object... params) {
        return inEnv(() -> tx.execute(s -> jdbc.sql(sql).params(params).update()));
    }

    private String one(String sql, Object... params) {
        return read(() -> jdbc.sql(sql).params(params).query(String.class).single());
    }

    private String snapshot(String employeeId) {
        return one("SELECT gpo_drives_json FROM employee WHERE id = ?", employeeId);
    }

    private Instant appliedAt(String employeeId) {
        return read(() -> jdbc.sql("SELECT gpo_applied_at FROM employee WHERE id = ?").param(employeeId).query(Instant.class).single());
    }

    @Test
    void aSessionResetRefreshesDriveMapsAppliedWhileTheFinanceGpoWasUnlinked() throws Exception {
        assumeThat(Files.exists(BASELINE)).as("legacy baseline built").isTrue();
        UUID owner = accounts.save(new PlatformAccount("gpo-" + UUID.randomUUID() + "@example.test", "Gpo", "{noop}x", PlatformRole.TRAINEE)).getId();
        env = templates.importDeveloper(BASELINE, owner, "gpo-snapshot").environmentId();
        SimActor admin = inEnv(() -> tx.execute(s -> SystemOperators.actor(operators.findByEnvironmentIdAndUsername(env, "admin").orElseThrow())));
        inEnv(() -> simulation.startSession(admin, "MEDIUM", 1L, 0));

        String gpo = one("SELECT id FROM group_policy_object WHERE name = 'Map Network Drives - Finance'");
        String ou = one("SELECT id FROM organizational_unit WHERE name = 'Finance'");
        String finance = one("SELECT e.id FROM employee e WHERE e.organizational_unit_id = ? AND e.deleted_at IS NULL ORDER BY e.id LIMIT 1", ou);
        String other = one("SELECT e.id FROM employee e WHERE e.organizational_unit_id <> ? AND e.deleted_at IS NULL ORDER BY e.id LIMIT 1", ou);

        // Both have policy applied while everything is healthy: Finance gets F:.
        inEnv(() -> tx.execute(s -> drives.applyUserPolicy(finance, Instant.now().minusSeconds(3600))));
        inEnv(() -> tx.execute(s -> drives.applyUserPolicy(other, Instant.now().minusSeconds(3600))));
        assertThat(snapshot(finance)).contains("\"F:\"");
        Instant otherApplied = appliedAt(other);

        // The "Drive-mapping GPO unlinked" fault, with its open ticket; the Finance user signs in while it's in place.
        assertThat(write("DELETE FROM gpo_link WHERE gpo_id = ? AND ou_id = ?", gpo, ou)).isEqualTo(1);
        write("""
                INSERT INTO ticket (environment_id, id, number, short_description, description, category, requesting_employee_id, sla_deadline, resolution_check)
                VALUES (?, ?, 'INC9900001', 'The Finance drive is gone', 'GPO snapshot reset test.', 'Group Policy', ?, now() + interval '1 day', ?)""",
                env, "gpo-ticket-" + UUID.randomUUID(), finance, "gpo_linked:" + gpo + ":" + ou);
        inEnv(() -> tx.execute(s -> drives.applyUserPolicy(finance, Instant.now())));
        assertThat(snapshot(finance)).doesNotContain("\"F:\"");

        // A new session repairs the link, and the stale snapshot with it.
        inEnv(() -> simulation.startSession(admin, "MEDIUM", 2L, 0));
        assertThat(read(() -> jdbc.sql("SELECT count(*) FROM gpo_link WHERE gpo_id = ? AND ou_id = ?").params(gpo, ou).query(Long.class).single())).isEqualTo(1);
        assertThat(snapshot(finance)).as("F: is back without another sign-in").contains("\"F:\"");
        assertThat(appliedAt(other)).as("a snapshot that already matched policy is left alone").isEqualTo(otherApplied);
    }
}
