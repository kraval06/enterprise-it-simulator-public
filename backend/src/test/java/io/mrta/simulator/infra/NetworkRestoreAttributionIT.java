package io.mrta.simulator.infra;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assumptions.assumeThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.legacy.BaselineTemplateService;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperatorRepository;
import io.mrta.simulator.support.PostgresIntegrationTest;
import io.mrta.simulator.tickets.SystemOperators;
import io.mrta.simulator.tickets.TicketLifecycleService;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Network Administration's Restore all credits whoever clicked it on the tickets it fixed, as a single Restore does, and
 * only for resources that really came back online. Mirrors tests/network-restore-attribution.test.ts.
 */
class NetworkRestoreAttributionIT extends PostgresIntegrationTest {

    static final Path BASELINE = Path.of("target/legacy-baseline.db");

    @Autowired
    BaselineTemplateService templates;

    @Autowired
    PlatformAccountRepository accounts;

    @Autowired
    SimOperatorRepository operators;

    @Autowired
    SystemOperators systemOperators;

    @Autowired
    InfrastructureService infra;

    @Autowired
    TicketLifecycleService lifecycle;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    UUID env;
    SimActor admin;
    SimActor system;
    int tickets;

    private <T> T inTx(Supplier<T> work) {
        try (var scope = EnvironmentContext.enter(env)) {
            return tx.execute(s -> work.get());
        }
    }

    private String one(String sql, Object... params) {
        return inTx(() -> jdbc.sql(sql).params(params).query(String.class).single());
    }

    private long count(String sql, Object... params) {
        return inTx(() -> jdbc.sql(sql).params(params).query(Long.class).single());
    }

    /** An open ticket whose resolution check is "this resource is online". */
    private String ticketAbout(String resourceId) {
        String id = "restore-ticket-" + UUID.randomUUID();
        String requester = one("SELECT e.id FROM employee e WHERE e.deleted_at IS NULL AND e.employment_status = 'ACTIVE' ORDER BY e.id LIMIT 1");
        inTx(() -> jdbc.sql("""
                INSERT INTO ticket (environment_id, id, number, short_description, description, category, requesting_employee_id, sla_deadline, resolution_check, created_at)
                VALUES (?, ?, ?, 'Network equipment unreachable', 'Restore attribution test.', 'Network', ?, now() + interval '1 day', ?, now() - interval '1 minute')""")
                .params(env, id, "INC99800" + (++tickets), requester, "network_resource_online:" + resourceId).update());
        return id;
    }

    private Map<String, Object> ticket(String id) {
        return inTx(() -> jdbc.sql("SELECT status, corrective_action_by_name FROM ticket WHERE id = ?").param(id).query().singleRow());
    }

    @BeforeEach
    void importBaseline() throws Exception {
        assumeThat(Files.exists(BASELINE)).as("legacy baseline built").isTrue();
        UUID owner = accounts.save(new PlatformAccount("restore-" + UUID.randomUUID() + "@example.test", "Restore", "{noop}x", PlatformRole.TRAINEE)).getId();
        env = templates.importDeveloper(BASELINE, owner, "network-restore").environmentId();
        admin = inTx(() -> SystemOperators.actor(operators.findByEnvironmentIdAndUsername(env, "admin").orElseThrow()));
        system = inTx(() -> systemOperators.system());
    }

    @Test
    void restoreAllCreditsTheAdministratorOnlyForResourcesThatCameBackOnline() {
        String sw = one("SELECT id FROM network_resource WHERE name = 'HQ-FLOOR2-SW02'");
        String fs = one("SELECT id FROM network_resource WHERE type = 'FILE_SERVER' ORDER BY name LIMIT 1");
        // The file server's own service is really stopped: Restore all can only bring it back to Degraded.
        inTx(() -> jdbc.sql("UPDATE infra_service SET status = 'Stopped' WHERE id = (SELECT id FROM infra_service WHERE resource_id = ? ORDER BY name LIMIT 1)").param(fs).update());
        String swTicket = ticketAbout(sw);
        String fsTicket = ticketAbout(fs);
        // The outage is injected by someone else (the system), so only the restore can be credited.
        inTx(() -> infra.setNetworkResourceStatus(sw, "Offline", system));
        inTx(() -> infra.setNetworkResourceStatus(fs, "Offline", system));

        Instant since = Instant.now();
        @SuppressWarnings("unchecked")
        List<InfrastructureService.Restored> restored = (List<InfrastructureService.Restored>) inTx(() -> infra.restoreAll(admin)).get("restored");
        assertThat(restored).extracting(InfrastructureService.Restored::to).contains("Online", "Degraded");

        // The summary entry is kept; each resource back online also gets a single Restore's entry, and nothing else does.
        assertThat(count("SELECT count(*) FROM audit_event WHERE action = 'NETWORK_RESOURCES_RESTORE_ALL' AND target_id = '*' AND timestamp >= ?", java.sql.Timestamp.from(since.minusMillis(1))))
                .isEqualTo(1);
        assertThat(inTx(() -> jdbc.sql("SELECT target_id FROM audit_event WHERE action = 'NETWORK_RESOURCE_STATUS_CHANGE' AND actor_id = ? AND target_id IN (?, ?)")
                .params(admin.id(), sw, fs).query(String.class).list())).containsExactly(sw);

        inTx(() -> lifecycle.runLifecycleSweep(Instant.now()));
        assertThat(ticket(swTicket)).containsEntry("status", "RESOLVED").containsEntry("corrective_action_by_name", admin.displayName());
        assertThat(ticket(fsTicket).get("status")).as("the server is still down: its ticket stays open").isNotEqualTo("RESOLVED");
        assertThat(ticket(fsTicket).get("corrective_action_by_name")).isNull();
    }

    @Test
    void aSingleRestoreStillCreditsTheAdministrator() {
        String sw = one("SELECT id FROM network_resource WHERE name = 'HQ-FLOOR2-SW02'");
        String t = ticketAbout(sw);
        inTx(() -> infra.setNetworkResourceStatus(sw, "Offline", system));
        inTx(() -> infra.setNetworkResourceStatus(sw, "Online", admin));
        inTx(() -> lifecycle.runLifecycleSweep(Instant.now()));
        assertThat(ticket(t)).containsEntry("status", "RESOLVED").containsEntry("corrective_action_by_name", admin.displayName());
    }
}
