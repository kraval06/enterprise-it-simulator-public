package io.mrta.simulator.platform.mail;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.web.filter.ForwardedHeaderFilter;

/** The local-only checks of {@link LocalMailLinkController}, without a server. */
class LocalMailLinkGuardTest {

    private static final String[] NO_PROFILES = {};

    private static MockHttpServletRequest request(String remoteAddr, String host) {
        MockHttpServletRequest r = new MockHttpServletRequest("GET", LocalMailLinkController.PATH);
        r.setRemoteAddr(remoteAddr);
        r.removeHeader("Host");
        if (host != null) r.addHeader("Host", host);
        return r;
    }

    // ── activation ──────────────────────────────────────────────────────────────

    @Test
    void offIsAlwaysAllowed() {
        LocalMailLinkController.assertSafeToEnable(false, new String[] {"prod"}, "smtp.example.com", "https://sim.example.com");
    }

    @Test
    void onIsAllowedOnlyForALocalSetupWithoutSmtp() {
        LocalMailLinkController.assertSafeToEnable(true, NO_PROFILES, "", "http://localhost:3000");
        LocalMailLinkController.assertSafeToEnable(true, new String[] {"test"}, null, "http://127.0.0.1:3000/");
        LocalMailLinkController.assertSafeToEnable(true, NO_PROFILES, "  ", "http://[::1]:3000");
    }

    @Test
    void productionSignalsRefuseToStart() {
        assertThatThrownBy(() -> LocalMailLinkController.assertSafeToEnable(true, new String[] {"prod"}, "", "http://localhost:3000"))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("prod");
        assertThatThrownBy(() -> LocalMailLinkController.assertSafeToEnable(true, NO_PROFILES, "smtp.example.com", "http://localhost:3000"))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("SMTP");
        // Oracle Cloud: MRTA_FRONTEND_ORIGIN is the public URL.
        assertThatThrownBy(() -> LocalMailLinkController.assertSafeToEnable(true, NO_PROFILES, "", "https://sim.example.com"))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("localhost");
        // A LAN address is shared too.
        assertThatThrownBy(() -> LocalMailLinkController.assertSafeToEnable(true, NO_PROFILES, "", "http://192.168.1.20:3000"))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> LocalMailLinkController.assertSafeToEnable(true, NO_PROFILES, "", "http://localhost.example.com:3000"))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> LocalMailLinkController.assertSafeToEnable(true, NO_PROFILES, "", "not a url"))
                .isInstanceOf(IllegalStateException.class);
    }

    /** The bean itself runs the check, so a misconfigured server fails at startup instead of serving links. */
    @Test
    void theBackendRefusesToStartWithTheFlagInProduction() {
        var prod = new org.springframework.mock.env.MockEnvironment();
        prod.setActiveProfiles("prod");
        assertThatThrownBy(() -> new LocalMailLinkController(null, null, prod, true, false, "", "http://localhost:3000", ""))
                .isInstanceOf(IllegalStateException.class);
        var oracle = new org.springframework.mock.env.MockEnvironment();
        assertThatThrownBy(() -> new LocalMailLinkController(null, null, oracle, true, false, "smtp.email.example.com",
                "https://sim.example.com", "")).isInstanceOf(IllegalStateException.class);
        // Off: production starts as before.
        new LocalMailLinkController(null, null, prod, false, false, "smtp.email.example.com", "https://sim.example.com", "");
    }

    @Test
    void theOutboxRefusesToStartInProduction() {
        var prod = new org.springframework.mock.env.MockEnvironment();
        prod.setActiveProfiles("prod");
        assertThatThrownBy(() -> new DevOutboxController(null, null, prod, true, "http://localhost:3000"))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("MRTA_DEV_OUTBOX");
        var oracle = new org.springframework.mock.env.MockEnvironment();
        assertThatThrownBy(() -> new DevOutboxController(null, null, oracle, true, "https://sim.example.com"))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> new DevOutboxController(null, null, oracle, true, "http://192.168.1.20:3000"))
                .isInstanceOf(IllegalStateException.class);
        new DevOutboxController(null, null, prod, false, "https://sim.example.com"); // off: production starts as before
        new DevOutboxController(null, null, oracle, true, "http://localhost:3000"); // a laptop
    }

    // ── who may use it ──────────────────────────────────────────────────────────

    @Test
    void aBrowserOnThisComputerIsAccepted() {
        assertThat(LocalOnly.refusal(request("127.0.0.1", "127.0.0.1:8080"))).isNull();
        assertThat(LocalOnly.refusal(request("0:0:0:0:0:0:0:1", "localhost:8080"))).isNull();
        assertThat(LocalOnly.refusal(request("::1", "[::1]:8080"))).isNull();
        assertThat(LocalOnly.refusal(request("::ffff:127.0.0.1", "LOCALHOST"))).isNull();
    }

    @Test
    void remoteClientsAreRefused() {
        assertThat(LocalOnly.refusal(request("192.168.1.50", "127.0.0.1:8080"))).isNotNull(); // LAN
        assertThat(LocalOnly.refusal(request("172.17.0.1", "localhost:8080"))).isNotNull(); // Docker gateway
        assertThat(LocalOnly.refusal(request("203.0.113.9", "localhost:8080"))).isNotNull();
        assertThat(LocalOnly.refusal(request("10.0.0.1", "localhost:8080"))).isNotNull();
    }

    @Test
    void proxiedRequestsAreRefusedEvenFromLoopback() {
        for (String h : LocalOnly.PROXY_HEADERS) {
            MockHttpServletRequest r = request("127.0.0.1", "127.0.0.1:8080");
            r.addHeader(h, "127.0.0.1");
            assertThat(LocalOnly.refusal(r)).as(h).isNotNull();
        }
    }

    @Test
    void hostHeaderMustNameLoopbackButIsNeverEnoughOnItsOwn() {
        assertThat(LocalOnly.refusal(request("127.0.0.1", "evil.example:8080"))).isNotNull(); // DNS rebinding
        assertThat(LocalOnly.refusal(request("127.0.0.1", "face.cafe"))).isNotNull(); // hex-only name, never resolved
        assertThat(LocalOnly.refusal(request("127.0.0.1", null))).isNotNull();
        assertThat(LocalOnly.refusal(request("192.168.1.50", "localhost:8080"))).isNotNull();
    }

    @Test
    void addressChecksNeverResolveNames() {
        assertThat(LocalOnly.isLoopbackAddress("localhost")).isFalse(); // a name, not an address
        assertThat(LocalOnly.isLoopbackAddress("dead.beef")).isFalse();
        assertThat(LocalOnly.isLoopbackAddress("127.0.0.1")).isTrue();
        assertThat(LocalOnly.isLoopbackAddress("127.8.9.10")).isTrue();
        assertThat(LocalOnly.isLoopbackAddress("")).isFalse();
        assertThat(LocalOnly.isLoopbackAddress(null)).isFalse();
    }

    /** X-Forwarded-For: 127.0.0.1 from a LAN client fools the forwarded-header wrapper, but not the check. */
    @Test
    void spoofedForwardedForDoesNotMakeARemoteClientLocal() throws Exception {
        MockHttpServletRequest raw = request("192.168.1.50", "127.0.0.1:8080");
        raw.addHeader("X-Forwarded-For", "127.0.0.1");
        AtomicReference<HttpServletRequest> seen = new AtomicReference<>();
        new ForwardedHeaderFilter().doFilter(raw, new MockHttpServletResponse(), new MockFilterChain() {
            @Override
            public void doFilter(jakarta.servlet.ServletRequest req, jakarta.servlet.ServletResponse res) {
                seen.set((HttpServletRequest) req);
            }
        });
        HttpServletRequest wrapped = seen.get();
        assertThat(wrapped.getRemoteAddr()).isEqualTo("127.0.0.1"); // what req.getRemoteAddr() would believe
        assertThat(wrapped.getHeader("X-Forwarded-For")).isNull(); // and the wrapper hides the header
        HttpServletRequest container = LocalOnly.containerRequest(wrapped);
        assertThat(container.getRemoteAddr()).isEqualTo("192.168.1.50");
        assertThat(LocalOnly.refusal(container)).isNotNull();
    }

    @Test
    void anyWrapperIsLookedThrough() {
        MockHttpServletRequest raw = request("192.168.1.50", "localhost:8080");
        HttpServletRequest lying = new HttpServletRequestWrapper(new HttpServletRequestWrapper(raw)) {
            @Override
            public String getRemoteAddr() {
                return "127.0.0.1";
            }
        };
        assertThat(LocalOnly.containerRequest(lying)).isSameAs(raw);
    }
}
