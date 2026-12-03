package io.mrta.simulator.environments;

import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** Installed baseline templates (versioned). Provisioning uses the newest version of a code. */
@Repository
public class EnvironmentTemplateRepository {

    public record Template(UUID id, String code, int version, UUID environmentId) {
    }

    private final JdbcClient jdbc;

    public EnvironmentTemplateRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<Template> latest(String code) {
        return jdbc.sql("""
                SELECT id, code, version, environment_id FROM environment_template
                WHERE code = ? AND environment_id IS NOT NULL
                ORDER BY version DESC LIMIT 1""")
                .param(code)
                .query((rs, i) -> new Template(rs.getObject("id", UUID.class), rs.getString("code"), rs.getInt("version"),
                        rs.getObject("environment_id", UUID.class)))
                .optional();
    }

    public int nextVersion(String code) {
        return jdbc.sql("SELECT coalesce(max(version), 0) + 1 FROM environment_template WHERE code = ?")
                .param(code).query(Integer.class).single();
    }

    public void insert(UUID id, String code, int version, String description, String schemaVersion, UUID environmentId) {
        jdbc.sql("""
                INSERT INTO environment_template (id, code, version, description, schema_version, environment_id)
                VALUES (?, ?, ?, ?, ?, ?)""")
                .params(id, code, version, description, schemaVersion, environmentId).update();
    }
}
