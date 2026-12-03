package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.PostgresIntegrationTest;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.test.context.TestPropertySource;

/** The persisted platform session's cookie, as production sets it (MRTA_SECURE_COOKIES=true / the prod profile). */
@TestPropertySource(properties = "server.servlet.session.cookie.secure=true")
class SessionCookieIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Test
    void theSessionCookieIsSecureHttpOnlyLaxAndLastsSevenDays() throws Exception {
        HttpClient http = HttpClient.newHttpClient();
        String base = "http://localhost:" + port;
        var csrf = http.send(HttpRequest.newBuilder(URI.create(base + "/api/v1/auth/csrf")).build(), HttpResponse.BodyHandlers.discarding());
        String xsrf = csrf.headers().allValues("set-cookie").stream().filter(c -> c.startsWith("XSRF-TOKEN=")).findFirst().orElseThrow()
                .split(";")[0].substring("XSRF-TOKEN=".length());
        String email = "cookie-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test";
        var res = http.send(HttpRequest.newBuilder(URI.create(base + "/api/v1/auth/register"))
                .header("Content-Type", "application/json").header("X-XSRF-TOKEN", xsrf).header("Cookie", "XSRF-TOKEN=" + xsrf)
                .POST(HttpRequest.BodyPublishers.ofString("{\"email\":\"" + email + "\",\"displayName\":\"Cookie\",\"password\":\"a long enough password\"}"))
                .build(), HttpResponse.BodyHandlers.discarding());
        assertThat(res.statusCode()).isEqualTo(201);
        String cookie = res.headers().allValues("set-cookie").stream().filter(c -> c.startsWith("MRTA_PLATFORM_SESSION=")).findFirst().orElseThrow();
        assertThat(cookie).contains("HttpOnly").contains("Secure").contains("SameSite=Lax").contains("Max-Age=604800").contains("Path=/");
    }
}
