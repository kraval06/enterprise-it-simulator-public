package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.platform.admin.PlatformAdminService;
import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/** Platform accounts: email verification, password reset, sessions ending, settings, deletion, administration. */
class AccountLifecycleIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @Autowired
    PlatformAdminService admin;

    String suffix;

    @BeforeEach
    void setUp() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        suffix = UUID.randomUUID().toString().substring(0, 8);
    }

    /** The newest link of that kind mailed to the address (the outbox is the development stand-in for an inbox). */
    private String token(String email, String kind) {
        String body = jdbc.sql("SELECT body FROM platform_mail_outbox WHERE to_address = ? AND body LIKE ? ORDER BY created_at DESC LIMIT 1")
                .params(email, "%/platform/" + kind + "?token=%").query(String.class).optional().orElse(null);
        assertThat(body).as("a " + kind + " mail to " + email).isNotNull();
        Matcher m = Pattern.compile("token=([A-Za-z0-9_-]+)").matcher(body);
        assertThat(m.find()).isTrue();
        return m.group(1);
    }

    private long mails(String email) {
        return jdbc.sql("SELECT count(*) FROM platform_mail_outbox WHERE to_address = ?").param(email).query(Long.class).single();
    }

    private ApiClient signIn(String email, String password) {
        ApiClient c = new ApiClient(port);
        assertThat(c.post("/api/v1/auth/login", Map.of("email", email, "password", password)).status()).isEqualTo(200);
        return c;
    }

    @Test
    void emailVerificationLinkWorksOnce() {
        String email = "verify-" + suffix + "@example.test";
        ApiClient a = new ApiClient(port);
        a.register(email, "Vera", "correct horse battery");
        assertThat(a.get("/api/v1/auth/me").json().get("emailVerified").asBoolean()).isFalse();
        String t = token(email, "verify-email");
        // The table never holds the raw token.
        assertThat(jdbc.sql("SELECT count(*) FROM platform_account_token WHERE token_hash = ?").param(t).query(Long.class).single()).isZero();

        assertThat(new ApiClient(port).post("/api/v1/auth/verify-email", Map.of("token", t)).status()).isEqualTo(204);
        assertThat(a.get("/api/v1/auth/me").json().get("emailVerified").asBoolean()).isTrue();
        assertThat(new ApiClient(port).post("/api/v1/auth/verify-email", Map.of("token", t)).status()).isEqualTo(400);
        assertThat(new ApiClient(port).post("/api/v1/auth/verify-email", Map.of("token", "made-up")).status()).isEqualTo(400);
        // Already verified: asking again sends nothing (and answers the same).
        long before = mails(email);
        assertThat(new ApiClient(port).post("/api/v1/auth/verify-email/resend", Map.of("email", email)).status()).isEqualTo(202);
        assertThat(mails(email)).isEqualTo(before);
    }

    @Test
    void passwordResetEndsEverySessionAndTheLinkWorksOnce() {
        String email = "reset-" + suffix + "@example.test";
        ApiClient a = new ApiClient(port);
        a.register(email, "Rhea", "first long password");
        ApiClient other = signIn(email, "first long password");
        assertThat(other.get("/api/v1/environments").status()).isEqualTo(200);

        // Unknown address: same answer, nothing sent.
        String nobody = "nobody-" + suffix + "@example.test";
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", nobody)).status()).isEqualTo(202);
        assertThat(mails(nobody)).isZero();

        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", email.toUpperCase())).status()).isEqualTo(202);
        String t = token(email, "reset-password");
        // Too short: refused, and the link is not used up.
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/confirm", Map.of("token", t, "newPassword", "short")).status()).isEqualTo(400);
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/confirm", Map.of("token", t, "newPassword", "second long password")).status())
                .isEqualTo(204);
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/confirm", Map.of("token", t, "newPassword", "third long password")).status())
                .isEqualTo(400);

        // Both earlier sessions ended; the old password no longer works; the new one does; the address counts as verified.
        assertThat(a.get("/api/v1/environments").status()).isEqualTo(401);
        assertThat(other.get("/api/v1/auth/me").status()).isEqualTo(401);
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "first long password")).status()).isEqualTo(401);
        ApiClient again = signIn(email, "second long password");
        assertThat(again.get("/api/v1/auth/me").json().get("emailVerified").asBoolean()).isTrue();
        assertThat(jdbc.sql("SELECT count(*) FROM platform_mail_outbox WHERE to_address = ? AND subject = 'Your password was changed'")
                .param(email).query(Long.class).single()).isEqualTo(1);
    }

    @Test
    void changingThePasswordKeepsThisSessionAndEndsTheOthers() {
        String email = "change-" + suffix + "@example.test";
        ApiClient a = new ApiClient(port);
        a.register(email, "Cleo", "first long password");
        ApiClient other = signIn(email, "first long password");
        assertThat(a.post("/api/v1/auth/password", Map.of("currentPassword", "first long password", "newPassword", "second long password")).status())
                .isEqualTo(204);
        assertThat(a.get("/api/v1/environments").status()).isEqualTo(200);
        assertThat(other.get("/api/v1/environments").status()).isEqualTo(401);
    }

    @Test
    void displayNameChangeAndAccountDeletion() {
        String email = "delete-" + suffix + "@example.test";
        ApiClient a = new ApiClient(port);
        String env = a.register(email, "Dana", "correct horse battery");
        assertThat(a.patch("/api/v1/account", Map.of("displayName", "Dana Scully")).status()).isEqualTo(200);
        assertThat(a.get("/api/v1/auth/me").json().get("displayName").asString()).isEqualTo("Dana Scully");
        assertThat(a.patch("/api/v1/account", Map.of("displayName", "<script>")).status()).isEqualTo(400);

        assertThat(a.delete("/api/v1/account", Map.of("password", "wrong password here", "confirmation", "DELETE")).status()).isEqualTo(400);
        assertThat(a.delete("/api/v1/account", Map.of("password", "correct horse battery", "confirmation", "delete")).status()).isEqualTo(400);
        assertThat(a.delete("/api/v1/account", Map.of("password", "correct horse battery", "confirmation", "DELETE")).status()).isEqualTo(204);

        assertThat(a.get("/api/v1/auth/me").status()).isEqualTo(401);
        assertThat(jdbc.sql("SELECT count(*) FROM training_environment WHERE id = ?").param(UUID.fromString(env)).query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM platform_account WHERE lower(email) = ?").param(email).query(Long.class).single()).isZero();
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "correct horse battery")).status()).isEqualTo(401);
        // The address is free again.
        new ApiClient(port).register(email, "Dana again", "another long password");
    }

    @Test
    void platformAdministrationIsProtectedAndNeverOpensEnvironments() {
        String adminEmail = "admin-" + suffix + "@example.test";
        String traineeEmail = "trainee-" + suffix + "@example.test";
        ApiClient adm = new ApiClient(port);
        adm.register(adminEmail, "Ada", "admin long password");
        ApiClient trainee = new ApiClient(port);
        String traineeEnv = trainee.register(traineeEmail, "Tom", "trainee long password");

        // A trainee (and an anonymous caller) can't reach administration.
        assertThat(trainee.get("/api/v1/admin/accounts").status()).isEqualTo(403);
        assertThat(new ApiClient(port).get("/api/v1/admin/accounts").status()).isEqualTo(401);
        assertThat(adm.get("/api/v1/admin/overview").status()).isEqualTo(403);

        // First-administrator bootstrap (the command-line tool's service); takes effect on the session's next request.
        admin.grantFromCommandLine(adminEmail.toUpperCase());
        assertThat(adm.get("/api/v1/auth/me").json().get("role").asString()).isEqualTo("PLATFORM_ADMIN");
        var list = adm.get("/api/v1/admin/accounts");
        assertThat(list.status()).isEqualTo(200);
        assertThat(list.body()).contains(traineeEmail).doesNotContain("password");
        assertThat(adm.get("/api/v1/admin/overview").json().get("admins").asLong()).isGreaterThanOrEqualTo(1);
        String traineeId = trainee.get("/api/v1/auth/me").text("/accountId");
        String adminId = adm.get("/api/v1/auth/me").text("/accountId");

        // Being a Platform Administrator gives no way into a trainee's environment.
        assertThat(adm.get("/api/v1/environments/" + traineeEnv + "/snapshots").status()).isEqualTo(404);
        assertThat(adm.post("/api/v1/environments/" + traineeEnv + "/activate", Map.of()).status()).isEqualTo(404);

        // Disable: the trainee's session ends and sign-in is refused; enable again.
        assertThat(adm.put("/api/v1/admin/accounts/" + traineeId + "/status", Map.of("disabled", true)).status()).isEqualTo(200);
        assertThat(trainee.get("/api/v1/environments").status()).isEqualTo(401);
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", traineeEmail, "password", "trainee long password")).status()).isEqualTo(401);
        assertThat(adm.put("/api/v1/admin/accounts/" + traineeId + "/status", Map.of("disabled", false)).status()).isEqualTo(200);
        ApiClient back = signIn(traineeEmail, "trainee long password");

        // Promote, then demote: the role follows on the next request.
        assertThat(adm.put("/api/v1/admin/accounts/" + traineeId + "/role", Map.of("role", "PLATFORM_ADMIN")).status()).isEqualTo(200);
        assertThat(back.get("/api/v1/admin/accounts").status()).isEqualTo(200);
        assertThat(adm.put("/api/v1/admin/accounts/" + traineeId + "/role", Map.of("role", "TRAINEE")).status()).isEqualTo(200);
        assertThat(back.get("/api/v1/admin/accounts").status()).isEqualTo(403);

        // Can't disable yourself.
        assertThat(adm.put("/api/v1/admin/accounts/" + adminId + "/status", Map.of("disabled", true)).status()).isEqualTo(409);
        long admins = adm.get("/api/v1/admin/overview").json().get("admins").asLong();
        if (admins == 1) {
            // The last administrator can't be demoted or deleted.
            assertThat(adm.put("/api/v1/admin/accounts/" + adminId + "/role", Map.of("role", "TRAINEE")).status()).isEqualTo(409);
            assertThat(adm.delete("/api/v1/account", Map.of("password", "admin long password", "confirmation", "DELETE")).status()).isEqualTo(409);
        }
        // Changes are audited.
        assertThat(jdbc.sql("SELECT count(*) FROM platform_audit_event WHERE target_id = ? AND action IN ('ACCOUNT_DISABLED', 'ACCOUNT_ENABLED', 'ACCOUNT_ROLE_CHANGED')")
                .param(traineeId).query(Long.class).single()).isEqualTo(4);
    }
}
