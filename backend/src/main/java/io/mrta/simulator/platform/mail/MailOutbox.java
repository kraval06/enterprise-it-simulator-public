package io.mrta.simulator.platform.mail;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * The one way the platform sends mail: a row in platform_mail_outbox, written in the caller's transaction (so a mail is
 * queued only if the change that needs it commits). {@link MailDispatcher} delivers it when SMTP is configured.
 * Message bodies may hold one-time links: never log them.
 */
@Service
public class MailOutbox {

    private final JdbcClient jdbc;

    public MailOutbox(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public UUID enqueue(String to, String subject, String body) {
        UUID id = UUID.randomUUID();
        jdbc.sql("INSERT INTO platform_mail_outbox (id, to_address, subject, body) VALUES (?, ?, ?, ?)").params(id, to, subject, body).update();
        return id;
    }
}
