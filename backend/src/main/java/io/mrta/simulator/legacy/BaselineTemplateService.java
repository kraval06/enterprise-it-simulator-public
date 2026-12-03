package io.mrta.simulator.legacy;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.environments.EnvironmentTemplateRepository;
import io.mrta.simulator.environments.ProvisioningService;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Builds environments from legacy SQLite databases:
 *
 * <ul>
 *   <li>{@link #installBaseline}: a freshly seeded legacy database (scripts/migration/build-baseline.mjs)
 *       becomes the next version of the {@code baseline} TEMPLATE. Its administrator is always the generic
 *       {@code admin} / "IT Administrator": a seed built with another administrator identity (an older seed, or
 *       one built with {@code MRTA_ADMIN_*} set) has that identity replaced and verified gone.</li>
 *   <li>{@link #importDeveloper}: the developer's own database (a COPY of prisma/dev.db) becomes a
 *       DEVELOPER environment owned by the developer's platform account. Never used as a template.</li>
 * </ul>
 */
@Service
public class BaselineTemplateService {

    /** The generic administrator every baseline gets: the legacy seed's default identity (administratorAccount.ts). */
    public static final String GENERIC_ADMIN_USERNAME = "admin";
    static final String GENERIC_ADMIN_FIRST = "IT";
    static final String GENERIC_ADMIN_LAST = "Administrator";
    public static final String GENERIC_ADMIN_DISPLAY = GENERIC_ADMIN_FIRST + " " + GENERIC_ADMIN_LAST;

    /** A seeded administrator identity other than the generic one. First/last come from its employee record, if any. */
    record AdminIdentity(String username, String displayName, String firstName, String lastName) {
    }
    /** A bcrypt check never matches this: the simulated administrator can't sign in until the trainee sets a password. */
    public static final String UNUSABLE_PASSWORD = "!";

    private static final Logger log = LoggerFactory.getLogger(BaselineTemplateService.class);

    private final LegacySqliteImporter importer;
    private final EnvironmentTemplateRepository templates;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;

    public BaselineTemplateService(LegacySqliteImporter importer, EnvironmentTemplateRepository templates, JdbcTemplate jdbc,
            TransactionTemplate tx) {
        this.importer = importer;
        this.templates = templates;
        this.jdbc = jdbc;
        this.tx = tx;
    }

    public record Result(UUID environmentId, int version, List<LegacySqliteImporter.TableReport> tables) {
    }

    public Result installBaseline(Path seededSqlite, String description) throws Exception {
        return installTemplate(seededSqlite, ProvisioningService.BASELINE_TEMPLATE, description);
    }

    /** Installs {@code seededSqlite} as the next version of template {@code code}. */
    public Result installTemplate(Path seededSqlite, String code, String description) throws Exception {
        UUID env = createEnvironment("TEMPLATE", null, "Baseline (importing)");
        Path copy = LegacySqliteImporter.snapshotSource(seededSqlite);
        try {
            var reports = importer.importInto(env, copy);
            try (var scope = EnvironmentContext.enter(env)) {
                tx.executeWithoutResult(s -> {
                    List<AdminIdentity> identities = seededAdminIdentities(env);
                    sanitizeIdentity(env, identities);
                    jdbc.update("UPDATE sim_operator SET password_hash = ? WHERE environment_id = ? AND role = 'ADMIN' AND NOT is_system",
                            UNUSABLE_PASSWORD, env);
                    jdbc.update("DELETE FROM sim_operator WHERE environment_id = ? AND role = 'EMPLOYEE'", env); // no portal logins with seeded passwords
                    List<String> leftovers = findIdentityLeftovers(env, identities);
                    if (!leftovers.isEmpty()) {
                        throw new IllegalStateException("Sanitization incomplete, the seeded administrator identity is still in: " + leftovers);
                    }
                });
            }
            int version = templates.nextVersion(code);
            String schema = jdbc.queryForObject(
                    "SELECT version FROM flyway_schema_history WHERE success AND version IS NOT NULL ORDER BY installed_rank DESC LIMIT 1", String.class);
            tx.executeWithoutResult(s -> {
                jdbc.update("UPDATE training_environment SET name = ?, status = 'READY', provisioning_step = 'READY' WHERE id = ?",
                        code + " v" + version, env);
                templates.insert(UUID.randomUUID(), code, version, description, schema, env);
            });
            log.info("Installed baseline template v{} ({} rows)", version, reports.stream().mapToLong(LegacySqliteImporter.TableReport::importedRows).sum());
            return new Result(env, version, reports);
        } finally {
            Files.deleteIfExists(copy);
        }
    }

    public Result importDeveloper(Path legacyDb, UUID ownerAccountId, String name) throws Exception {
        UUID env = createEnvironment("DEVELOPER", ownerAccountId, name);
        Path copy = LegacySqliteImporter.snapshotSource(legacyDb);
        try {
            var reports = importer.importInto(env, copy);
            tx.executeWithoutResult(s -> jdbc.update(
                    "UPDATE training_environment SET status = 'READY', provisioning_step = 'READY' WHERE id = ?", env));
            return new Result(env, 0, reports);
        } finally {
            Files.deleteIfExists(copy);
        }
    }

    private UUID createEnvironment(String kind, UUID owner, String name) {
        UUID env = UUID.randomUUID();
        tx.executeWithoutResult(s -> jdbc.update("""
                INSERT INTO training_environment (id, kind, owner_account_id, name, status, provisioning_step)
                VALUES (?, ?, ?, ?, 'PROVISIONING', 'IMPORTING')""", env, kind, owner, name));
        return env;
    }

    /** Text and jsonb columns of every environment table, for sanitization and verification. */
    private List<String[]> textColumns() {
        return jdbc.query("""
                SELECT c.table_name, c.column_name, c.data_type FROM information_schema.columns c
                JOIN environment_table_registry r ON r.table_name = c.table_name
                WHERE c.table_schema = 'public' AND c.data_type IN ('text', 'jsonb')
                ORDER BY 1, 2""", (rs, i) -> new String[] {rs.getString(1), rs.getString(2), rs.getString(3)});
    }

    /** Administrator identities in the imported seed that aren't the generic one. Read before anything is renamed. */
    List<AdminIdentity> seededAdminIdentities(UUID env) {
        return jdbc.query("""
                SELECT o.username, o.display_name, e.first_name, e.last_name FROM sim_operator o
                LEFT JOIN employee e ON e.environment_id = o.environment_id AND e.username = o.username
                WHERE o.environment_id = ? AND o.role = 'ADMIN' AND NOT o.is_system AND o.username <> ?
                ORDER BY o.username""",
                (rs, i) -> new AdminIdentity(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4)), env,
                GENERIC_ADMIN_USERNAME);
    }

    /** {@code text} as a literal inside a PostgreSQL regular expression. */
    static String regexLiteral(String text) {
        return text.replaceAll("[^A-Za-z0-9 ]", "\\\\$0");
    }

    /**
     * (pattern, replacement, flags) in order: full names before their parts. Whole words only, so a short name never
     * rewrites the middle of another word. Display name and username ignore case; first and last names don't.
     */
    static List<String[]> replacementsFor(AdminIdentity id) {
        List<String[]> out = new ArrayList<>();
        if (personal(id.displayName(), GENERIC_ADMIN_DISPLAY)) {
            out.add(new String[] {regexLiteral(id.displayName()), GENERIC_ADMIN_DISPLAY, "gi"});
        }
        if (personal(id.firstName(), GENERIC_ADMIN_FIRST) && personal(id.lastName(), GENERIC_ADMIN_LAST)) {
            out.add(new String[] {regexLiteral(id.lastName() + ", " + id.firstName()), GENERIC_ADMIN_LAST + ", " + GENERIC_ADMIN_FIRST, "g"});
        }
        out.add(new String[] {"\\m" + regexLiteral(id.username()) + "\\M", GENERIC_ADMIN_USERNAME, "gi"});
        if (personal(id.firstName(), GENERIC_ADMIN_FIRST)) {
            out.add(new String[] {"\\m" + regexLiteral(id.firstName()) + "\\M", GENERIC_ADMIN_FIRST, "g"});
        }
        if (personal(id.lastName(), GENERIC_ADMIN_LAST)) {
            out.add(new String[] {"\\m" + regexLiteral(id.lastName()) + "\\M", GENERIC_ADMIN_LAST, "g"});
        }
        return out;
    }

    /** A value worth replacing: present, and not already the generic one (which stays, and isn't a leftover). */
    private static boolean personal(String value, String generic) {
        return value != null && !value.isBlank() && !value.equalsIgnoreCase(generic);
    }

    private void sanitizeIdentity(UUID env, List<AdminIdentity> identities) {
        for (AdminIdentity id : identities) {
            List<String[]> reps = replacementsFor(id);
            for (String[] tc : textColumns()) {
                String expr = "\"" + tc[1] + "\"" + ("jsonb".equals(tc[2]) ? "::text" : "");
                List<Object> args = new ArrayList<>();
                for (String[] r : reps) {
                    expr = "regexp_replace(" + expr + ", ?, ?, ?)";
                    args.add(r[0]);
                    args.add(r[1]);
                    args.add(r[2]);
                }
                if ("jsonb".equals(tc[2])) {
                    expr = "(" + expr + ")::jsonb";
                }
                args.add(env);
                args.add(leftoverPattern(id));
                jdbc.update("UPDATE " + tc[0] + " SET \"" + tc[1] + "\" = " + expr + " WHERE environment_id = ? AND \"" + tc[1]
                        + "\"::text ~* ?", args.toArray());
            }
        }
    }

    /** What must be gone afterwards: the identity's display name, username, first or last name, as whole words. */
    static String leftoverPattern(AdminIdentity id) {
        List<String> words = new ArrayList<>(List.of(regexLiteral(id.username())));
        String[][] named = {{id.displayName(), GENERIC_ADMIN_DISPLAY}, {id.firstName(), GENERIC_ADMIN_FIRST}, {id.lastName(), GENERIC_ADMIN_LAST}};
        for (String[] w : named) {
            if (personal(w[0], w[1])) {
                words.add(regexLiteral(w[0]));
            }
        }
        return "\\m(" + String.join("|", words) + ")\\M";
    }

    List<String> findIdentityLeftovers(UUID env, List<AdminIdentity> identities) {
        List<String> out = new ArrayList<>();
        for (AdminIdentity id : identities) {
            for (String[] tc : textColumns()) {
                Long n = jdbc.queryForObject("SELECT count(*) FROM " + tc[0] + " WHERE environment_id = ? AND \"" + tc[1]
                        + "\"::text ~* ?", Long.class, env, leftoverPattern(id));
                if (n != null && n > 0) {
                    out.add(tc[0] + "." + tc[1] + " (" + n + ")");
                }
            }
        }
        return out;
    }
}
