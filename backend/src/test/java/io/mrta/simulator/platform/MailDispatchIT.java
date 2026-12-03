package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.platform.mail.MailDispatcher;
import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.transaction.support.TransactionTemplate;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.wait.strategy.Wait;

/** The outbox really goes out over SMTP (a throwaway Mailpit server), and a sent message keeps no body. */
class MailDispatchIT extends PostgresIntegrationTest {

    static final GenericContainer<?> SMTP = new GenericContainer<>("axllent/mailpit:v1.21")
            .withExposedPorts(1025, 8025)
            .waitingFor(Wait.forHttp("/api/v1/messages").forPort(8025));

    static {
        SMTP.start();
    }

    @DynamicPropertySource
    static void smtp(DynamicPropertyRegistry registry) {
        registry.add("mrta.mail.smtp.host", SMTP::getHost);
        registry.add("mrta.mail.smtp.port", () -> SMTP.getMappedPort(1025));
        registry.add("mrta.mail.smtp.starttls", () -> "false");
        registry.add("mrta.mail.dispatch-interval", () -> "PT1H"); // the test dispatches by hand
    }

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @Autowired
    MailDispatcher dispatcher;

    @Test
    void outboxMailIsDeliveredOverSmtpAndItsBodyRemoved() throws Exception {
        BaselineFixture.ensureInstalled(jdbc, tx);
        assertThat(dispatcher.smtpConfigured()).isTrue();
        String email = "smtp-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
        new ApiClient(port).register(email, "Sam", "correct horse battery");
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", email)).status()).isEqualTo(202);

        // Other test classes share this database and leave mail queued: dispatch batches until ours are out.
        for (int i = 0; i < 50 && jdbc.sql("SELECT count(*) FROM platform_mail_outbox WHERE to_address = ? AND status = 'PENDING'")
                .param(email).query(Long.class).single() > 0; i++) {
            dispatcher.dispatch();
        }

        var rows = jdbc.sql("SELECT status, body IS NULL FROM platform_mail_outbox WHERE to_address = ?").param(email)
                .query((rs, i) -> rs.getString(1) + ":" + rs.getBoolean(2)).list();
        assertThat(rows).hasSize(2).allMatch(r -> r.equals("SENT:true"));
        String api = "http://" + SMTP.getHost() + ":" + SMTP.getMappedPort(8025) + "/api/v1/search?query=" + "to:" + email;
        String found = HttpClient.newHttpClient().send(HttpRequest.newBuilder(URI.create(api)).GET().build(), HttpResponse.BodyHandlers.ofString()).body();
        assertThat(found).contains("Confirm your email address").contains("Reset your password").contains("\"messages_count\":2");
    }

    @Autowired
    io.mrta.simulator.platform.retention.AccountCleanupService cleanup;

    private String inbox(String email) throws Exception {
        String api = "http://" + SMTP.getHost() + ":" + SMTP.getMappedPort(8025) + "/api/v1/search?query=" + "to:" + email;
        return HttpClient.newHttpClient().send(HttpRequest.newBuilder(URI.create(api)).GET().build(), HttpResponse.BodyHandlers.ofString()).body();
    }

    /** Overlapping passes (the scheduler and a manual call) used to send the same pending message twice. */
    @Test
    void overlappingDispatchesSendEachMessageOnce() throws Exception {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String email = "twice-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
        new ApiClient(port).register(email, "Twice", "correct horse battery");
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", email)).status()).isEqualTo(202);
        for (int round = 0; round < 50 && jdbc.sql("SELECT count(*) FROM platform_mail_outbox WHERE to_address = ? AND status = 'PENDING'")
                .param(email).query(Long.class).single() > 0; round++) {
            var start = new java.util.concurrent.CountDownLatch(1);
            try (var pool = java.util.concurrent.Executors.newFixedThreadPool(2)) {
                var a = pool.submit(() -> { start.await(); dispatcher.dispatch(); return null; });
                var b = pool.submit(() -> { start.await(); dispatcher.dispatch(); return null; });
                start.countDown();
                a.get();
                b.get();
            }
        }
        String inbox = inbox(email);
        assertThat(inbox).contains("\"messages_count\":2");
        // Message-IDs use the sender's domain (no-reply@localhost here), never this machine's host name.
        assertThat(inbox).containsPattern("\"MessageID\":\"[^\"]+@localhost\"").doesNotContainPattern("\"MessageID\":\"[^\"]+@(?!localhost\")");
    }

    @Test
    void theMailTestToolSendsThroughTheRelay() throws Exception {
        String to = "mailtest-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
        assertThat(dispatcher.sendTest(to)).startsWith("SENT");
        assertThat(inbox(to)).contains("test message").contains("\"messages_count\":1");
    }

    @Test
    void theInactivityReminderIsDeliveredOverSmtp() throws Exception {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String email = "remind-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
        new ApiClient(port).register(email, "Rem", "correct horse battery");
        // Verified, under the policy, last active 6 days 12 hours ago: inside the 24-hour reminder window, not yet due.
        jdbc.sql("""
                UPDATE platform_account SET email_verified_at = now(), retention_applies_from = now() - interval '8 days',
                       last_activity_at = now() - interval '6 days 12 hours', inactivity_warning_sent_at = NULL
                WHERE lower(email) = lower(?)""").param(email).update();
        var result = cleanup.run(false);
        assertThat(result.inactiveDeleted()).isZero();
        assertThat(result.warningsQueued()).isGreaterThanOrEqualTo(1);
        for (int i = 0; i < 50 && jdbc.sql("SELECT count(*) FROM platform_mail_outbox WHERE to_address = ? AND status = 'PENDING'")
                .param(email).query(Long.class).single() > 0; i++) {
            dispatcher.dispatch();
        }
        assertThat(inbox(email)).contains("will be deleted soon");
        assertThat(jdbc.sql("SELECT deleted_at IS NULL FROM platform_account WHERE lower(email) = lower(?)").param(email).query(Boolean.class).single()).isTrue();
    }
}
