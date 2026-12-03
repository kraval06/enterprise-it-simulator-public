package io.mrta.simulator.environments;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

class ProvisioningIT extends PostgresIntegrationTest {

    @Autowired
    ProvisioningService provisioning;

    @Autowired
    TrainingEnvironmentRepository environments;

    @Autowired
    PlatformAccountRepository accounts;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    UUID owner;

    @BeforeEach
    void setUp() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        owner = accounts.save(new PlatformAccount("p-" + UUID.randomUUID() + "@example.test", "P", "{noop}x", PlatformRole.TRAINEE)).getId();
    }

    private UUID newEnvironment() {
        return tx.execute(s -> environments.save(new TrainingEnvironment(EnvironmentKind.TRAINEE, owner, "t")).getId());
    }

    private long rows(UUID env, String table) {
        try (var scope = EnvironmentContext.enter(env)) {
            return tx.execute(s -> jdbc.sql("SELECT count(*) FROM " + table).query(Long.class).single());
        }
    }

    @Test
    void provisioningIsIdempotent() {
        UUID env = newEnvironment();
        assertThat(provisioning.provision(env).getStatus()).isEqualTo(EnvironmentStatus.READY);
        assertThat(provisioning.provision(env).getStatus()).isEqualTo(EnvironmentStatus.READY);
        assertThat(rows(env, "knowledge_article")).isEqualTo(3);
        assertThat(rows(env, "sim_operator")).isEqualTo(3);
    }

    @Test
    void aFailedProvisioningLeavesNothingBehindAndCanBeRetried() {
        UUID env = newEnvironment();
        TrainingEnvironment failed = provisioning.provision(env, "no-such-template");
        assertThat(failed.getStatus()).isEqualTo(EnvironmentStatus.FAILED);
        assertThat(failed.getProvisioningError()).contains("no-such-template");
        assertThat(rows(env, "knowledge_article")).isZero();
        assertThat(provisioning.provision(env).getStatus()).isEqualTo(EnvironmentStatus.READY);
        assertThat(rows(env, "knowledge_article")).isEqualTo(3);
    }

    @Test
    void cloneFunctionRefusesNonTemplateSourcesAndNonEmptyTargets() {
        UUID ready = newEnvironment();
        provisioning.provision(ready);
        UUID other = newEnvironment();
        // A trainee environment can't be used as a source (no copying someone else's data)...
        assertThatThrownBy(() -> tx.execute(s -> jdbc.sql("SELECT clone_environment_from_template(?, ?)").params(ready, other).query(Integer.class).single()))
                .rootCause().hasMessageContaining("not a template");
        // ...and a READY environment can't be a target.
        UUID template = jdbc.sql("SELECT environment_id FROM environment_template WHERE code = 'baseline'").query(UUID.class).single();
        assertThatThrownBy(() -> tx.execute(s -> jdbc.sql("SELECT clone_environment_from_template(?, ?)").params(template, ready).query(Integer.class).single()))
                .rootCause().hasMessageContaining("not a provisioning environment");
    }

    @Test
    void environmentLimitPerTraineeIsEnforced() {
        var principal = new io.mrta.simulator.platform.auth.PlatformPrincipal(owner, "x", "P", PlatformRole.TRAINEE);
        provisioning.createFor(principal, "first");
        assertThatThrownBy(() -> provisioning.createFor(principal, "second")).hasMessageContaining("maximum");
    }
}
