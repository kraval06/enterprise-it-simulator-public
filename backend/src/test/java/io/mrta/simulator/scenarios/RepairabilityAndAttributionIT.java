package io.mrta.simulator.scenarios;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assumptions.assumeThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.legacy.BaselineTemplateService;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperatorRepository;
import io.mrta.simulator.support.PostgresIntegrationTest;
import io.mrta.simulator.tickets.SystemOperators;
import io.mrta.simulator.tickets.TicketResolutionService;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Spring side of two v1.0.2 fixes (mirrors tests/zz-hardware-repairability.test.ts and
 * tests/corrective-action-attribution.test.ts): a hardware replacement fault only lands on a computer whose asset model
 * has a part that fits, and the fixer is still found after many look-only actions on the same computer.
 */
class RepairabilityAndAttributionIT extends PostgresIntegrationTest {

    static final Path BASELINE = Path.of("target/legacy-baseline.db");

    @Autowired
    BaselineTemplateService templates;

    @Autowired
    PlatformAccountRepository accounts;

    @Autowired
    SimOperatorRepository operators;

    @Autowired
    ScenarioEngine engine;

    @Autowired
    TicketResolutionService resolution;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    UUID env;
    SimActor admin;

    private <T> T inTx(Supplier<T> work) {
        try (var scope = EnvironmentContext.enter(env)) {
            return tx.execute(s -> work.get());
        }
    }

    private String one(String sql, Object... params) {
        return inTx(() -> jdbc.sql(sql).params(params).query(String.class).single());
    }

    private Ticket generate(String scenarioId, long seed) {
        return inTx(() -> engine.generateScenarioTicket(new ScenarioEngine.GenerateOptions(admin, null, new Rng(seed), null, List.of(scenarioId), false)));
    }

    @BeforeEach
    void importBaseline() throws Exception {
        assumeThat(Files.exists(BASELINE)).as("legacy baseline built").isTrue();
        UUID owner = accounts.save(new PlatformAccount("repair-" + UUID.randomUUID() + "@example.test", "Repair", "{noop}x", PlatformRole.TRAINEE)).getId();
        env = templates.importDeveloper(BASELINE, owner, "repairability").environmentId();
        admin = inTx(() -> SystemOperators.actor(operators.findByEnvironmentIdAndUsername(env, "admin").orElseThrow()));
    }

    @Test
    void aReplacementFaultLandsOnlyOnAComputerOfAModelAPartFits() {
        Ticket battery = generate("hw_battery_worn", 8L);
        assertThat(battery).as("a catalogued laptop gets the fault").isNotNull();
        assertThat(one("SELECT a.model FROM asset a WHERE a.device_id = ? LIMIT 1", battery.getAffectedDeviceId())).isNotBlank();

        // Every computer of a model the catalog doesn't know (no part can fit it): no ticket rather than one that can't be repaired.
        inTx(() -> jdbc.sql("UPDATE asset SET model = 'Unlisted Model 0000'").update());
        for (String id : List.of("hw_battery_worn", "hw_keyboard", "hw_display")) {
            assertThat(generate(id, 7L)).as(id).isNull();
        }
    }

    @Test
    void theFixerIsStillFoundAfterManyLookOnlyActionsOnTheSameComputer() {
        String device = one("SELECT d.id FROM device d WHERE d.retired = false ORDER BY d.id LIMIT 1");
        String tech = one("SELECT o.id FROM sim_operator o WHERE o.username = 'tech'");
        String techName = one("SELECT o.display_name FROM sim_operator o WHERE o.username = 'tech'");
        Instant start = Instant.now().minusSeconds(120);
        inTx(() -> {
            jdbc.sql("INSERT INTO audit_event (environment_id, id, timestamp, actor_id, actor_name, action, target_type, target_id) VALUES (?, ?, ?, ?, ?, 'UPDATE_DNS_SERVERS', 'Device', ?)")
                    .params(env, "fix-" + UUID.randomUUID(), java.sql.Timestamp.from(start.plusSeconds(1)), tech, techName, device).update();
            for (int i = 0; i < 30; i++) {
                jdbc.sql("INSERT INTO audit_event (environment_id, id, timestamp, actor_id, actor_name, action, target_type, target_id) VALUES (?, ?, ?, ?, ?, ?, 'Device', ?)")
                        .params(env, "look-" + i + "-" + UUID.randomUUID(), java.sql.Timestamp.from(start.plusSeconds(2 + i)), admin.id(), admin.displayName(),
                                i % 2 == 0 ? "REMOTE_SESSION_CONNECT" : "REMOTE_SESSION_DISCONNECT", device)
                        .update();
            }
            return null;
        });
        Ticket ticket = new Ticket(env, "attribution-" + UUID.randomUUID()).setAffectedDeviceId(device);
        var actions = inTx(() -> resolution.correctiveActionsFor(ticket, start, Instant.now()));
        assertThat(actions).as("the technician's change is the newest corrective action").isNotEmpty();
        assertThat(actions.get(0).actorName()).isEqualTo(techName);
        assertThat(actions).extracting(TicketResolutionService.CorrectiveAction::action).doesNotContain("REMOTE_SESSION_CONNECT", "REMOTE_SESSION_DISCONNECT");
    }
}
