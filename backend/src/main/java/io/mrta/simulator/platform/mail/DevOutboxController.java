package io.mrta.simulator.platform.mail;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.util.HtmlUtils;

/**
 * Development only (mrta.mail.dev-outbox, off by default and forced off in production): the newest outbox messages, links
 * included, so verification and password-reset mail can be followed on a laptop without an SMTP server.
 *
 * <p>Those links are one-time credentials, so the outbox is served only to the computer running the backend, connecting
 * directly ({@link LocalOnly}): at /dev/outbox, outside /api, where neither the Next.js dev server (even listening on
 * 0.0.0.0 for the LAN) nor Caddy forwards anything, and which no frontend page fetches. Anything else gets 403 and the
 * link-free hint to use {@code npm run dev:outbox}, which reads it from inside the Docker container. The backend refuses
 * to start with the outbox on under the prod profile or a non-localhost frontend origin. 404 everywhere when off.
 *
 * <p>The former /api/v1/dev/outbox (which the frontend proxied, and so could serve to any device that reached the dev
 * server) always answers 404 now.
 */
@RestController
class DevOutboxController {

    static final String PATH = "/dev/outbox";

    record Message(UUID id, String to, String subject, String body, String status, Instant createdAt) {
    }

    private final JdbcClient jdbc;
    private final PlatformAuditService audit;
    private final boolean enabled;
    private final String origin;

    DevOutboxController(JdbcClient jdbc, PlatformAuditService audit, Environment env,
            @Value("${mrta.mail.dev-outbox:false}") boolean enabled, @Value("${mrta.frontend-origin}") String origin) {
        if (enabled) LocalOnly.assertLocalSetup("MRTA_DEV_OUTBOX", env.getActiveProfiles(), origin);
        this.jdbc = jdbc;
        this.audit = audit;
        this.enabled = enabled;
        this.origin = origin.replaceAll("/+$", "");
    }

    /** Retired: proxied paths never serve the outbox. */
    @GetMapping("/api/v1/dev/outbox")
    void retired() {
        throw ApiException.notFound("Page");
    }

    /** format: html (default, for a browser) or json (for npm run dev:outbox and tests). to: only mail to this address. */
    @GetMapping(PATH)
    ResponseEntity<?> outbox(@RequestParam(required = false) String to, @RequestParam(defaultValue = "html") String format,
            HttpServletRequest request) {
        if (!enabled) throw ApiException.notFound("Page");
        HttpServletRequest raw = LocalOnly.containerRequest(request);
        String refusal = LocalOnly.refusal(raw);
        if (refusal != null) {
            audit.record(null, "DEV_OUTBOX", "MailOutbox", null, false, raw.getRemoteAddr(), refusal);
            if ("json".equals(format)) throw new ApiException(HttpStatus.FORBIDDEN, "local_only", refusal);
            return LocalOnly.page(HttpStatus.FORBIDDEN, "Development outbox: not available from here",
                    "The outbox shows one-time sign-in links, so only the computer running the backend may read it, "
                            + "connecting directly. " + refusal, LocalOnly.CLI_HINT);
        }
        List<Message> messages = list(to);
        if ("json".equals(format)) {
            return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-store").contentType(MediaType.APPLICATION_JSON).body(messages);
        }
        StringBuilder items = new StringBuilder(messages.isEmpty() ? "<p>No mail yet.</p>" : "<ul style=\"padding:0;list-style:none\">");
        for (Message m : messages) {
            items.append("<li style=\"border:1px solid #e2e8f0;border-radius:4px;padding:.75rem;margin:.75rem 0;font-size:.875rem\">")
                    .append("<div style=\"color:#64748b;font-size:.75rem\">To ").append(esc(m.to())).append(" · ")
                    .append(esc(m.createdAt().toString())).append(" · ").append(esc(m.status())).append("</div>")
                    .append("<div style=\"font-weight:600\">").append(esc(m.subject())).append("</div>")
                    .append("<pre style=\"white-space:pre-wrap;word-break:break-all;font-family:inherit;font-size:.75rem\">")
                    .append(m.body() == null ? "(sent; body removed)" : linkify(m.body())).append("</pre></li>");
        }
        if (!messages.isEmpty()) items.append("</ul>");
        return LocalOnly.page(HttpStatus.OK, "Development outbox",
                "Mail the platform queued (newest first" + (to == null || to.isBlank() ? "" : ", to " + to.trim())
                        + "). Without an SMTP server it stays here. Only this computer can open this page.", items.toString());
    }

    private List<Message> list(String to) {
        String filter = to == null || to.isBlank() ? "" : " WHERE lower(to_address) = lower(?)";
        var q = jdbc.sql("SELECT id, to_address, subject, body, status, created_at FROM platform_mail_outbox" + filter
                + " ORDER BY created_at DESC LIMIT 50");
        if (!filter.isEmpty()) q = q.param(to.trim());
        return q.query((rs, i) -> new Message(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5),
                rs.getTimestamp(6).toInstant())).list();
    }

    private static String esc(String s) {
        return HtmlUtils.htmlEscape(s == null ? "" : s);
    }

    /** Escapes the body; links to this simulator's own pages become clickable. */
    private String linkify(String body) {
        Matcher m = Pattern.compile(Pattern.quote(origin) + "/platform/[A-Za-z0-9/_-]+(\\?token=[A-Za-z0-9_-]+)?").matcher(body);
        StringBuilder out = new StringBuilder();
        int last = 0;
        while (m.find()) {
            out.append(esc(body.substring(last, m.start())));
            String url = esc(m.group());
            out.append("<a href=\"").append(url).append("\" rel=\"noreferrer\">").append(url).append("</a>");
            last = m.end();
        }
        return out.append(esc(body.substring(last))).toString();
    }
}
