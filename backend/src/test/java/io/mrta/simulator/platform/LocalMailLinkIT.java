package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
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

/**
 * Local development mail links (mrta.mail.local-links) end to end, with verification required as in production: sign up,
 * confirm, forget the password, reset, sign in; tokens stay single-use and expiring; proxied, spoofed and rebinding
 * requests are refused. Requests go over a raw socket so every header (Host included) is exactly what the test says.
 */
@TestPropertySource(properties = {"mrta.auth.require-verified-email=true", "mrta.mail.local-links=true",
        "mrta.auth.limits.register-per-ip=50"})
class LocalMailLinkIT extends PostgresIntegrationTest {

    private static final String PASSWORD = "correct horse battery";
    private static final String NEW_PASSWORD = "a brand new passphrase";

    @Value("${local.server.port}")
    int port;

    @Value("${mrta.frontend-origin}")
    String origin;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    record Raw(int status, Map<String, String> headers, String body) {
    }

    /** A GET exactly as written: nothing added, no redirect followed. */
    private Raw rawGet(String path, Map<String, String> headers) throws IOException {
        try (Socket s = new Socket("127.0.0.1", port)) {
            StringBuilder req = new StringBuilder("GET " + path + " HTTP/1.1\r\n");
            headers.forEach((k, v) -> req.append(k).append(": ").append(v).append("\r\n"));
            req.append("Connection: close\r\n\r\n");
            OutputStream out = s.getOutputStream();
            out.write(req.toString().getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            InputStream in = s.getInputStream();
            ByteArrayOutputStream all = new ByteArrayOutputStream();
            in.transferTo(all);
            String text = all.toString(StandardCharsets.UTF_8);
            int split = text.indexOf("\r\n\r\n");
            String[] lines = text.substring(0, split).split("\r\n");
            Map<String, String> h = new LinkedHashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int c = lines[i].indexOf(':');
                h.put(lines[i].substring(0, c).trim().toLowerCase(), lines[i].substring(c + 1).trim());
            }
            return new Raw(Integer.parseInt(lines[0].split(" ")[1]), h, text.substring(split + 4));
        }
    }

    private Raw open(String email, String kind, Map<String, String> extra) throws IOException {
        Map<String, String> h = new LinkedHashMap<>();
        h.put("Host", "127.0.0.1:" + port);
        h.putAll(extra);
        return rawGet("/dev/local-mail-link?to=" + URLEncoder.encode(email, StandardCharsets.UTF_8) + "&kind=" + kind, h);
    }

    private static String token(Raw r, String page) {
        Matcher m = Pattern.compile("/platform/" + page + "\\?token=([A-Za-z0-9_-]+)$").matcher(r.headers().get("location"));
        assertThat(m.find()).isTrue();
        return m.group(1);
    }

    private static String fresh(String prefix) {
        return prefix + "-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
    }

    @Test
    void localSignUpVerificationResetAndSignIn() throws IOException {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String email = fresh("local");

        // The pages learn that the local shortcut exists (no token in this answer).
        var help = new ApiClient(port).get("/api/v1/dev/mail-help");
        assertThat(help.status()).isEqualTo(200);
        assertThat(help.text("/localLinkUrl")).isEqualTo("http://127.0.0.1:" + port + "/dev/local-mail-link");
        assertThat(help.json().get("outboxUrl").isNull()).isTrue();

        // Register: verification is required, nothing is mailed out (no SMTP), the local link opens the queued one.
        var reg = new ApiClient(port).post("/api/v1/auth/register", Map.of("email", email, "displayName", "Lou", "password", PASSWORD));
        assertThat(reg.status()).isEqualTo(201);
        assertThat(reg.json().get("verificationRequired").asBoolean()).isTrue();
        assertThat(reg.body()).doesNotContain("token");
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", PASSWORD)).status()).isEqualTo(403);

        Raw verify = open(email, "verify", Map.of());
        assertThat(verify.status()).isEqualTo(303);
        assertThat(verify.headers().get("location")).startsWith(origin.replaceAll("/+$", "") + "/platform/verify-email?token=");
        assertThat(verify.headers().get("cache-control")).isEqualTo("no-store");
        assertThat(verify.headers().get("referrer-policy")).isEqualTo("no-referrer");
        String verifyToken = token(verify, "verify-email");
        assertThat(new ApiClient(port).post("/api/v1/auth/verify-email", Map.of("token", verifyToken)).status()).isEqualTo(204);
        assertThat(new ApiClient(port).post("/api/v1/auth/verify-email", Map.of("token", verifyToken)).status()).isEqualTo(400); // used
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", PASSWORD)).status()).isEqualTo(200);

        // Nothing waiting for a reset yet.
        assertThat(open(email, "reset", Map.of()).status()).isEqualTo(404);

        // Forgot password: the normal request queues the normal one-hour token.
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", email)).status()).isEqualTo(202);
        Raw reset = open(email, "reset", Map.of());
        assertThat(reset.status()).isEqualTo(303);
        String resetToken = token(reset, "reset-password");
        // Its expiry is the existing one (1 hour), unchanged by this shortcut.
        double ttlSeconds = jdbc.sql("SELECT extract(epoch FROM expires_at - created_at) FROM platform_account_token "
                + "WHERE purpose = 'RESET_PASSWORD' AND account_id = (SELECT id FROM platform_account WHERE email = ?) "
                + "ORDER BY created_at DESC LIMIT 1").param(email).query(Double.class).single();
        assertThat(ttlSeconds).isBetween(3540.0, 3660.0);
        // Existing password rules still apply, and a refused password doesn't use the link up.
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/confirm", Map.of("token", resetToken, "newPassword", "short"))
                .status()).isEqualTo(400);
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/confirm", Map.of("token", resetToken, "newPassword", NEW_PASSWORD))
                .status()).isEqualTo(204);
        // Single use.
        var reused = new ApiClient(port).post("/api/v1/auth/password-reset/confirm", Map.of("token", resetToken, "newPassword", "yet another passphrase"));
        assertThat(reused.status()).isEqualTo(400);
        assertThat(reused.text("/code")).isEqualTo("invalid_token");
        // Sign in with the new password only.
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", PASSWORD)).status()).isEqualTo(401);
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", NEW_PASSWORD)).status()).isEqualTo(200);

        // Tokens never reach the audit log.
        String audit = String.join("\n", jdbc.sql("SELECT coalesce(details, '') || ' ' || coalesce(target_id, '') FROM platform_audit_event")
                .query(String.class).list());
        assertThat(audit).doesNotContain(verifyToken).doesNotContain(resetToken);
    }

    @Test
    void expiredResetLinksAreRefused() throws IOException {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String email = fresh("expired");
        new ApiClient(port).post("/api/v1/auth/register", Map.of("email", email, "displayName", "Exp", "password", PASSWORD));
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", email)).status()).isEqualTo(202);
        String resetToken = token(open(email, "reset", Map.of()), "reset-password");
        jdbc.sql("UPDATE platform_account_token SET expires_at = now() - interval '1 minute' WHERE purpose = 'RESET_PASSWORD' "
                + "AND account_id = (SELECT id FROM platform_account WHERE email = ?)").param(email).update();
        var r = new ApiClient(port).post("/api/v1/auth/password-reset/confirm", Map.of("token", resetToken, "newPassword", NEW_PASSWORD));
        assertThat(r.status()).isEqualTo(400);
        assertThat(r.text("/code")).isEqualTo("invalid_token");
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", PASSWORD)).status())
                .isIn(200, 403); // unchanged password (403: still unverified)
    }

    @Test
    void proxiedSpoofedAndRebindingRequestsAreRefused() throws IOException {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String email = fresh("remote");
        new ApiClient(port).post("/api/v1/auth/register", Map.of("email", email, "displayName", "Rem", "password", PASSWORD));
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", email)).status()).isEqualTo(202);

        // What Next.js adds when it proxies, and what a client might claim.
        for (Map<String, String> h : java.util.List.of(
                Map.of("X-Forwarded-Host", "localhost:3000"),
                Map.of("X-Forwarded-For", "127.0.0.1"),
                Map.of("Forwarded", "for=127.0.0.1"),
                Map.of("X-Real-IP", "127.0.0.1"),
                Map.of("Via", "1.1 caddy"))) {
            Raw r = open(email, "reset", h);
            assertThat(r.status()).as(h.toString()).isEqualTo(403);
            assertThat(r.headers()).doesNotContainKey("location");
            assertThat(r.body()).doesNotContain("token=");
        }
        // DNS rebinding: a page on another site, resolved to 127.0.0.1.
        Raw rebinding = rawGet("/dev/local-mail-link?to=" + email + "&kind=reset", Map.of("Host", "attacker.example:" + port));
        assertThat(rebinding.status()).isEqualTo(403);
        assertThat(rebinding.body()).doesNotContain("token=");

        // Not reachable under /api (the paths Next.js and Caddy forward to the backend).
        Raw viaApi = rawGet("/api/v1/dev/local-mail-link?to=" + email + "&kind=reset", Map.of("Host", "127.0.0.1:" + port));
        assertThat(viaApi.status()).isIn(401, 403, 404);
        assertThat(viaApi.body()).doesNotContain("token=");

        // Refusals are audited, without the address or any token.
        assertThat(jdbc.sql("SELECT count(*) FROM platform_audit_event WHERE action = 'DEV_LOCAL_MAIL_LINK' AND NOT success")
                .query(Long.class).single()).isGreaterThanOrEqualTo(6);

        // The real local browser still gets through afterwards.
        assertThat(open(email, "reset", Map.of()).status()).isEqualTo(303);
    }

    @Test
    void badRequestsDoNotRevealAnything() throws IOException {
        assertThat(open("nobody-" + UUID.randomUUID() + "@example.test", "reset", Map.of()).status()).isEqualTo(404);
        assertThat(open("someone@example.test", "other", Map.of()).status()).isEqualTo(400);
        assertThat(open("", "reset", Map.of()).status()).isEqualTo(400);
    }
}
