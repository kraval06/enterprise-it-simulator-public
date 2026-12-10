package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.TestPropertySource;
import org.springframework.transaction.support.TransactionTemplate;

/** Production setting mrta.auth.require-verified-email: an account signs in only once its address is confirmed. */
@TestPropertySource(properties = {"mrta.auth.require-verified-email=true", "mrta.mail.dev-outbox=true"})
class RequiredEmailVerificationIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @Test
    void unverifiedAccountsCantSignInUntilTheyConfirm() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String email = "must-verify-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
        ApiClient a = new ApiClient(port);
        var reg = a.post("/api/v1/auth/register", Map.of("email", email, "displayName", "Val", "password", "correct horse battery"));
        assertThat(reg.status()).isEqualTo(201);
        assertThat(reg.json().get("verificationRequired").asBoolean()).isTrue();
        assertThat(a.get("/api/v1/auth/me").status()).isEqualTo(401); // not signed in

        var login = new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "correct horse battery"));
        assertThat(login.status()).isEqualTo(403);
        assertThat(login.text("/code")).isEqualTo("email_not_verified");
        // A wrong password still gets the generic answer (an unverified address isn't revealed).
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "wrong password!!")).status()).isEqualTo(401);

        // The development outbox (on in this test) shows the mail, link included, to a direct local client.
        var outbox = new ApiClient(port).get("/dev/outbox?format=json&to=" + email);
        assertThat(outbox.status()).isEqualTo(200);
        Matcher m = Pattern.compile("verify-email\\?token=([A-Za-z0-9_-]+)").matcher(outbox.body());
        assertThat(m.find()).isTrue();
        assertThat(new ApiClient(port).post("/api/v1/auth/verify-email", Map.of("token", m.group(1))).status()).isEqualTo(204);
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "correct horse battery")).status()).isEqualTo(200);
    }
}
