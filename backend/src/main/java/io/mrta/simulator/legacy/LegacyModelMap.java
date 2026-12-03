package io.mrta.simulator.legacy;

import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

/**
 * Legacy Prisma model → Postgres table/column map, generated with the schema by
 * scripts/migration/gen-schema.mjs (resources/legacy/model-map.json).
 */
@Component
public class LegacyModelMap {

    public record Column(String field, String column, String type, boolean required) {
    }

    public record Model(String model, String table, String idType, boolean identity, List<Column> columns) {
    }

    record File(String generatedFrom, List<Model> models) {
    }

    private final List<Model> models;

    public LegacyModelMap() {
        try (InputStream in = new ClassPathResource("legacy/model-map.json").getInputStream()) {
            this.models = JsonMapper.builder().build().readValue(in, File.class).models();
        } catch (IOException e) {
            throw new IllegalStateException("legacy/model-map.json missing: run scripts/migration/gen-schema.mjs", e);
        }
    }

    public List<Model> models() {
        return models;
    }
}
