package io.mrta.simulator;

import io.mrta.simulator.support.PostgresIntegrationTest;
import org.junit.jupiter.api.Test;

class SimulatorBackendApplicationTests extends PostgresIntegrationTest {

    @Test
    void contextLoadsAndFlywayMigrates() {
        // Startup fails if Flyway can't migrate or Hibernate validation finds a mismatch.
    }
}
