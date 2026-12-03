package io.mrta.simulator.common;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/** The environment in scope reaches Postgres, stays transaction-local, and the app role is limited. */
class TenancyTransactionIT extends PostgresIntegrationTest {

    @Autowired
    TransactionTemplate tx;

    @Autowired
    JdbcClient jdbc;

    private String currentEnv() {
        return jdbc.sql("SELECT app_current_environment()::text").query(String.class).optional().orElse(null);
    }

    private String envInNewTransaction() {
        String value = tx.execute(s -> currentEnv());
        return value;
    }

    @Test
    void environmentInScopeIsVisibleToPostgresInsideTheTransaction() {
        UUID env = UUID.randomUUID();
        try (var scope = EnvironmentContext.enter(env)) {
            assertThat(envInNewTransaction()).isEqualTo(env.toString());
        }
    }

    @Test
    void noEnvironmentMeansNullSoPoliciesFailClosed() {
        assertThat(envInNewTransaction()).isNull();
    }

    @Test
    void settingDoesNotLeakIntoTheNextTransactionOnAPooledConnection() {
        try (var scope = EnvironmentContext.enter(UUID.randomUUID())) {
            tx.executeWithoutResult(s -> currentEnv());
        }
        // Many transactions without a scope: none may see a leftover environment.
        for (int i = 0; i < 25; i++) {
            assertThat(envInNewTransaction()).isNull();
        }
    }

    @Test
    void nestedScopesRestoreThePreviousEnvironment() {
        UUID a = UUID.randomUUID();
        UUID b = UUID.randomUUID();
        try (var outer = EnvironmentContext.enter(a)) {
            try (var inner = EnvironmentContext.enter(b)) {
                assertThat(EnvironmentContext.require()).isEqualTo(b);
            }
            assertThat(EnvironmentContext.require()).isEqualTo(a);
        }
        assertThat(EnvironmentContext.current()).isEmpty();
    }

    @Test
    void applicationRoleCannotChangeTheSchemaOrRewriteAudit() {
        assertThat(jdbc.sql("SELECT current_user").query(String.class).single()).isEqualTo("mrta_app");
        assertThatThrownBy(() -> jdbc.sql("CREATE TABLE sneaky (id int)").update()).rootCause().hasMessageContaining("permission denied");
        assertThatThrownBy(() -> jdbc.sql("DELETE FROM platform_audit_event").update()).rootCause().hasMessageContaining("permission denied");
        assertThat(jdbc.sql("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user").query(Boolean.class).single()).isFalse();
    }
}
