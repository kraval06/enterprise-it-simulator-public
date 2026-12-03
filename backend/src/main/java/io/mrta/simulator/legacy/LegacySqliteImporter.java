package io.mrta.simulator.legacy;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * One-way copy of a legacy SQLite database into ONE environment.
 *
 * <p>Safety: the source is opened read-only and first copied with SQLite's own backup
 * ({@code backup to}) into a temporary file, so a running legacy server can't hand us a
 * half-written state and the source file is never modified. Everything is inserted in a
 * single transaction with the target environment in scope (RLS applies). Deferred
 * composite FKs are checked at commit, so a dangling reference fails the whole import.
 * Row counts are reconciled per table before commit.
 */
@Service
public class LegacySqliteImporter {

    public record TableReport(String model, String table, long sourceRows, long importedRows) {
    }

    private static final Logger log = LoggerFactory.getLogger(LegacySqliteImporter.class);
    private static final DateTimeFormatter SQLITE_TEXT_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss[.SSS]");

    private final LegacyModelMap map;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;

    public LegacySqliteImporter(LegacyModelMap map, JdbcTemplate jdbc, TransactionTemplate tx) {
        this.map = map;
        this.jdbc = jdbc;
        this.tx = tx;
    }

    /** Consistent private copy of {@code source}; the caller deletes it. */
    public static Path snapshotSource(Path source) throws Exception {
        if (!Files.isRegularFile(source)) {
            throw new IllegalArgumentException("No SQLite database at " + source);
        }
        Path copy = Files.createTempFile("mrta-legacy-import-", ".db");
        Files.delete(copy);
        try (Connection c = DriverManager.getConnection("jdbc:sqlite:file:" + source.toAbsolutePath() + "?mode=ro", sqliteProps());
                Statement st = c.createStatement()) {
            st.executeUpdate("backup to '" + copy.toAbsolutePath().toString().replace("'", "''") + "'");
        }
        return copy;
    }

    private static java.util.Properties sqliteProps() {
        java.util.Properties p = new java.util.Properties();
        p.setProperty("open_mode", "1"); // SQLITE_OPEN_READONLY
        return p;
    }

    /** Imports every mapped model from {@code sqliteCopy} into {@code environmentId}, which must be empty. */
    public List<TableReport> importInto(UUID environmentId, Path sqliteCopy) {
        try (var scope = EnvironmentContext.enter(environmentId);
                Connection src = DriverManager.getConnection("jdbc:sqlite:file:" + sqliteCopy.toAbsolutePath() + "?mode=ro", sqliteProps())) {
            List<TableReport> reports = tx.execute(s -> {
                List<TableReport> out = new ArrayList<>();
                for (LegacyModelMap.Model m : map.models()) {
                    out.add(copyTable(src, environmentId, m));
                }
                return out;
            });
            syncIdentitySequences();
            return reports;
        } catch (SQLException e) {
            throw new IllegalStateException("Reading the legacy database failed: " + e.getMessage(), e);
        }
    }

    private TableReport copyTable(Connection src, UUID env, LegacyModelMap.Model m) {
        Long existing = jdbc.queryForObject("SELECT count(*) FROM " + m.table() + " WHERE environment_id = ?", Long.class, env);
        if (existing != null && existing > 0) {
            throw new IllegalStateException("Target environment already has rows in " + m.table());
        }
        String cols = m.columns().stream().map(LegacyModelMap.Column::column).collect(Collectors.joining(", "));
        String params = m.columns().stream().map(c -> "Json".equals(c.type()) ? "?::jsonb" : "?").collect(Collectors.joining(", "));
        String insert = "INSERT INTO " + m.table() + " (environment_id, " + cols + ") VALUES (?, " + params + ")";
        String select = "SELECT " + m.columns().stream().map(c -> "\"" + c.field() + "\"").collect(Collectors.joining(", "))
                + " FROM \"" + m.model() + "\"";
        long sourceRows = 0;
        List<Object[]> batch = new ArrayList<>();
        long imported = 0;
        try (Statement st = src.createStatement(); ResultSet rs = st.executeQuery(select)) {
            while (rs.next()) {
                sourceRows++;
                Object[] row = new Object[m.columns().size() + 1];
                row[0] = env;
                for (int i = 0; i < m.columns().size(); i++) {
                    row[i + 1] = convert(rs, i + 1, m.columns().get(i), m.model());
                }
                batch.add(row);
                if (batch.size() == 500) {
                    imported += flush(insert, batch);
                }
            }
        } catch (SQLException e) {
            throw new IllegalStateException("Reading " + m.model() + ": " + e.getMessage(), e);
        }
        imported += flush(insert, batch);
        if (imported != sourceRows) {
            throw new IllegalStateException(m.model() + ": read " + sourceRows + " rows but inserted " + imported);
        }
        return new TableReport(m.model(), m.table(), sourceRows, imported);
    }

    private long flush(String insert, List<Object[]> batch) {
        if (batch.isEmpty()) {
            return 0;
        }
        int[] counts = jdbc.batchUpdate(insert, batch);
        batch.clear();
        long n = 0;
        for (int c : counts) {
            n += c == Statement.SUCCESS_NO_INFO ? 1 : c;
        }
        return n;
    }

    static Object convert(ResultSet rs, int i, LegacyModelMap.Column c, String model) throws SQLException {
        Object raw = rs.getObject(i);
        if (raw == null) {
            return null;
        }
        return switch (c.type()) {
            case "DateTime" -> toTimestamp(raw, model + "." + c.field());
            case "Boolean" -> raw instanceof Number n ? n.intValue() != 0 : Boolean.parseBoolean(raw.toString());
            case "Int" -> ((Number) raw).intValue();
            case "BigInt" -> ((Number) raw).longValue();
            case "Float" -> ((Number) raw).doubleValue();
            case "Bytes" -> rs.getBytes(i);
            default -> raw.toString(); // String, Enum, Json (cast in SQL)
        };
    }

    /** Prisma stores DateTime as epoch milliseconds; raw SQL defaults left "YYYY-MM-DD HH:MM:SS" (UTC) text. */
    static OffsetDateTime toTimestamp(Object raw, String where) {
        if (raw instanceof Number n) {
            return Instant.ofEpochMilli(n.longValue()).atOffset(ZoneOffset.UTC);
        }
        String s = raw.toString().trim();
        if (s.matches("-?\\d+")) {
            return Instant.ofEpochMilli(Long.parseLong(s)).atOffset(ZoneOffset.UTC);
        }
        try {
            return OffsetDateTime.parse(s);
        } catch (Exception ignored) {
            try {
                return LocalDateTime.parse(s, SQLITE_TEXT_TIME).atOffset(ZoneOffset.UTC);
            } catch (Exception e) {
                throw new IllegalStateException("Unrecognised DateTime '" + s + "' in " + where);
            }
        }
    }

    /** Identity columns: move each sequence past every imported value, so new rows never collide. */
    private void syncIdentitySequences() {
        for (LegacyModelMap.Model m : map.models()) {
            if (m.identity()) {
                jdbc.execute("SELECT sync_identity_sequence('" + m.table() + "')");
            }
        }
    }

    public static Map<String, Long> summary(List<TableReport> reports) {
        Map<String, Long> out = new LinkedHashMap<>();
        reports.forEach(r -> out.put(r.table(), r.importedRows()));
        return out;
    }

    static Logger log() {
        return log;
    }
}
