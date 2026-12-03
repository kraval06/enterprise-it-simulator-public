package io.mrta.simulator.monitoring;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assumptions.assumeThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.legacy.BaselineTemplateService;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Network Monitoring's incident correlation, on a full imported organization (the legacy baseline). Mirrors the legacy
 * test "[monitor] an incident about one device doesn't let a single report behind a different failure open another
 * incident" (tests/network-monitoring.test.ts).
 */
class MonitoringCorrelationIT extends PostgresIntegrationTest {

    static final Path BASELINE = Path.of("target/legacy-baseline.db");

    @Autowired
    BaselineTemplateService templates;

    @Autowired
    PlatformAccountRepository accounts;

    @Autowired
    MonitoringService monitoring;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    UUID env;
    Instant clock = Instant.now().plusSeconds(3600);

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

    /** Each poll is a fresh minute, so every poll takes a sample. */
    private void poll() {
        clock = clock.plusSeconds(61);
        inEnv(() -> monitoring.pollMonitoring(clock, true));
    }

    private String incidentOf(String ticketId) {
        return read(() -> jdbc.sql("SELECT major_incident_id FROM ticket WHERE id = ?").param(ticketId).query(String.class).optional().orElse(null));
    }

    private long incidents() {
        return read(() -> jdbc.sql("SELECT count(*) FROM major_incident").query(Long.class).single());
    }

    private String report(String employeeId, String check) {
        String id = "corr-ticket-" + UUID.randomUUID();
        write("""
                INSERT INTO ticket (environment_id, id, number, short_description, description, category, requesting_employee_id, sla_deadline, resolution_check)
                VALUES (?, ?, ?, 'Wi-Fi drops on the second floor', 'Monitoring correlation test.', 'Network', ?, now() + interval '1 day', ?)""",
                env, id, "INC9" + id.substring(12, 18), employeeId, check);
        return id;
    }

    @Test
    void anIncidentAboutOneDeviceDoesNotLetASingleReportBehindAnotherFailureOpenAnIncident() throws Exception {
        assumeThat(Files.exists(BASELINE)).as("legacy baseline built").isTrue();
        UUID owner = accounts.save(new PlatformAccount("corr-" + UUID.randomUUID() + "@example.test", "Corr", "{noop}x", PlatformRole.TRAINEE)).getId();
        env = templates.importDeveloper(BASELINE, owner, "correlation").environmentId();

        // HQ-FLOOR2-SW02 has two access points behind it. An open incident is about one of them; then the switch fails.
        String sw = read(() -> jdbc.sql("SELECT id FROM network_resource WHERE name = 'HQ-FLOOR2-SW02'").query(String.class).single());
        List<String> aps = read(() -> jdbc.sql("SELECT id FROM network_resource WHERE uplink_id = ? ORDER BY name").param(sw).query(String.class).list());
        assertThat(aps).as("two access points behind the floor switch").hasSizeGreaterThanOrEqualTo(2);
        String ap1 = aps.get(0);
        String ap2 = aps.get(1);
        assertThat(read(() -> monitoring.ticketsDependingOn(sw))).as("no other open report depends on the floor switch").isEmpty();
        List<String> people = read(() -> jdbc.sql("""
                SELECT e.id FROM employee e WHERE e.deleted_at IS NULL
                  AND NOT EXISTS (SELECT 1 FROM sim_operator o WHERE o.staff_employee_id = e.id) ORDER BY e.id LIMIT 2""").query(String.class).list());
        String incident = "corr-incident-" + UUID.randomUUID();
        write("""
                INSERT INTO major_incident (environment_id, id, number, title, severity, scenario_id, root_check, root_cause_summary)
                VALUES (?, ?, 'MI9990001', 'Access point outage (test)', 'SEV3', 'test_ap_outage', ?, 'test')""", env, incident, "network_resource_online:" + ap1);
        long before = incidents();

        String first = report(people.get(0), "network_resource_online:" + ap2);
        write("UPDATE network_resource SET status = 'Offline' WHERE id = ?", sw);
        poll();
        List<String> apAlerts = read(() -> jdbc.sql("SELECT coalesce(major_incident_id, '-') FROM monitor_alert WHERE target_id = ? AND status = 'ACTIVE' AND severity = 'CRITICAL'")
                .param(ap1).query(String.class).list());
        assertThat(apAlerts).as("the access point's alerts are linked to the incident about it").isNotEmpty().containsOnly(incident);
        assertThat(incidentOf(first)).as("one report is not an outage").isNull();
        assertThat(incidents()).as("no incident opened for a single report").isEqualTo(before);

        // A second person reporting the same thing is an outage of the switch: a new incident about the switch.
        String second = report(people.get(1), "network_resource_online:" + ap2);
        poll();
        String mi = incidentOf(first);
        assertThat(mi).as("both reports linked to one incident").isNotNull().isEqualTo(incidentOf(second)).isNotEqualTo(incident);
        assertThat(read(() -> jdbc.sql("SELECT root_check FROM major_incident WHERE id = ?").param(mi).query(String.class).single()))
                .contains("network_resource_online:" + sw);
    }
}
