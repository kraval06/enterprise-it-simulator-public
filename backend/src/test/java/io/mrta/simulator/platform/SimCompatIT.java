package io.mrta.simulator.platform;

import static io.mrta.simulator.support.BaselineFixture.ADMIN;
import static io.mrta.simulator.support.BaselineFixture.ADMIN_PASSWORD;
import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/** The existing frontend's URLs (/api/x → /api/v1/sim/x) resolved against the session's active environment. */
class SimCompatIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @Test
    void legacyShapedApiRunsInTheActiveEnvironmentOnly() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String s = UUID.randomUUID().toString().substring(0, 8);
        ApiClient anon = new ApiClient(port);
        var unauth = anon.get("/api/v1/sim/auth/me");
        assertThat(unauth.status()).isEqualTo(401);
        assertThat(unauth.text("/error")).isNotBlank();

        ApiClient alice = new ApiClient(port);
        String envA = alice.register("compat-a-" + s + "@example.test", "Alice", "correct horse battery");
        ApiClient bob = new ApiClient(port);
        String envB = bob.register("compat-b-" + s + "@example.test", "Bob", "another long password");
        // Registration with one ready environment activates it.
        assertThat(alice.get("/api/v1/auth/me").text("/activeEnvironmentId")).isEqualTo(envA);

        assertThat(alice.get("/api/v1/sim/auth/me").json().get("operator").isNull()).isTrue();
        assertThat(alice.get("/api/v1/sim/articles").status()).isEqualTo(401);
        var bad = alice.post("/api/v1/sim/auth/login", Map.of("username", ADMIN, "password", "wrong"));
        assertThat(bad.status()).isEqualTo(401);
        assertThat(bad.text("/error")).isEqualTo("Invalid credentials");
        assertThat(alice.post("/api/v1/sim/auth/login", Map.of("username", ADMIN)).text("/error")).isEqualTo("Username and password are required");

        var ok = alice.post("/api/v1/sim/auth/login", Map.of("username", ADMIN, "password", ADMIN_PASSWORD));
        assertThat(ok.status()).isEqualTo(200);
        assertThat(ok.text("/redirect")).isEqualTo("/desktop?start=1");
        assertThat(alice.get("/api/v1/sim/auth/me").text("/operator/username")).isEqualTo(ADMIN);

        // Query strings survive the forward.
        var created = alice.post("/api/v1/sim/articles", Map.of("title", "Compat only A", "category", "Zeta", "symptoms", "s", "procedure", "p"));
        assertThat(created.status()).isEqualTo(201);
        assertThat(alice.get("/api/v1/sim/articles?category=Zeta").json().get("articles")).hasSize(1);
        String id = created.text("/article/id");

        // Bob's compat API is his own environment: Alice's article doesn't exist there.
        assertThat(bob.post("/api/v1/sim/auth/login", Map.of("username", ADMIN, "password", ADMIN_PASSWORD)).status()).isEqualTo(200);
        assertThat(bob.get("/api/v1/sim/articles/" + id).status()).isEqualTo(404);
        assertThat(bob.get("/api/v1/sim/articles?category=Zeta").json().get("articles")).isEmpty();
        // Bob can't activate Alice's environment.
        assertThat(bob.post("/api/v1/environments/" + envA + "/activate", Map.of()).status()).isEqualTo(404);
        assertThat(bob.get("/api/v1/auth/me").text("/activeEnvironmentId")).isEqualTo(envB);

        // Simulated sign-out keeps the platform session.
        assertThat(alice.post("/api/v1/sim/auth/logout", Map.of()).text("/ok")).isEqualTo("true");
        assertThat(alice.get("/api/v1/sim/auth/me").json().get("operator").isNull()).isTrue();
        assertThat(alice.get("/api/v1/auth/me").status()).isEqualTo(200);

        // No active environment → 409 with a code the UI can act on.
        ApiClient carol = new ApiClient(port);
        carol.register("compat-c-" + s + "@example.test", "Carol", "a third long password");
        jdbc.sql("UPDATE training_environment SET status = 'FAILED' WHERE owner_account_id = (SELECT id FROM platform_account WHERE email = ?)")
                .param("compat-c-" + s + "@example.test").update();
        ApiClient carol2 = new ApiClient(port);
        carol2.post("/api/v1/auth/login", Map.of("email", "compat-c-" + s + "@example.test", "password", "a third long password"));
        var none = carol2.get("/api/v1/sim/auth/me");
        assertThat(none.status()).isEqualTo(409);
        assertThat(none.text("/code")).isEqualTo("no_active_environment");
    }
}
