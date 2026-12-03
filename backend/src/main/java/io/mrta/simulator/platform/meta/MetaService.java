package io.mrta.simulator.platform.meta;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;

@Service
class MetaService {

    record Meta(String service, String apiVersion, String schemaVersion) {
    }

    private final JdbcClient jdbc;
    private final String service;

    MetaService(JdbcClient jdbc, @Value("${spring.application.name}") String service) {
        this.jdbc = jdbc;
        this.service = service;
    }

    Meta meta() {
        // Read through the application role. The Flyway bean holds owner credentials,
        // and production runs migrations as a separate step anyway.
        String version = jdbc.sql("""
                SELECT version FROM flyway_schema_history
                WHERE success AND version IS NOT NULL
                ORDER BY installed_rank DESC LIMIT 1""")
                .query(String.class).optional().orElse("none");
        return new Meta(service, "v1", version);
    }
}
