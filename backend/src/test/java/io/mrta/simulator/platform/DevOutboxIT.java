package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.TestPropertySource;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * The development outbox holds one-time links, so only a client on the backend's own computer, connecting directly, may
 * read it: not a LAN device (a real connection from this machine's network address), not anything relayed by a proxy
 * (the Next.js dev server, Caddy) or claiming to be local in a header, not a DNS-rebinding page, and never via /api.
 */
@TestPropertySource(properties = {"mrta.mail.dev-outbox=true", "mrta.mail.local-links=true", "mrta.auth.require-verified-email=true"})
class DevOutboxIT extends PostgresIntegrationTest {

    private static final Pattern TOKEN = Pattern.compile("token=([A-Za-z0-9_-]{20,})");

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    record Raw(int status, String head, String body) {
    }

    private Raw rawGet(InetAddress to, String path, Map<String, String> headers) throws IOException {
        try (Socket s = new Socket(to, port)) {
            StringBuilder req = new StringBuilder("GET " + path + " HTTP/1.1\r\n");
            headers.forEach((k, v) -> req.append(k).append(": ").append(v).append("\r\n"));
            req.append("Connection: close\r\n\r\n");
            OutputStream out = s.getOutputStream();
            out.write(req.toString().getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            ByteArrayOutputStream all = new ByteArrayOutputStream();
            s.getInputStream().transferTo(all);
            String text = all.toString(StandardCharsets.UTF_8);
            int split = text.indexOf("\r\n\r\n");
            return new Raw(Integer.parseInt(text.substring(9, 12)), text.substring(0, split), text.substring(split + 4));
        }
    }

    private Raw local(String path, Map<String, String> extra) throws IOException {
        var h = new java.util.LinkedHashMap<String, String>();
        h.put("Host", "127.0.0.1:" + port);
        h.putAll(extra);
        return rawGet(InetAddress.getLoopbackAddress(), path, h);
    }

    /** This machine's own LAN-facing IPv4 address: a connection to it arrives from a non-loopback peer, like another device. */
    private static Optional<InetAddress> lanAddress() throws IOException {
        for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
            if (!ni.isUp() || ni.isLoopback()) continue;
            for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                if (a instanceof Inet4Address && !a.isLoopbackAddress() && !a.isLinkLocalAddress()) return Optional.of(a);
            }
        }
        return Optional.empty();
    }

    private String registerWithPendingReset() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String email = "outbox-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
        assertThat(new ApiClient(port).post("/api/v1/auth/register",
                Map.of("email", email, "displayName", "Out", "password", "correct horse battery")).status()).isEqualTo(201);
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/request", Map.of("email", email)).status()).isEqualTo(202);
        return email;
    }

    private static void assertNoToken(Raw r) {
        assertThat(TOKEN.matcher(r.head() + r.body()).find()).as("a token leaked: " + r.status()).isFalse();
    }

    @Test
    void aDirectLocalClientReadsTheOutboxAndItsLinksWork() throws IOException {
        String email = registerWithPendingReset();
        String q = "?to=" + URLEncoder.encode(email, StandardCharsets.UTF_8);

        Raw json = local("/dev/outbox" + q + "&format=json", Map.of());
        assertThat(json.status()).isEqualTo(200);
        assertThat(json.head().toLowerCase()).contains("cache-control: no-store");
        Matcher reset = Pattern.compile("reset-password\\?token=([A-Za-z0-9_-]+)").matcher(json.body());
        assertThat(reset.find()).isTrue();

        Raw html = local("/dev/outbox" + q, Map.of("Host", "localhost:" + port));
        assertThat(html.status()).isEqualTo(200);
        assertThat(html.body()).contains("Development outbox").contains("<a href=\"http://localhost:3000/platform/reset-password?token=");

        // The token from the outbox is the real, single-use one.
        assertThat(new ApiClient(port).post("/api/v1/auth/password-reset/confirm",
                Map.of("token", reset.group(1), "newPassword", "a brand new passphrase")).status()).isEqualTo(204);
        assertThat(new ApiClient(port).post("/api/v1/auth/login",
                Map.of("email", email, "password", "a brand new passphrase")).status()).isEqualTo(200);

        // The sign-up pages are told where it is: on the backend, never on the frontend.
        var help = new ApiClient(port).get("/api/v1/dev/mail-help");
        assertThat(help.text("/outboxUrl")).isEqualTo("http://127.0.0.1:" + port + "/dev/outbox");
        assertThat(help.body()).doesNotContain("token");
    }

    @Test
    void aLanClientGetsNoOutboxAndNoTokens() throws IOException {
        Optional<InetAddress> lan = lanAddress();
        Assumptions.assumeTrue(lan.isPresent(), "no non-loopback network interface on this machine");
        String email = registerWithPendingReset();
        String q = "?to=" + URLEncoder.encode(email, StandardCharsets.UTF_8);
        InetAddress addr = lan.get();
        String hostPort = addr.getHostAddress() + ":" + port;
        // Plain, and with every claim of locality a client can make.
        for (Map<String, String> h : List.of(
                Map.of("Host", hostPort),
                Map.of("Host", "127.0.0.1:" + port),
                Map.of("Host", "localhost:" + port, "X-Forwarded-For", "127.0.0.1"),
                Map.of("Host", "127.0.0.1:" + port, "Forwarded", "for=127.0.0.1", "X-Real-IP", "127.0.0.1"))) {
            for (String path : List.of("/dev/outbox" + q, "/dev/outbox" + q + "&format=json", "/api/v1/dev/outbox" + q,
                    "/dev/local-mail-link" + q + "&kind=reset")) {
                Raw r = rawGet(addr, path, h);
                assertThat(r.status()).as(path + " " + h).isIn(403, 404);
                assertNoToken(r);
            }
        }
        // The real local client still can.
        assertThat(local("/dev/outbox" + q + "&format=json", Map.of()).status()).isEqualTo(200);
    }

    @Test
    void proxiedSpoofedRebindingAndApiRequestsGetNoTokens() throws IOException {
        String email = registerWithPendingReset();
        String q = "?to=" + URLEncoder.encode(email, StandardCharsets.UTF_8);
        // What the Next.js dev server adds when it relays a LAN browser's request (it connects from loopback), and what a
        // client might claim.
        for (Map<String, String> h : List.of(
                Map.of("X-Forwarded-Host", "192.168.1.20:3000"),
                Map.of("X-Forwarded-For", "127.0.0.1"),
                Map.of("Forwarded", "for=127.0.0.1;host=localhost"),
                Map.of("X-Real-IP", "127.0.0.1"),
                Map.of("Via", "1.1 caddy"),
                Map.of("Host", "attacker.example:" + port))) {
            for (String path : List.of("/dev/outbox" + q, "/dev/outbox" + q + "&format=json")) {
                Raw r = local(path, h);
                assertThat(r.status()).as(path + " " + h).isEqualTo(403);
                assertNoToken(r);
            }
        }
        // The old proxied path is gone, even for a local client.
        Raw api = local("/api/v1/dev/outbox" + q, Map.of());
        assertThat(api.status()).isEqualTo(404);
        assertNoToken(api);
        // Refusals are audited, without tokens.
        assertThat(jdbc.sql("SELECT count(*) FROM platform_audit_event WHERE action = 'DEV_OUTBOX' AND NOT success")
                .query(Long.class).single()).isGreaterThanOrEqualTo(12);
        String audit = String.join("\n", jdbc.sql("SELECT coalesce(details, '') FROM platform_audit_event WHERE action = 'DEV_OUTBOX'")
                .query(String.class).list());
        assertThat(audit).doesNotContain("token");
    }
}
