package io.mrta.simulator.support;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Installs a small baseline template (once per test database): staff sign-ins and three
 * KB articles, written through RLS with the template environment in scope, exactly as
 * the real baseline import does.
 */
public final class BaselineFixture {

    public static final String ADMIN = "kadmin";
    public static final String ADMIN_PASSWORD = "Admin-Pass-123";
    public static final String TECH = "tech";
    public static final String TECH_PASSWORD = "Tech123!";
    public static final String ARTICLE_1 = "cfixturearticle0000000001";

    private static volatile boolean installed;

    private BaselineFixture() {
    }

    public static synchronized void ensureInstalled(JdbcClient jdbc, TransactionTemplate tx) {
        if (installed || jdbc.sql("SELECT count(*) FROM environment_template WHERE code = 'baseline'").query(Long.class).single() > 0) {
            installed = true;
            return;
        }
        UUID env = UUID.randomUUID();
        var bcrypt = new BCryptPasswordEncoder(4);
        tx.executeWithoutResult(s -> jdbc.sql("""
                INSERT INTO training_environment (id, kind, owner_account_id, name, status)
                VALUES (?, 'TEMPLATE', NULL, 'Baseline v1', 'READY')""").param(env).update());
        try (var scope = EnvironmentContext.enter(env)) {
            tx.executeWithoutResult(s -> {
                op(jdbc, env, "cfixtureadmin000000000001", ADMIN, bcrypt.encode(ADMIN_PASSWORD), "Org Admin", "ADMIN", false);
                op(jdbc, env, "cfixturetech0000000000001", TECH, bcrypt.encode(TECH_PASSWORD), "Help Desk Tech", "TECHNICIAN", false);
                op(jdbc, env, "cfixturesystem00000000001", "system.monitor", "!", "System Monitoring", "TECHNICIAN", true);
                article(jdbc, env, ARTICLE_1, "KB0001", "Unlocking an AD account", "Account Management", "User is locked out");
                article(jdbc, env, "cfixturearticle0000000002", "KB0002", "Mapping a network drive", "File Shares", "Drive missing");
                article(jdbc, env, "cfixturearticle0000000003", "KB0003", "Clearing a print queue", "Printers", "Jobs stuck");
            });
        }
        tx.executeWithoutResult(s -> jdbc.sql("""
                INSERT INTO environment_template (id, code, version, description, schema_version, environment_id)
                VALUES (?, 'baseline', 1, 'test baseline', '2', ?)""").params(UUID.randomUUID(), env).update());
        installed = true;
    }

    private static void op(JdbcClient jdbc, UUID env, String id, String username, String hash, String name, String role, boolean system) {
        jdbc.sql("""
                INSERT INTO sim_operator (environment_id, id, username, password_hash, display_name, role, is_system)
                VALUES (?, ?, ?, ?, ?, ?, ?)""").params(env, id, username, hash, name, role, system).update();
    }

    private static void article(JdbcClient jdbc, UUID env, String id, String kb, String title, String category, String symptoms) {
        jdbc.sql("""
                INSERT INTO knowledge_article (environment_id, id, article_id, title, category, symptoms, procedure)
                VALUES (?, ?, ?, ?, ?, ?, '1. Do the thing.')""").params(env, id, kb, title, category, symptoms).update();
    }
}
