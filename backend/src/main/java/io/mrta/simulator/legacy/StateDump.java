package io.mrta.simulator.legacy;

import io.mrta.simulator.common.json.JsonConfig;
import java.io.IOException;
import java.io.InputStream;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Every legacy model's rows in one environment, keyed by Prisma model and field name, values as Prisma's JSON would show
 * them (dates as JS ISO strings). The parity tools compare it with the same dump taken through Prisma.
 */
@Component
public class StateDump {

    private final JdbcClient jdbc;
    private final ObjectMapper mapper;

    StateDump(JdbcClient jdbc, ObjectMapper mapper) {
        this.jdbc = jdbc;
        this.mapper = mapper;
    }

    @org.springframework.transaction.annotation.Transactional(readOnly = true)
    public ObjectNode dump(UUID environmentId) throws IOException {
        JsonNode map;
        try (InputStream in = getClass().getResourceAsStream("/legacy/model-map.json")) {
            map = mapper.readTree(in);
        }
        ObjectNode out = mapper.createObjectNode();
        for (JsonNode m : map.path("models")) {
            String model = m.path("model").asString();
            List<JsonNode> cols = m.path("columns").valueStream().toList();
            StringBuilder sql = new StringBuilder("SELECT ");
            for (int i = 0; i < cols.size(); i++) sql.append(i == 0 ? "" : ", ").append('"').append(cols.get(i).path("column").asString()).append('"');
            sql.append(" FROM ").append(m.path("table").asString()).append(" WHERE environment_id = ?");
            ArrayNode rows = out.putArray(model);
            jdbc.sql(sql.toString()).param(environmentId).query((ResultSet rs) -> {
                ObjectNode row = rows.addObject();
                for (int i = 0; i < cols.size(); i++) put(row, cols.get(i).path("field").asString(), cols.get(i).path("type").asString(), rs, i + 1);
            });
        }
        return out;
    }

    private static void put(ObjectNode row, String field, String type, ResultSet rs, int i) throws SQLException {
        Object v = rs.getObject(i);
        if (v == null) {
            row.putNull(field);
            return;
        }
        switch (type) {
            case "DateTime" -> row.put(field, JsonConfig.JS_ISO.format(rs.getTimestamp(i) instanceof Timestamp t ? t.toInstant() : null));
            case "Boolean" -> row.put(field, rs.getBoolean(i));
            case "Int" -> row.put(field, rs.getInt(i));
            case "BigInt" -> row.put(field, rs.getLong(i));
            case "Float" -> row.put(field, rs.getDouble(i));
            default -> row.put(field, String.valueOf(v));
        }
    }

    static Map<String, Object> m(Object... kv) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) out.put((String) kv[i], kv[i + 1]);
        return out;
    }
}
