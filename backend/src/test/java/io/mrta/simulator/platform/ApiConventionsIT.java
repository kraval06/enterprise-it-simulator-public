package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.PostgresIntegrationTest;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Value;

/** Platform-wide HTTP conventions, over real HTTP. */
class ApiConventionsIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Value("${local.management.port}")
    int managementPort;

    private final HttpClient http = HttpClient.newHttpClient();

    private HttpResponse<String> send(HttpRequest.Builder b) throws Exception {
        return http.send(b.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpRequest.Builder at(int p, String path) {
        return HttpRequest.newBuilder(URI.create("http://localhost:" + p + path));
    }

    @Test
    void metaIsPublicAndReportsSchemaVersion() throws Exception {
        var res = send(at(port, "/api/v1/meta").GET());
        assertThat(res.statusCode()).isEqualTo(200);
        assertThat(res.body()).contains("\"apiVersion\":\"v1\"").containsPattern("\"schemaVersion\":\"\\d+\"");
    }

    @Test
    void unknownApiPathsRequireAuthenticationWith401NotRedirect() throws Exception {
        var res = send(at(port, "/api/v1/environments").GET());
        assertThat(res.statusCode()).isEqualTo(401);
        assertThat(res.headers().firstValue("Location")).isEmpty();
    }

    @Test
    void unsafeRequestsWithoutCsrfTokenAreRejected() throws Exception {
        var res = send(at(port, "/api/v1/meta").POST(HttpRequest.BodyPublishers.noBody()));
        assertThat(res.statusCode()).isEqualTo(403);
    }

    @Test
    void securityHeadersArePresent() throws Exception {
        var res = send(at(port, "/api/v1/meta").GET());
        assertThat(res.headers().firstValue("X-Content-Type-Options")).hasValue("nosniff");
        assertThat(res.headers().firstValue("Content-Security-Policy")).hasValue("frame-ancestors 'none'");
    }

    @Test
    void actuatorIsOnlyOnTheManagementPort() throws Exception {
        assertThat(send(at(managementPort, "/actuator/health").GET()).statusCode()).isEqualTo(200);
        assertThat(send(at(port, "/actuator/health").GET()).statusCode()).isNotEqualTo(200);
        // Only health and info are exposed even on the management port.
        assertThat(send(at(managementPort, "/actuator/env").GET()).statusCode()).isIn(401, 404);
    }
}
