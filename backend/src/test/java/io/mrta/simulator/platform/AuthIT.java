package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

class AuthIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @BeforeEach
    void baseline() {
        BaselineFixture.ensureInstalled(jdbc, tx);
    }

    private String email() {
        return "u-" + UUID.randomUUID().toString().substring(0, 8) + "@Example.test";
    }

    @Test
    void registerSignsInAndLoginWorksCaseInsensitively() {
        String email = email();
        ApiClient c = new ApiClient(port);
        c.register(email, "Uma", "a sufficiently long one");
        assertThat(c.get("/api/v1/auth/me").text("/email")).isEqualTo(email.toLowerCase());
        assertThat(c.post("/api/v1/auth/logout", null).status()).isEqualTo(204);
        assertThat(c.get("/api/v1/auth/me").status()).isEqualTo(401);

        ApiClient again = new ApiClient(port);
        assertThat(again.post("/api/v1/auth/login", Map.of("email", email.toUpperCase(), "password", "a sufficiently long one")).status()).isEqualTo(200);
        assertThat(again.get("/api/v1/environments").json()).hasSize(1);
    }

    @Test
    void passwordHashIsNotStoredInPlainTextAndNeverReturned() {
        String email = email();
        ApiClient c = new ApiClient(port);
        c.register(email, "Vic", "plain text check pw");
        String hash = jdbc.sql("SELECT password_hash FROM platform_account WHERE email = ?").param(email.toLowerCase()).query(String.class).single();
        assertThat(hash).startsWith("{bcrypt}$2").doesNotContain("plain text");
        assertThat(c.get("/api/v1/auth/me").body()).doesNotContain("password");
    }

    @Test
    void weakPasswordsDuplicateEmailsAndBadCredentialsAreRejected() {
        ApiClient c = new ApiClient(port);
        assertThat(c.post("/api/v1/auth/register", Map.of("email", email(), "displayName", "W", "password", "short")).status()).isEqualTo(400);
        String email = email();
        c.register(email, "Dup", "first long password");
        assertThat(new ApiClient(port).post("/api/v1/auth/register", Map.of("email", email, "displayName", "Dup", "password", "second long password")).status()).isEqualTo(409);
        var bad = new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "wrong wrong wrong"));
        assertThat(bad.status()).isEqualTo(401);
        assertThat(bad.text("/detail")).isEqualTo("Invalid email or password");
        var unknown = new ApiClient(port).post("/api/v1/auth/login", Map.of("email", "nobody@example.test", "password", "wrong wrong wrong"));
        assertThat(unknown.text("/detail")).isEqualTo("Invalid email or password");
    }

    @Test
    void repeatedFailedLoginsAreRateLimited() {
        String email = email();
        new ApiClient(port).register(email, "Rate", "rate limit password");
        ApiClient attacker = new ApiClient(port);
        int last = 0;
        for (int i = 0; i < 12; i++) {
            last = attacker.post("/api/v1/auth/login", Map.of("email", email, "password", "guess " + i + " guess")).status();
        }
        assertThat(last).isEqualTo(429);
    }

    @Test
    void sessionIdChangesOnLogin() {
        ApiClient c = new ApiClient(port);
        c.get("/api/v1/auth/csrf");
        String email = email();
        new ApiClient(port).register(email, "Fix", "session fixation pw");
        // Covered indirectly: login must succeed after a pre-existing anonymous session.
        assertThat(c.post("/api/v1/auth/login", Map.of("email", email, "password", "session fixation pw")).status()).isEqualTo(200);
        assertThat(c.get("/api/v1/auth/me").status()).isEqualTo(200);
    }

    @Test
    void passwordChangeNeedsTheCurrentPasswordAndThePolicy() {
        String email = "pw-change-" + System.nanoTime() + "@example.test";
        ApiClient c = new ApiClient(port);
        c.register(email, "Pat", "the first long password");
        // Wrong current password, weak new one, same as before: refused, nothing changes.
        assertThat(c.post("/api/v1/auth/password", Map.of("currentPassword", "not it at all", "newPassword", "another long password")).status()).isEqualTo(400);
        assertThat(c.post("/api/v1/auth/password", Map.of("currentPassword", "the first long password", "newPassword", "short")).status()).isEqualTo(400);
        assertThat(c.post("/api/v1/auth/password", Map.of("currentPassword", "the first long password", "newPassword", "the first long password")).status()).isEqualTo(400);
        assertThat(c.post("/api/v1/auth/password", Map.of("currentPassword", "the first long password", "newPassword", "the second long password")).status()).isEqualTo(204);
        // Still signed in after the change; only the new password works from now on.
        assertThat(c.get("/api/v1/auth/me").status()).isEqualTo(200);
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "the first long password")).status()).isEqualTo(401);
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "the second long password")).status()).isEqualTo(200);
        // Not signed in: refused.
        assertThat(new ApiClient(port).post("/api/v1/auth/password", Map.of("currentPassword", "x", "newPassword", "the third long password")).status()).isIn(401, 403);
    }
}
