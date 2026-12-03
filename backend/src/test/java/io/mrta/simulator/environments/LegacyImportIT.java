package io.mrta.simulator.environments;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assumptions.assumeThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.legacy.BaselineTemplateService;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import io.mrta.simulator.simidentity.SimAdminSetupService;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * The real legacy baseline (built by scripts/migration/build-baseline.mjs into
 * target/legacy-baseline.db) imported, sanitized, cloned into a trainee environment and
 * set up. Skipped when the file hasn't been built; scripts/backend.sh test builds it.
 */
class LegacyImportIT extends PostgresIntegrationTest {

    static final Path BASELINE = Path.of("target/legacy-baseline.db");

    @Autowired
    BaselineTemplateService templates;

    @Autowired
    ProvisioningService provisioning;

    @Autowired
    TrainingEnvironmentRepository environments;

    @Autowired
    PlatformAccountRepository accounts;

    @Autowired
    SimAdminSetupService simAdmin;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    private long sqliteCount(String table) throws Exception {
        return sqliteCount(BASELINE, table);
    }

    private long sqliteCount(Path db, String table) throws Exception {
        try (var c = DriverManager.getConnection("jdbc:sqlite:file:" + db.toAbsolutePath() + "?mode=ro"); var st = c.createStatement();
                var rs = st.executeQuery("SELECT count(*) FROM \"" + table + "\"")) {
            return rs.getLong(1);
        }
    }

    /** The username of the source database's (first) non-system administrator. */
    private static String sqliteAdminUsername(Path db) throws Exception {
        try (var c = DriverManager.getConnection("jdbc:sqlite:file:" + db.toAbsolutePath() + "?mode=ro"); var st = c.createStatement();
                var rs = st.executeQuery("SELECT username FROM \"Operator\" WHERE role = 'ADMIN' AND isSystem = 0 ORDER BY username LIMIT 1")) {
            return rs.getString(1);
        }
    }

    /**
     * A seed whose administrator is a person (an older seed, or one built with MRTA_ADMIN_* set) still becomes a template
     * with only the generic administrator. Whole words only: the short first name "Al" must not rewrite "All".
     */
    @Test
    void baselineWithAPersonalAdministratorIsSanitized() throws Exception {
        assumeThat(Files.exists(BASELINE)).as("legacy baseline built").isTrue();
        Path personal = Files.createTempFile("baseline-personal-", ".db");
        try {
            Files.copy(BASELINE, personal, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            // Whatever administrator the built baseline has (generic, or a person in an older build) becomes the made-up
            // "Al Exampleton": its username in the structured columns, its display name wherever it appears.
            String sourceUser;
            String sourceName;
            try (var c = DriverManager.getConnection("jdbc:sqlite:file:" + personal.toAbsolutePath()); var st = c.createStatement()) {
                try (var rs = st.executeQuery("SELECT username, displayName FROM \"Operator\" WHERE role = 'ADMIN' AND isSystem = 0 ORDER BY username LIMIT 1")) {
                    sourceUser = rs.getString(1);
                    sourceName = rs.getString(2);
                }
                try (var ps = c.prepareStatement("UPDATE \"TicketActivity\" SET details = details || ' (Exampleton, Al; al.exampleton)' WHERE actor = ? AND details IS NOT NULL")) {
                    ps.setString(1, sourceName);
                    assertThat(ps.executeUpdate()).as("activity by the administrator to plant into").isPositive();
                }
                try (var ps = c.prepareStatement("UPDATE \"Operator\" SET username = 'al.exampleton' WHERE username = ?")) {
                    ps.setString(1, sourceUser);
                    ps.executeUpdate();
                }
                try (var ps = c.prepareStatement("UPDATE \"Employee\" SET username = 'al.exampleton', firstName = 'Al', lastName = 'Exampleton', "
                        + "email = replace(email, ? || '@', 'al.exampleton@') WHERE username = ?")) {
                    ps.setString(1, sourceUser);
                    ps.setString(2, sourceUser);
                    ps.executeUpdate();
                }
                var tables = new java.util.ArrayList<String[]>();
                try (var rs = st.executeQuery("SELECT m.name, p.name FROM sqlite_master m, pragma_table_info(m.name) p "
                        + "WHERE m.type = 'table' AND m.name NOT LIKE '\\_%' ESCAPE '\\' AND m.name NOT LIKE 'sqlite%' AND p.type LIKE 'TEXT%'")) {
                    while (rs.next()) {
                        tables.add(new String[] {rs.getString(1), rs.getString(2)});
                    }
                }
                for (String[] tc : tables) {
                    try (var ps = c.prepareStatement("UPDATE \"" + tc[0] + "\" SET \"" + tc[1] + "\" = replace(\"" + tc[1] + "\", ?, 'Al Exampleton') WHERE instr(\"" + tc[1] + "\", ?) > 0")) {
                        ps.setString(1, sourceName);
                        ps.setString(2, sourceName);
                        ps.executeUpdate();
                    }
                }
            }
            long allBefore;
            try (var c = DriverManager.getConnection("jdbc:sqlite:file:" + personal.toAbsolutePath() + "?mode=ro"); var st = c.createStatement();
                    var rs = st.executeQuery("SELECT count(*) FROM \"KnowledgeArticle\" WHERE procedure GLOB '*All*'")) {
                allBefore = rs.getLong(1);
            }
            var result = templates.installTemplate(personal, "import-test-personal", "test");
            UUID env = result.environmentId();
            assertThat(count(env, "SELECT count(*) FROM sim_operator WHERE role = 'ADMIN' AND NOT is_system AND username <> 'admin'")).isZero();
            assertThat(count(env, "SELECT count(*) FROM employee WHERE username = 'admin' AND first_name = 'IT' AND last_name = 'Administrator' "
                    + "AND display_name = 'IT Administrator' AND email LIKE 'admin@%' AND ad_distinguished_name LIKE 'CN=IT Administrator,%'")).isEqualTo(1);
            assertThat(count(env, "SELECT count(*) FROM ticket_activity WHERE actor ~* 'exampleton|\\mal\\M' OR details ~* 'exampleton'")).isZero();
            assertThat(count(env, "SELECT count(*) FROM ticket_activity WHERE details LIKE '%(Administrator, IT; admin)'")).isPositive();
            assertThat(count(env, "SELECT count(*) FROM knowledge_article WHERE procedure LIKE '%All%'")).as("whole words only").isEqualTo(allBefore);
        } finally {
            Files.deleteIfExists(personal);
        }
    }

    private long count(UUID env, String sql) {
        try (var scope = EnvironmentContext.enter(env)) {
            return tx.execute(s -> jdbc.sql(sql).query(Long.class).single());
        }
    }

    @Test
    void baselineImportsSanitizesProvisionsAndCanBeSetUp() throws Exception {
        assumeThat(Files.exists(BASELINE)).as("legacy baseline built").isTrue();
        byte[] before = Files.readAllBytes(BASELINE);

        var result = templates.installTemplate(BASELINE, "import-test", "test");
        assertThat(Files.readAllBytes(BASELINE)).as("source untouched").isEqualTo(before);
        // Every table's count matches the source (the importer also checks this before commit).
        for (var r : result.tables()) {
            assertThat(r.importedRows()).as(r.table()).isEqualTo(r.sourceRows());
        }
        assertThat(count(result.environmentId(), "SELECT count(*) FROM employee")).isEqualTo(sqliteCount("Employee"));
        assertThat(count(result.environmentId(), "SELECT count(*) FROM ticket")).isEqualTo(sqliteCount("Ticket"));
        // The administrator is the generic one and can't sign in yet.
        assertThat(count(result.environmentId(), "SELECT count(*) FROM sim_operator WHERE role = 'ADMIN' AND NOT is_system AND username <> 'admin'")).isZero();
        assertThat(count(result.environmentId(), "SELECT count(*) FROM employee WHERE username = 'admin' AND display_name = 'IT Administrator'")).isEqualTo(1);
        assertThat(count(result.environmentId(), "SELECT count(*) FROM sim_operator WHERE username = 'admin' AND password_hash = '!'")).isEqualTo(1);
        assertThat(count(result.environmentId(), "SELECT count(*) FROM sim_operator WHERE role = 'EMPLOYEE'")).isZero();

        // A trainee environment cloned from it is complete and independent.
        UUID owner = accounts.save(new PlatformAccount("imp-" + UUID.randomUUID() + "@example.test", "Imp", "{noop}x", PlatformRole.TRAINEE)).getId();
        UUID env = tx.execute(s -> environments.save(new TrainingEnvironment(EnvironmentKind.TRAINEE, owner, "t")).getId());
        assertThat(provisioning.provision(env, "import-test").getStatus()).isEqualTo(EnvironmentStatus.READY);
        assertThat(count(env, "SELECT count(*) FROM device")).isEqualTo(sqliteCount("Device"));
        assertThat(count(env, "SELECT count(*) FROM knowledge_article")).isEqualTo(sqliteCount("KnowledgeArticle"));

        var principal = new PlatformPrincipal(owner, "x", "Imp", PlatformRole.TRAINEE);
        assertThat(simAdmin.status(env, principal).passwordSet()).isFalse();
        assertThat(org.assertj.core.api.Assertions.catchThrowable(() -> simAdmin.setPassword(env, principal, "weak"))).hasMessageContaining("requirements");
        var st = simAdmin.setPassword(env, principal, "Str0ng!Pass");
        assertThat(st.username()).isEqualTo("admin");
        assertThat(st.passwordSet()).isTrue();
        // Setting the trainee's password never changes the template.
        assertThat(count(result.environmentId(), "SELECT count(*) FROM sim_operator WHERE username = 'admin' AND password_hash = '!'")).isEqualTo(1);

        // Snapshot round trip over the full real environment is lossless, table by table.
        var fpBefore = fingerprint(env);
        var snap = snapshots.create(env, principal, "full", null);
        assertThat(snap.rowCount()).isEqualTo(fpBefore.values().stream().mapToLong(f -> f.rows()).sum());
        try (var scope = EnvironmentContext.enter(env)) {
            tx.executeWithoutResult(s -> {
                jdbc.sql("DELETE FROM ticket").update();
                jdbc.sql("UPDATE employee SET first_name = 'Changed'").update();
            });
        }
        assertThat(fingerprint(env)).isNotEqualTo(fpBefore);
        snapshots.restore(env, snap.id(), principal);
        assertThat(fingerprint(env)).isEqualTo(fpBefore);
    }

    @Autowired
    io.mrta.simulator.snapshots.SnapshotService snapshots;

    record Fingerprint(long rows, String md5) {
    }

    private java.util.Map<String, Fingerprint> fingerprint(UUID env) {
        var out = new java.util.TreeMap<String, Fingerprint>();
        try (var scope = EnvironmentContext.enter(env)) {
            tx.executeWithoutResult(s -> {
                for (String t : jdbc.sql("SELECT table_name FROM environment_table_registry").query(String.class).list()) {
                    out.put(t, jdbc.sql("SELECT count(*), coalesce(md5(string_agg(j, '|' ORDER BY j)), '') FROM (SELECT (to_jsonb(x) - 'environment_id')::text j FROM "
                            + t + " x) q").query((rs, i) -> new Fingerprint(rs.getLong(1), rs.getString(2))).single());
                }
            });
        }
        return out;
    }

    /** -Dmrta.legacy.devdb=/path/to/COPY.db imports that copy instead (used to verify the real developer data). */
    static Path developerSource() {
        String p = System.getProperty("mrta.legacy.devdb");
        return p == null ? BASELINE : Path.of(p);
    }

    @Test
    void developerImportKeepsDataVerbatim() throws Exception {
        Path source = developerSource();
        assumeThat(Files.exists(source)).as("legacy database available").isTrue();
        UUID owner = accounts.save(new PlatformAccount("dev-" + UUID.randomUUID() + "@example.test", "Dev", "{noop}x", PlatformRole.TRAINEE)).getId();
        var result = templates.importDeveloper(source, owner, "dev");
        result.tables().forEach(r -> assertThat(r.importedRows()).as(r.table()).isEqualTo(r.sourceRows()));
        UUID env = result.environmentId();
        assertThat(environments.findById(env).orElseThrow().getStatus()).isEqualTo(EnvironmentStatus.READY);
        assertThat(count(env, "SELECT count(*) FROM audit_event")).isEqualTo(sqliteCount(source, "AuditEvent"));
        // Not sanitized: the developer's own administrator (whatever its username) and password hash are preserved.
        String devAdmin = sqliteAdminUsername(source);
        assertThat(count(env, "SELECT count(*) FROM sim_operator WHERE username = '" + devAdmin.replace("'", "''") + "' AND password_hash LIKE '$2%'")).isEqualTo(1);
        // Identity sequences moved past imported ids: a new row gets a fresh id.
        long maxSample = count(env, "SELECT coalesce(max(id), 0) FROM sensor_sample");
        try (var scope = EnvironmentContext.enter(env)) {
            Long id = tx.execute(s -> jdbc.sql("""
                    INSERT INTO sensor_sample (environment_id, sensor_id, at, value, status)
                    SELECT environment_id, id, now(), 1, 'UP' FROM monitor_sensor LIMIT 1 RETURNING id""").query(Long.class).optional().orElse(null));
            if (id != null) {
                assertThat(id).isGreaterThan(maxSample);
            }
        }
    }
}
