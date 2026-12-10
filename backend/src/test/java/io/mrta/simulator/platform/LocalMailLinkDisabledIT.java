package io.mrta.simulator.platform;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Value;

/** Default (and production) settings: neither development mail aid exists, even for a browser on the same computer. */
class LocalMailLinkDisabledIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Test
    void everyDevelopmentMailAidIsAbsent() throws IOException {
        assertThat(new ApiClient(port).get("/api/v1/dev/mail-help").status()).isEqualTo(404);
        assertThat(new ApiClient(port).get("/api/v1/dev/outbox").status()).isEqualTo(404);
        assertThat(new ApiClient(port).get("/dev/outbox").status()).isEqualTo(404);
        assertThat(new ApiClient(port).get("/dev/outbox?format=json").status()).isEqualTo(404);
        try (Socket s = new Socket("127.0.0.1", port)) {
            s.getOutputStream().write(("GET /dev/local-mail-link?to=a%40example.test&kind=reset HTTP/1.1\r\nHost: 127.0.0.1:" + port
                    + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
            ByteArrayOutputStream all = new ByteArrayOutputStream();
            s.getInputStream().transferTo(all);
            String text = all.toString(StandardCharsets.UTF_8);
            assertThat(text).startsWith("HTTP/1.1 404");
            assertThat(text.toLowerCase()).doesNotContain("location:");
        }
    }
}
