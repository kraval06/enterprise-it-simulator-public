package io.mrta.simulator.support;

import java.nio.file.Path;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.postgresql.PostgreSQLContainer;
import org.testcontainers.utility.MountableFile;

/**
 * Base class for integration tests: one throwaway Postgres 17 container per test JVM,
 * initialised with the same docker/postgres/init-roles.sql as docker compose. Flyway
 * migrates as mrta_owner, the application connects as mrta_app, exactly as in
 * production, so row-level security and grants are really exercised.
 * Never touches the developer's database.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
public abstract class PostgresIntegrationTest {

    protected static final PostgreSQLContainer POSTGRES = new PostgreSQLContainer("postgres:17-alpine")
            .withDatabaseName("mrta")
            .withEnv("POSTGRES_INITDB_ARGS", "--locale=C --encoding=UTF8")
            .withCopyFileToContainer(
                    MountableFile.forHostPath(Path.of("..", "docker", "postgres", "init-roles.sql").toAbsolutePath()),
                    "/docker-entrypoint-initdb.d/init-roles.sql");

    static {
        POSTGRES.start();
    }

    @DynamicPropertySource
    static void datasource(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", () -> "mrta_app");
        registry.add("spring.datasource.password", () -> "mrta_app_dev");
        registry.add("spring.flyway.url", POSTGRES::getJdbcUrl);
        registry.add("spring.flyway.user", () -> "mrta_owner");
        registry.add("spring.flyway.password", () -> "mrta_owner_dev");
        registry.add("management.server.port", () -> "0");
    }
}
