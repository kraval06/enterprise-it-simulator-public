package io.mrta.simulator.platform.mail;

import io.mrta.simulator.common.api.ApiException;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Development only (mrta.mail.dev-outbox, off by default and in production): the newest outbox messages, links included,
 * so verification and password-reset mail can be followed on a laptop without an SMTP server. 404 when off.
 */
@RestController
@RequestMapping("/api/v1/dev/outbox")
class DevOutboxController {

    record Message(UUID id, String to, String subject, String body, String status, Instant createdAt) {
    }

    private final JdbcClient jdbc;
    private final boolean enabled;

    DevOutboxController(JdbcClient jdbc, @Value("${mrta.mail.dev-outbox:false}") boolean enabled) {
        this.jdbc = jdbc;
        this.enabled = enabled;
    }

    @GetMapping
    List<Message> list(@RequestParam(required = false) String to) {
        if (!enabled) throw ApiException.notFound("Page");
        String filter = to == null || to.isBlank() ? "" : " WHERE lower(to_address) = lower(?)";
        var q = jdbc.sql("SELECT id, to_address, subject, body, status, created_at FROM platform_mail_outbox" + filter + " ORDER BY created_at DESC LIMIT 50");
        if (!filter.isEmpty()) q = q.param(to.trim());
        return q.query((rs, i) -> new Message(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5),
                rs.getTimestamp(6).toInstant())).list();
    }
}
