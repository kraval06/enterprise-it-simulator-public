package io.mrta.simulator.platform.mail;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import jakarta.servlet.http.HttpServletRequest;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Local development only (mrta.mail.local-links, off by default): opens the verification or password-reset link that the
 * normal flow just queued for an address, so someone running the simulator on their own computer without SMTP doesn't
 * have to copy it out of the development outbox.
 *
 * <p>It issues and consumes nothing: the token comes from the mail AuthService already queued (same issuance, rate
 * limits, expiry and single use), and the existing pages and endpoints still do the verifying and resetting.
 *
 * <p>Who may use it is decided on the backend by {@link LocalOnly}, from facts a remote client can't forge:
 * <ul>
 *   <li>the backend refuses to start with the flag on next to any production signal (prod profile, SMTP configured, a
 *       non-loopback frontend origin), see {@link #assertSafeToEnable};</li>
 *   <li>the link lives at /dev/local-mail-link, outside /api: neither the Next.js rewrites nor the production Caddy routes
 *       send anything there, so it can't be reached through either proxy;</li>
 *   <li>the TCP peer of the connection itself (read from the container's request, under the forwarded-header wrapper)
 *       must be a loopback address. X-Forwarded-For and similar are never believed;</li>
 *   <li>a request carrying any proxy header is refused, because a proxy on this computer would connect from loopback;</li>
 *   <li>the Host header must name loopback, which defeats DNS rebinding (an extra condition, never proof of locality).</li>
 * </ul>
 * The token only ever goes back to that same local browser, in a redirect; it is never logged or put in a JSON body.
 */
@RestController
class LocalMailLinkController {

    static final String PATH = "/dev/local-mail-link";

    private final JdbcClient jdbc;
    private final PlatformAuditService audit;
    private final boolean enabled;
    private final boolean outboxEnabled;
    private final String origin;
    private final String publicUrl;

    LocalMailLinkController(JdbcClient jdbc, PlatformAuditService audit, Environment env,
            @Value("${mrta.mail.local-links:false}") boolean enabled,
            @Value("${mrta.mail.dev-outbox:false}") boolean outboxEnabled,
            @Value("${mrta.mail.smtp.host:}") String smtpHost,
            @Value("${mrta.frontend-origin}") String origin,
            @Value("${mrta.mail.local-links-url:}") String publicUrl) {
        assertSafeToEnable(enabled, env.getActiveProfiles(), smtpHost, origin);
        this.jdbc = jdbc;
        this.audit = audit;
        this.enabled = enabled;
        this.outboxEnabled = outboxEnabled;
        this.origin = origin.replaceAll("/+$", "");
        this.publicUrl = publicUrl == null || publicUrl.isBlank() ? null : publicUrl.trim();
    }

    /**
     * Fails startup when the local links are switched on where mail is (or should be) really delivered. Missing SMTP alone
     * never turns anything on: the flag must be set explicitly, and then everything else must look like a laptop.
     */
    static void assertSafeToEnable(boolean enabled, String[] profiles, String smtpHost, String frontendOrigin) {
        if (!enabled) return;
        LocalOnly.assertLocalSetup("MRTA_DEV_LOCAL_MAIL_LINKS", profiles, frontendOrigin);
        if (smtpHost != null && !smtpHost.isBlank()) {
            throw new IllegalStateException("MRTA_DEV_LOCAL_MAIL_LINKS can't be on while SMTP is configured: mail is delivered, use it");
        }
    }

    /** What the sign-up and forgot-password pages may offer. 404 when neither development aid is on (production). */
    @GetMapping("/api/v1/dev/mail-help")
    Map<String, Object> help(HttpServletRequest request) {
        if (!enabled && !outboxEnabled) throw ApiException.notFound("Page");
        Map<String, Object> m = new LinkedHashMap<>();
        // Default: this backend's own port on loopback (the port the connection really arrived on, not a forwarded one).
        String base = "http://127.0.0.1:" + LocalOnly.containerRequest(request).getLocalPort();
        m.put("localLinkUrl", enabled ? (publicUrl != null ? publicUrl : base + PATH) : null);
        // The outbox, read directly from the backend (never through the frontend server): DevOutboxController.
        m.put("outboxUrl", outboxEnabled ? base + DevOutboxController.PATH : null);
        return m;
    }

    /** kind: "reset" (password reset) or "verify" (email verification). Redirects to the newest such link for the address. */
    @GetMapping(PATH)
    ResponseEntity<String> open(@RequestParam(defaultValue = "") String to, @RequestParam(defaultValue = "") String kind,
            HttpServletRequest request) {
        if (!enabled) throw ApiException.notFound("Page");
        HttpServletRequest raw = LocalOnly.containerRequest(request);
        String refusal = LocalOnly.refusal(raw);
        if (refusal != null) {
            audit.record(null, "DEV_LOCAL_MAIL_LINK", "MailOutbox", null, false, raw.getRemoteAddr(), refusal);
            return LocalOnly.page(HttpStatus.FORBIDDEN, "Not available from here",
                    "This shortcut only works in a web browser on the computer that runs the backend, connecting to it "
                            + "directly. " + refusal, LocalOnly.CLI_HINT);
        }
        String path = switch (kind) {
            case "reset" -> "reset-password";
            case "verify" -> "verify-email";
            default -> null;
        };
        String address = to.trim();
        if (path == null || address.isEmpty() || address.length() > 254) {
            return LocalOnly.page(HttpStatus.BAD_REQUEST, "Nothing to open", "The link is incomplete. Start again from the sign-in page.", "");
        }
        Pattern link = Pattern.compile("(?m)^\\s*(" + Pattern.quote(origin) + "/platform/" + path + "\\?token=[A-Za-z0-9_-]{20,100})\\s*$");
        List<String> bodies = jdbc.sql("""
                SELECT body FROM platform_mail_outbox
                WHERE lower(to_address) = lower(?) AND status = 'PENDING' AND body IS NOT NULL
                ORDER BY created_at DESC LIMIT 20""").param(address).query(String.class).list();
        for (String body : bodies) {
            Matcher m = link.matcher(body);
            if (m.find()) {
                audit.record(null, "DEV_LOCAL_MAIL_LINK", "MailOutbox", null, true, raw.getRemoteAddr(), kind);
                return ResponseEntity.status(HttpStatus.SEE_OTHER)
                        .header(HttpHeaders.LOCATION, m.group(1))
                        .header(HttpHeaders.CACHE_CONTROL, "no-store")
                        .header("Referrer-Policy", "no-referrer")
                        .build();
            }
        }
        return LocalOnly.page(HttpStatus.NOT_FOUND, "No link waiting",
                "No unsent " + ("reset".equals(kind) ? "password-reset" : "confirmation") + " message was found for that address. "
                        + "Ask for a new one on the sign-in page, then try again.", "");
    }
}
